// Run from the repository root. --check only reads metadata. --apply also verifies
// the two Linux archives and lets npm update the SDK and its platform packages.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const sdk = '@anthropic-ai/claude-agent-sdk';
const kimiBase = 'https://code.kimi.com/kimi-code';
const agyRepo = 'google-antigravity/antigravity-cli';
const args = { Codex: 'CODEX_VERSION', Kimi: 'KIMI_VERSION', Antigravity: 'AGY_VERSION' };
const architectures = ['x64', 'arm64'];
const stable = /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/;
const sha256 = /^[\da-f]{64}$/i;

function numericVersion(value, program) {
  // The Dockerfile uses the literal GitHub tag in its download URL.
  return program === 'Antigravity' ? value?.replace(/^v/, '') : value;
}

function isNewer(candidate, pin, program) {
  const next = numericVersion(candidate, program).split('.');
  const current = numericVersion(pin, program).split('.');
  for (let i = 0; i < 3; i++) {
    if (next[i] !== current[i]) return BigInt(next[i]) > BigInt(current[i]);
  }
  return false;
}

function argLine(name) {
  return new RegExp(`^([ \\t]*ARG[ \\t]+${name}=)([^ \\t\\r\\n#]+)`, 'gm');
}

function readPins(dockerfile, lock) {
  function readArg(name) {
    const matches = [...dockerfile.matchAll(argLine(name))];
    if (matches.length !== 1) throw new Error(`Expected one Dockerfile ARG ${name}`);
    return matches[0][2];
  }
  for (const arch of architectures) {
    const name = `AGY_SHA256_${arch.toUpperCase()}`;
    if (!sha256.test(readArg(name))) throw new Error(`Invalid ${name}`);
  }
  const current = {};
  for (const [program, name] of Object.entries(args)) current[program] = readArg(name);
  current['Claude Agent SDK'] = lock.packages?.[`node_modules/${sdk}`]?.version;
  for (const [program, pin] of Object.entries(current)) {
    if (typeof pin !== 'string' || !stable.test(numericVersion(pin, program))) {
      throw new Error(`Invalid or missing ${program} pin`);
    }
  }
  return current;
}

async function kimiLatest(get, warn) {
  try {
    // Recognize the installer's actual lookup, not an example in its comments.
    // Never run shell code or follow an arbitrary URL supplied by the installer.
    const script = await (await get(`${kimiBase}/install.sh`)).text();
    const base = script.match(/^KIMI_DOWNLOAD_BASE="([^"]+)"/m)?.[1];
    const lookup = 'version="$(_download "${KIMI_DOWNLOAD_BASE}/latest"';
    if (base !== kimiBase || !script.split('\n').some(line => line.trimStart().startsWith(lookup))) {
      throw new Error('unrecognized latest version source in install.sh');
    }
    return (await (await get(`${base}/latest`)).text()).trim();
  } catch (error) {
    warn(`Kimi unchanged: ${error.message}`);
    return null;
  }
}

async function agyChecksums(release, get) {
  const download = name => get(`https://github.com/${agyRepo}/releases/download/${release.tag_name}/${name}`, 180_000);
  const files = architectures.map(arch => `agy_cli_linux_${arch}.tar.gz`);
  const lists = release.assets.filter(a => /^(?:sha256sums?|checksums?)(?:\.txt|\.sha256)?$/i.test(a.name));
  const manifests = await Promise.all(lists.map(async a => (await download(a.name)).text()));

  return Promise.all(files.map(async name => {
    const asset = release.assets.find(a => a.name === name);
    if (!asset) throw new Error(`Missing release asset ${name}`);
    const expected = [];
    if (asset.digest) expected.push(asset.digest.replace(/^sha256:/i, ''));
    for (const list of manifests) {
      const entries = list.split(/\r?\n/).filter(line => line.includes(name));
      if (!entries.length) throw new Error(`Missing published checksum for ${name}`);
      expected.push(...entries.map(line => line.match(/\b[\da-f]{64}\b/i)?.[0]));
    }
    for (const line of (release.body || '').split('\n')) {
      if (line.includes(name)) expected.push(...(line.match(/\b[\da-f]{64}\b/gi) || []));
    }
    for (const suffix of ['.sha256', '.sha256sum', '.sha256.txt']) {
      if (release.assets.some(a => a.name === name + suffix)) {
        expected.push((await (await download(name + suffix)).text()).trim().split(/\s/)[0]);
      }
    }

    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of (await download(name)).body) {
      hash.update(chunk);
      bytes += chunk.length;
    }
    if (!bytes || (asset.size != null && bytes !== asset.size)) throw new Error(`Invalid size for ${name}`);
    const digest = hash.digest('hex');
    if (expected.some(value => value?.toLowerCase() !== digest)) {
      throw new Error(`SHA-256 mismatch for ${name}`);
    }
    return digest;
  }));
}

export async function updateAgents({
  apply = false, expected, root = process.cwd(), fetchImpl = fetch, warn = console.error, run = execFileSync,
} = {}) {
  const dockerPath = join(root, 'Dockerfile');
  const dockerfile = readFileSync(dockerPath, 'utf8');
  const lock = () => JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  const current = readPins(dockerfile, lock());

  async function get(url, timeout = 15_000) {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeout) });
    if (!response.ok) throw new Error(`HTTP ${response.status} fetching ${url}`);
    return response;
  }
  async function npmLatest(name) {
    const result = await (await get(`https://registry.npmjs.org/${name.replace('/', '%2f')}/latest`)).json();
    return result.version;
  }

  const [codex, kimi, release, claude] = await Promise.all([
    npmLatest('@openai/codex'), kimiLatest(get, warn),
    get(`https://api.github.com/repos/${agyRepo}/releases/latest`).then(r => r.json()),
    npmLatest(sdk),
  ]);
  const latest = {
    Codex: codex, Kimi: kimi, Antigravity: release.draft || release.prerelease ? null : release.tag_name,
    'Claude Agent SDK': claude,
  };
  for (const [program, value] of Object.entries(latest)) {
    if (typeof value !== 'string' || !stable.test(numericVersion(value, program))) latest[program] = null;
  }
  const newer = Object.keys(current).filter(name => latest[name] && isNewer(latest[name], current[name], name));
  const report = { current, latest, newer };
  if (!apply) return report;
  // Do not ship a different batch from the one checked against open issues.
  if (expected && JSON.stringify(report) !== expected) throw new Error('Release information changed since --check');
  const changes = {};
  for (const name of newer) {
    if (args[name]) changes[args[name]] = latest[name];
  }
  if (newer.includes('Antigravity')) {
    const hashes = await agyChecksums(release, get);
    architectures.forEach((arch, i) => { changes[`AGY_SHA256_${arch.toUpperCase()}`] = hashes[i]; });
  }
  if (newer.includes('Claude Agent SDK')) {
    const target = latest['Claude Agent SDK'];
    run('npm', ['install', `${sdk}@${target}`, '--save', '--ignore-scripts'], { cwd: root, stdio: 'inherit' });
    if (readPins(dockerfile, lock())['Claude Agent SDK'] !== target) throw new Error('npm did not lock the requested SDK');
  }
  let edited = dockerfile;
  for (const [name, value] of Object.entries(changes)) {
    edited = edited.replace(argLine(name), (_, prefix) => prefix + value);
  }
  if (edited !== dockerfile) writeFileSync(dockerPath, edited);
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  if (!['--check', '--apply'].includes(mode)) throw new Error('Use --check or --apply');
  const report = await updateAgents({ apply: mode === '--apply', expected: process.env.AGENT_UPDATE_CHECK });
  console.log(JSON.stringify(report));
}
