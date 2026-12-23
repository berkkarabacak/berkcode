// The start page ("Control room"): 30 days of work in numbers, the agents and what they finished, and the days.
// Everything on it comes from GET /api/overview (src/overview.js). Nothing is a sample.
import { $, $$, api, esc, state, icon, agentAvatar, fmtDuration, timeAgo } from './util.js';
import { untilText } from './availability.js';
import { driftingColours, reducedMotion } from './colours.js';
import { rollNumber, slideRows } from './motion.js';

const REFRESH_MS = 30_000;
const RESULTS = 5;
const plural = (n, one) => `${n.toLocaleString('en-US')} ${one}${n === 1 ? '' : 's'}`;
const dayName = (day, options) => new Date(`${day}T12:00:00`).toLocaleDateString('en-GB', options);
const resultHref = (r) => `#/project/${r.project_id}${r.conversation_id == null ? '' : `/chat/${r.conversation_id}`}`;

const STATS = [
  ['sessions', 'Work sessions', {}],
  ['hours', 'Hours worked by agents', { maximumFractionDigits: 0 }],
  ['finished', 'Finished successfully', {}],
  ['cost_usd', 'Paid to AI services', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }],
];

const frameHtml = () => `
  <div class="home">
    <section class="home-hero" aria-labelledby="home-title">
      <div class="home-colours" id="home-colours" aria-hidden="true"></div>
      <div class="home-hero-text">
        <h1 id="home-title">One control room for all your AI agents</h1>
        <p class="home-live" id="home-live" role="status"><span class="home-live-dot"></span><span>Looking at the agents…</span></p>
      </div>
      <div class="home-actions">
        ${state.guest ? '' : `<a class="btn primary" href="#/new">${icon('plus')} New project</a>`}
        <button type="button" id="home-talk">${icon('mic')} Talk to Subcrew</button>
      </div>
      <dl class="home-stats" aria-label="The last 30 days">
        ${STATS.map(([key, label]) => `<div><dt>${label}</dt><dd data-stat="${key}">0</dd></div>`).join('')}
      </dl>
    </section>
    <section class="home-flow" id="home-flow" aria-labelledby="home-flow-title">
      <h2 class="sr-only" id="home-flow-title">The agents and their latest results</h2>
      <svg class="home-beams" id="home-beams" aria-hidden="true"></svg>
      <div class="home-col">
        <h3>Agents</h3>
        <ul class="home-agents" id="home-agents"></ul>
      </div>
      <div class="home-hub" id="home-hub"><img src="/icon.png" alt="" width="44" height="44" /><span>Subcrew</span></div>
      <div class="home-col">
        <h3 id="home-results-title">Latest results</h3>
        <ul class="home-results" id="home-results"></ul>
      </div>
      <p class="home-note muted small">The more dots leave an agent, the more it worked in the last 30 days.</p>
    </section>
    <section class="home-days" aria-labelledby="home-days-title">
      <header><h2 id="home-days-title">Hours worked each day</h2><a href="#/usage">See all numbers</a></header>
      <div class="home-chart" id="home-chart"></div>
    </section>
  </div>`;

/** What the page says first: who works now, or when the last result came in. */
export function liveLine({ working, latest }) {
  if (working.length === 1) return `${working[0].agent_label} is working on ${working[0].project}`;
  if (working.length) return `${working.length} agents are working right now`;
  if (latest[0]) return `All quiet now. The last result came in ${timeAgo(latest[0].ended_at)}`;
  return 'Ready for the first project';
}

/** An agent's line under its name. */
export function agentNote(a, working, now = Date.now()) {
  if (working) return ['working', 'Working now'];
  if (a.available) return a.sessions ? ['ready', `${a.hours < 1 ? '<1' : Math.round(a.hours)} h`, ` · ${plural(a.sessions, 'session')}`] : ['ready', 'Ready'];
  const until = a.until ? ` until ${untilText(a.until, undefined, now)}` : '';
  return ['resting', a.reason === 'credit' ? 'Out of credit' : a.reason === 'cap' ? `Monthly cap reached${until}` : `Resting${until}`];
}

/** How many dots travel along an agent's line: 0 (did nothing) to 7 (did the most). */
export const dotCount = (hours, most) => (hours > 0 && most > 0 ? Math.max(1, Math.round((hours / most) * 7)) : 0);

/** The chart's top line: the next round number of hours above the busiest day. */
export function niceTop(max) {
  const steps = [1, 2, 4, 6, 8, 12, 16, 20, 24, 32, 40, 60, 80, 100, 160, 200];
  return steps.find((s) => s >= max) ?? Math.ceil(max / 100) * 100;
}

export function chartHtml(days) {
  const top = niceTop(Math.max(...days.map((d) => d.hours), 0));
  const label = (d) => dayName(d.day, { day: 'numeric', month: 'short' });
  const marks = [0, 7, 14, 21, days.length - 1];
  return `
    <div class="home-grid" aria-hidden="true"><span>${top} h</span><span>${top / 2} h</span><span>0</span></div>
    <div class="home-bars" aria-hidden="true">
      ${days.map((d, i) => `<div class="home-bar" data-day="${i}"><i style="--v:${top ? (d.hours / top).toFixed(4) : 0};--i:${i}"${d.hours ? '' : ' class="is-quiet"'}></i></div>`).join('')}
    </div>
    <div class="home-axis" aria-hidden="true">${marks.map((i) => `<span style="--at:${(i + 0.5) / days.length}">${i === days.length - 1 ? 'Today' : label(days[i])}</span>`).join('')}</div>
    <div class="home-tip" id="home-tip" hidden></div>
    <div class="sr-only"><table><caption>Hours worked each day</caption><thead><tr><th>Day</th><th>Hours</th><th>Sessions</th></tr></thead>
      <tbody>${days.map((d) => `<tr><td>${label(d)}</td><td>${d.hours}</td><td>${d.sessions}</td></tr>`).join('')}</tbody></table></div>`;
}

export function mountHome(view, { onTalk }) {
  let closed = false;
  let data = null;
  let drawn = {};
  let stopColours = () => {};
  let timer = null;
  let frame = 0;
  const redrawBeams = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(drawBeams);
  };
  const sizes = new ResizeObserver(redrawBeams);

  function build() {
    view.innerHTML = frameHtml();
    stopColours = driftingColours($('#home-colours', view));
    $('#home-talk', view).addEventListener('click', onTalk);
    for (const id of ['#home-agents', '#home-results']) slideRows($(id, view));
    sizes.observe($('#home-flow', view));
    const chart = $('#home-chart', view);
    const hide = () => {
      const tip = $('#home-tip', chart);
      if (tip) tip.hidden = true;
      $('.home-bar.on', chart)?.classList.remove('on');
    };
    chart.addEventListener('pointermove', (e) => {
      const bar = e.target.closest('.home-bar');
      if (!bar) return hide();
      hide();
      bar.classList.add('on');
      const d = data.days[Number(bar.dataset.day)];
      const tip = $('#home-tip', chart);
      tip.innerHTML = `<b>${d.hours} h</b> ${plural(d.sessions, 'session')}<br><span>${dayName(d.day, { weekday: 'long', day: 'numeric', month: 'long' })}</span>`;
      tip.hidden = false;
      const at = bar.offsetLeft + bar.offsetWidth / 2 + bar.parentElement.offsetLeft;
      const half = tip.offsetWidth / 2;
      tip.style.left = `${Math.min(Math.max(at, half), chart.clientWidth - half)}px`;
    });
    chart.addEventListener('pointerleave', hide);
  }

  function draw() {
    const working = data.working.map((w) => ({ ...w, agent_label: data.agents.find((a) => a.agent === w.agent)?.label ?? 'An agent' }));
    const live = $('#home-live', view);
    live.classList.toggle('on', working.length > 0);
    const line = liveLine({ working, latest: data.latest });
    if (live.lastElementChild.textContent !== line) live.lastElementChild.textContent = line;
    for (const [key, , format] of STATS) {
      const el = $(`[data-stat="${key}"]`, view);
      if (el.dataset.value !== String(data.totals[key])) rollNumber(el, data.totals[key], format);
    }
    const busy = new Set(working.map((w) => w.agent));
    const agents = [...data.agents].sort((a, b) => busy.has(b.agent) - busy.has(a.agent) || b.hours - a.hours);
    const agentsHtml = agents.map((a) => {
      const [kind, text, more = ''] = agentNote(a, busy.has(a.agent));
      return `<li class="home-agent is-${kind}" data-agent="${a.agent}">${agentAvatar(a.agent, 18)}<span><b>${esc(a.label)}</b><small>${esc(text)}<span class="home-more">${esc(more)}</span></small></span><i aria-hidden="true"></i></li>`;
    });
    const results = [
      ...working.slice(0, 3).map((w) => ({ key: `w${w.project_id}`, agent: w.agent, href: `#/project/${w.project_id}`, title: w.project, text: 'Working now', live: true, meta: `for ${fmtDuration(Date.now() - Date.parse(w.since))}` })),
      ...data.latest.map((r) => ({ key: `r${r.id}`, agent: r.agent, href: resultHref(r), title: r.project, text: r.summary || r.title, meta: [timeAgo(r.ended_at), r.files ? plural(r.files, 'file') : ''].filter(Boolean).join(' · ') })),
    ].slice(0, RESULTS);
    const resultsHtml = results.map((r) => `<li data-key="${r.key}" data-agent="${r.agent}" class="${r.live ? 'live' : ''}"><a href="${r.href}">${agentAvatar(r.agent, 16)}<span><b>${esc(r.title)}</b><small>${esc(r.text)}</small></span><time>${esc(r.meta)}</time></a></li>`);
    rows($('#home-agents', view), agentsHtml, 'agent');
    rows($('#home-results', view), resultsHtml, 'key');
    $('#home-results-title', view).textContent = working.length ? 'Working now, and the latest results' : 'Latest results';
    if (!results.length) $('#home-results', view).innerHTML = '<li class="home-none muted">Finished work shows up here.</li>';
    const days = JSON.stringify(data.days);
    if (drawn.days !== days) {
      $('#home-chart', view).innerHTML = chartHtml(data.days);
      $('#home-chart', view).classList.toggle('again', Boolean(drawn.days));
      drawn.days = days;
    }
    drawn.busy = busy;
    redrawBeams();
  }

  /** Puts the new rows in place and keeps the ones that stay, so they slide instead of blinking. */
  function rows(list, html, key) {
    const old = new Map($$('li', list).filter((li) => li.dataset[key]).map((li) => [li.dataset[key], li]));
    const box = document.createElement('ul');
    box.innerHTML = html.join('');
    const next = [...box.children].map((li) => {
      const kept = old.get(li.dataset[key]);
      if (!kept) return li;
      if (kept.innerHTML !== li.innerHTML) kept.innerHTML = li.innerHTML;
      if (kept.className !== li.className) kept.className = li.className;
      return kept;
    });
    for (const li of [...list.children]) if (!next.includes(li)) li.remove();
    next.forEach((li, i) => { if (list.children[i] !== li) list.insertBefore(li, list.children[i] ?? null); });
  }

  function drawBeams() {
    const flow = $('#home-flow', view);
    const svg = $('#home-beams', view);
    if (closed || !data || !flow) return;
    const box = flow.getBoundingClientRect();
    const hub = $('#home-hub', view).getBoundingClientRect();
    const stacked = getComputedStyle(svg).display === 'none';
    if (stacked || !hub.width) return svg.replaceChildren();
    const most = Math.max(...data.agents.map((a) => a.hours));
    const midY = hub.top + hub.height / 2 - box.top;
    const beam = (x1, y1, x2, y2) => `M${x1.toFixed(1)} ${y1.toFixed(1)}C${((x1 + x2) / 2).toFixed(1)} ${y1.toFixed(1)} ${((x1 + x2) / 2).toFixed(1)} ${y2.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`;
    const parts = [];
    let count = 0; // spreads the dots of the lines, so they do not all set off together
    const add = (d, agent, dots, live, phase = 0) => {
      parts.push(`<path class="home-line ${agent}${live ? ' live' : ''}" d="${d}"/>`);
      if (reducedMotion()) return;
      const seconds = live ? 2.2 : 5.5;
      for (let i = 0; i < dots; i += 1) {
        parts.push(`<circle class="home-dot ${agent}" r="${live ? 3 : 2.4}"><animateMotion dur="${seconds}s" begin="${(-seconds * (i / dots + phase)).toFixed(2)}s" repeatCount="indefinite" path="${d}"/></circle>`);
      }
    };
    for (const li of $$('.home-agent', flow)) {
      const r = li.getBoundingClientRect();
      const a = data.agents.find((x) => x.agent === li.dataset.agent);
      const live = drawn.busy.has(a.agent);
      add(beam(r.right - box.left, r.top + r.height / 2 - box.top, hub.left - box.left, midY), a.agent, live ? 6 : dotCount(a.hours, most), live, (count += 0.37));
    }
    for (const li of $$('#home-results > li[data-agent]', flow)) {
      const r = li.getBoundingClientRect();
      add(beam(hub.right - box.left, midY, r.left - box.left, r.top + r.height / 2 - box.top), li.dataset.agent, li.classList.contains('live') ? 5 : 1, li.classList.contains('live'), (count += 0.37));
    }
    const key = `${box.width}x${box.height}|${parts.join('')}`;
    if (drawn.beams === key) return;
    drawn.beams = key;
    svg.setAttribute('viewBox', `0 0 ${box.width} ${box.height}`);
    svg.innerHTML = parts.join('');
  }

  build();
  timer = setInterval(() => { if (document.visibilityState === 'visible') refresh().catch(() => {}); }, REFRESH_MS);

  async function refresh() {
    const next = await api('GET', '/api/overview');
    if (closed) return;
    data = next;
    draw();
  }

  return {
    refresh,
    close() {
      closed = true;
      clearInterval(timer);
      cancelAnimationFrame(frame);
      sizes.disconnect();
      stopColours();
    },
  };
}
