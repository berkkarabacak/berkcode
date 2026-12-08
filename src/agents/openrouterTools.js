import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { canonicalPath, DATA_DIR, isInside, samePath } from '../paths.js';
import { getSetting } from '../settings.js';
import {
  memoryHandlers, memoryInputShape, searchInputShape, MEMORY_TOOL, SEARCH_TOOL, MEMORY_DESCRIPTION, SEARCH_DESCRIPTION,
} from '../memoryTools.js';
import { clip, describeToolUse } from '../logFormat.js';
import { redact } from '../redact.js';
import { killTree } from './processes.js';
import { NO_STEPS, toolStepKind } from '../activity.js';

const OUTPUT_LIMIT = 24_000;
const windows = process.platform === 'win32';
const filePath = z.string().min(1).describe('Path relative to the project folder');

function projectPath(folder, relative) {
  const target = canonicalPath(path.resolve(folder, relative));
  if ((!isInside(target, folder) && !samePath(target, folder)) || isInside(target, DATA_DIR) || samePath(target, DATA_DIR)) {
    throw new Error('Choose a path inside the project folder and outside the app data folder.');
  }
  return target;
}

function shellEnv() {
  const keys = ['api_key', 'github_token', 'openrouter_key'].map(getSetting).filter(Boolean);
  return Object.fromEntries(Object.entries(process.env).filter(([name, value]) =>
    !/^(?:OPENROUTER_|ANTHROPIC_|RUNNER_OPENROUTER_)/i.test(name) && !keys.some((key) => value.includes(key))));
}

function runShell(command, folder, signal) {
  signal.throwIfAborted();
  return new Promise((resolve) => {
    const child = spawn(command, { cwd: folder, shell: true, env: shellEnv(), windowsHide: true,
      detached: !windows, stdio: ['ignore', 'pipe', 'pipe'] });
    const stop = () => killTree(child, { group: !windows });
    const timer = setTimeout(() => {
      problem = 'Command timed out after 2 minutes.\n';
      stop();
    }, 120_000);
    let output = '';
    let problem = '';
    const append = (data) => {
      if (output.length <= OUTPUT_LIMIT) output += data;
    };
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8');
      stream.on('data', append);
    }
    child.on('error', (error) => { problem = error.message + '\n'; });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      if (signal.aborted) problem = 'Command stopped.\n';
      if (code !== 0 && !problem) problem = `Command ended with exit code ${code ?? 'unknown'}.\n`;
      resolve({ text: problem + clip(output, OUTPUT_LIMIT), isError: Boolean(problem) });
    });
    signal.addEventListener('abort', stop, { once: true });
  });
}

export function openRouterTools({ projectId, runId, folder, signal, log, memoryWritten, safe = redact, steps = NO_STEPS }) {
  const memory = memoryHandlers(projectId, { changedBy: `run #${runId}`, onWrite: (p) => memoryWritten.add(p) });
  const tools = new Map();
  function add(name, description, shape, handler) {
    const schema = z.object(shape);
    const { $schema, ...parameters } = z.toJSONSchema(schema);
    tools.set(name, { schema, handler, definition: { type: 'function', function: { name, description, parameters } } });
  }
  const inProject = (file) => projectPath(folder, file);
  const fileInfo = async (target) => {
    const stat = await fs.lstat(target).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (stat && !stat.isFile()) throw new Error('Choose a regular file inside the project folder.');
    return stat;
  };
  const readText = async (target) => {
    const stat = await fileInfo(target);
    if (!stat) throw new Error('This file does not exist.');
    if (stat.size > 2_000_000) throw new Error('Use Shell to inspect files larger than 2 MB.');
    return fs.readFile(target, 'utf8');
  };
  const fromMemory = (handler) => async (input) => {
    const result = await handler(input);
    return { text: result.content[0].text, isError: result.isError };
  };

  add(MEMORY_TOOL, MEMORY_DESCRIPTION, memoryInputShape, fromMemory(memory.memory));
  add(SEARCH_TOOL, SEARCH_DESCRIPTION, searchInputShape, fromMemory(memory.search));
  add('List', 'List files and folders in a project directory.', { path: z.string().optional() }, async (input) => {
    const entries = await fs.readdir(inProject(input.path ?? '.'), { withFileTypes: true });
    return { text: entries.map((entry) => entry.name + (entry.isDirectory() ? '/' : '')).sort().join('\n') };
  });
  add('Read', 'Read a UTF-8 project file. Line numbers start at 1.', {
    file_path: filePath, offset: z.number().int().min(1).optional(), limit: z.number().int().min(1).max(1000).optional(),
  }, async ({ file_path, offset = 1, limit = 300 }) => {
    const lines = (await readText(inProject(file_path))).split('\n');
    return { text: lines.slice(offset - 1, offset - 1 + limit).map((line, i) => `${offset + i}: ${line}`).join('\n') };
  });
  add('Write', 'Create or replace a UTF-8 project file, creating parent directories as needed.', {
    file_path: filePath, content: z.string(),
  }, async ({ file_path, content }) => {
    const target = inProject(file_path);
    await fileInfo(target);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, 'utf8');
    return { text: `Wrote ${file_path}` };
  });
  add('Edit', 'Replace one exact occurrence of text in a UTF-8 project file.', {
    file_path: filePath, old_string: z.string().min(1), new_string: z.string(),
  }, async ({ file_path, old_string, new_string }) => {
    const target = inProject(file_path);
    const source = await readText(target);
    const start = source.indexOf(old_string);
    if (start < 0 || start !== source.lastIndexOf(old_string)) throw new Error('The old text must occur exactly once.');
    await fs.writeFile(target, source.slice(0, start) + new_string + source.slice(start + old_string.length), 'utf8');
    return { text: `Edited ${file_path}` };
  });
  add('Shell', `Run a command in the project folder using ${windows ? 'Windows cmd.exe' : 'the system shell'}. Commands time out after two minutes.`, {
    command: z.string().min(1),
  }, ({ command }) => runShell(command, folder, signal));

  let unnamedCalls = 0; // feat/activity-log
  return {
    definitions: [...tools.values()].map(({ definition }) => definition),
    async execute(call) {
      let result;
      // feat/activity-log: each tool call is a step, from here until its result is logged (a call without an id gets one).
      const key = call.id ?? `call-${++unnamedCalls}`;
      steps.start({ key, kind: toolStepKind(call.function?.name) ?? 'other' });
      try {
        signal.throwIfAborted();
        const name = call.function.name;
        const tool = tools.get(name);
        if (!tool) throw new Error(`Unknown tool: ${name}`);
        const input = tool.schema.parse(JSON.parse(call.function.arguments));
        const entry = describeToolUse(name === 'Shell' ? 'Bash' : name, input);
        const logged = log(entry.type, entry.content);
        steps.describe(key, { label: logged?.content, logSeq: logged?.seq });
        signal.throwIfAborted();
        result = await tool.handler(input);
      } catch (error) {
        result = { text: signal.aborted ? 'Tool stopped.' : error.message, isError: true };
      }
      const text = clip(safe(result.text || '(No output)'), OUTPUT_LIMIT);
      const logged = log(result.isError ? 'tool_error' : 'tool_result', clip(text, 1500));
      steps.end(key, { status: result.isError ? 'failed' : 'ok', outputChars: String(result.text ?? '').length, resultSeq: logged?.seq });
      return { role: 'tool', tool_call_id: call.id, content: text };
    },
  };
}
