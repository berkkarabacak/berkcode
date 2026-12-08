import { AGENTS, agentProblem } from './agents.js';
import { agentIcon } from './agentIcons.js';
import { $, $$, esc } from './util.js';
import { LEVELS, LEVEL_LABELS, parseTaskLevels, pickTaskLevel, taskAgent } from './taskLevels.js';
// feat/agent-stand-in: until when an agent is out of usage or credit.
import { outageText } from './availability.js';

const settingsLink = (agent, label = 'Open Settings') => `<a href="#/settings/${taskAgent(agent).page}">${label}</a>`;

/**
 * Whether the agent can take new work: "✓ Ready" or a short reason linked to its Settings page. feat/agent-stand-in:
 * `availability` (/api/state agents_availability by agent) says until when an agent is out of usage or credit.
 */
export function agentStatusHtml(agent, info, availability) {
  if (!info) return '<span class="muted">Checking…</span>';
  const problem = agentProblem(agent, info[agent]);
  const fact = availability?.[agent];
  if ((!problem || ['usage', 'cap'].includes(problem)) && fact && !fact.available) {
    return `<span class="field-msg warn">${esc(outageText(agent, fact))}. ${settingsLink(agent)}</span>`;
  }
  if (!problem) return '<span class="field-msg ok">✓ Ready</span>';
  const cli = { codex: 'Codex CLI', kimi: 'Kimi Code CLI', antigravity: 'Antigravity CLI' }[agent];
  const [message, link] = {
    unknown: ['Could not check this agent.'],
    key: ['No API key yet.', agent === 'claude' ? 'Add a Claude key' : agent === 'openai' ? 'Add an OpenAI API key' : 'Add an OpenRouter key'],
    cap: ['Monthly cap reached.', 'Change the cap'],
    install: [`${cli} is not installed.`],
    signin: ['Not signed in.', 'Sign in from Settings'],
    usage: ['All signed-in accounts are resting.'],
  }[problem];
  return `<span class="field-msg bad">${message} ${settingsLink(agent, link)}</span>`;
}

export function wireLevelPicker(form, levels, { getInfo, onPick }) {
  const levelInputs = $$('[name=task_level]', form);
  const agentInputs = $$('[name=agent]', form);
  const note = $('[data-level-note]', form);
  const selected = () => levelInputs.find((input) => input.checked)?.value;
  const apply = () => {
    const level = selected();
    if (!level) return;
    const choice = pickTaskLevel(levels[level], getInfo());
    agentInputs.find(({ value }) => value === choice.agent).checked = true;
    note.textContent = choice.note || '';
    onPick(choice);
  };
  const clear = () => {
    for (const input of levelInputs) input.checked = false;
    note.textContent = '';
  };
  for (const input of levelInputs) input.addEventListener('change', apply);
  for (const input of agentInputs) {
    input.addEventListener('click', clear);
    input.addEventListener('change', clear);
  }
  return { selected, apply };
}

export function newProjectFormHtml({ serverMode = false, settings = {}, taskPrompt = '', scheduleHtml = '' }) {
  const levels = parseTaskLevels(settings.task_levels);
  return `
    <div class="new-project">
      <h1>New project</h1>
      <p class="muted">Choose an agent and describe what you want to make.</p>
      <form id="new-form" class="new-project-form">
        <section class="new-project-section">
          <h2 id="new-project-levels">How hard is the work?</h2>
          <div class="task-level-picker" role="radiogroup" aria-labelledby="new-project-levels" aria-describedby="new-project-level-hint">
            ${LEVELS.map((level) => `<label><input type="radio" name="task_level" value="${level}"/><span>${LEVEL_LABELS[level]}</span></label>`).join('')}
          </div>
          <p id="new-project-level-hint" class="muted small task-level-hint">${LEVELS.map((level) => `${LEVEL_LABELS[level]} → ${taskAgent(levels[level].agent).label}`).join(' · ')}. Change these in <a href="#/settings/task-levels">Settings → Task levels</a>.</p>
          <p class="muted small task-level-hint" data-level-note role="status"></p>
        </section>
        <section class="new-project-section">
          <h2>Choose an agent <span class="hint">It stays the project's own agent.</span></h2>
          <div class="new-project-agents">
            ${AGENTS.map(({ id, label }) => `<label class="new-project-agent" data-agent-card="${id}">
              <input type="radio" name="agent" value="${id}"/>
              <span class="new-project-agent-title">${agentIcon(id, { size: 28, label: false })}<b>${esc(label)}</b></span>
              <span class="new-project-agent-status" data-agent-status="${id}"><span class="muted">Checking…</span></span>
            </label>`).join('')}
          </div>
        </section>

        <section class="new-project-section">
          <label for="new-project-name">Name</label>
          <input id="new-project-name" type="text" name="name" placeholder="For example: My website" maxlength="200" required autofocus/>
          <label for="new-project-brief">What should it build?</label>
          <textarea id="new-project-brief" name="brief" class="new-project-brief" placeholder="For example: A simple personal website for me with a short introduction, my hobbies, a photo gallery and a contact section. It should look clean and work on phones."></textarea>
          <div class="muted small new-project-template"><a href="javascript:void 0" id="use-template">Use a detailed template instead</a></div>
        </section>

        ${serverMode ? '' : `<section class="new-project-section">
          <label for="new-project-folder">Folder <span class="hint">The agent only works inside this folder.</span></label>
          <div class="new-project-folder"><input id="new-project-folder" type="text" name="folder"/>
            <button type="button" id="browse-folder">Browse…</button></div>
          <div class="field-msg" id="folder-msg"></div>
        </section>`}

        <section class="new-project-section">
          <label class="switch new-project-github-toggle"><input type="checkbox" id="github-enabled" role="switch"/>
            <span class="slider" aria-hidden="true"></span><span>Work on a GitHub repository</span></label>
          <div id="github-fields" class="new-project-github" hidden>
            <label for="github-repo">Repository</label>
            <input id="github-repo" type="text" name="repo" placeholder="owner/name or GitHub URL" disabled/>
            <label for="github-base">Base branch <span class="hint">Optional; uses the repository’s default branch</span></label>
            <input id="github-base" type="text" name="base" disabled/>
            <p class="muted small">GitHub projects use a new or empty folder. Add your token in <a href="#/settings/github">Settings</a>.</p>
          </div>
        </section>

        <details class="advanced new-project-more">
          <summary>More options</summary>
          <div class="new-project-more-body">
            <div id="agent-options"></div>
            <section class="new-project-option-group">
              <h3>Limits per run</h3>
              <div class="new-project-limits">
                <div><label for="new-project-steps">Step limit</label><input id="new-project-steps" type="number" name="turn_limit" min="0" max="500" value="${esc(settings.default_turn_limit ?? 50)}"/></div>
                <div><label for="new-project-minutes">Time limit (minutes)</label><input id="new-project-minutes" type="number" name="max_minutes" min="0" max="1440" value="${esc(settings.default_max_minutes ?? 60)}"/></div>
                <div data-new-project-budget hidden><label for="new-project-budget">Budget (USD)</label><input id="new-project-budget" type="number" name="budget_usd" min="0" max="1000" step="0.1" value="${esc(settings.default_budget_usd ?? 5)}"/></div>
              </div>
              <p class="muted small">0 means no limit.</p>
            </section>
            <section class="new-project-option-group">
              <h3>Schedule</h3>
              <p class="muted small">You can change this later under Scheduled tasks.</p>
              <div id="schedule-box">${scheduleHtml}</div>
              <label class="inline-choice new-project-enabled"><input type="checkbox" name="enabled" checked/> Turn the schedule on now</label>
            </section>
            <section class="new-project-option-group">
              <label for="new-project-task-prompt">Standing instruction for every session</label>
              <textarea id="new-project-task-prompt" name="task_prompt">${esc(taskPrompt)}</textarea>
            </section>
          </div>
        </details>

        <div class="new-project-actions"><button class="primary" type="submit">Create</button><a class="btn" href="#/">Cancel</a></div>
      </form>
    </div>`;
}
