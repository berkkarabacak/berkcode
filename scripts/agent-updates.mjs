// Run from the repository root. --check only reads metadata. --apply also verifies
// the two Linux archives and lets npm update the SDK and its platform packages.
import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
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

export const programs = {
  codex: 'Codex', kimi: 'Kimi', antigravity: 'Antigravity', 'claude-sdk': 'Claude Agent SDK',
};

export function heldPrograms(value = '') {
  return new Set(value.toLowerCase().split(',').map(s => s.trim()).filter(Boolean));
}

function isNewer(candidate, pin) {
  const next = candidate.split('.');
  const current = pin.split('.');
  for (let i = 0; i < 3; i++) {
    if (next[i] !== current[i]) return BigInt(next[i]) > BigInt(current[i]);
  }
  return false;
}

function argLine(name) {
  return new RegExp(`^([ \\t]*ARG[ \\t]+${name}=)([^ \\t\\r\\n#]+)`, 'gm');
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

function readPin(root, id) {
  const docker = readFileSync(join(root, 'Dockerfile'), 'utf8');
  function arg(name) {
    const matches = [...docker.matchAll(argLine(name))];
    if (matches.length !== 1) throw new Error(`Expected one Dockerfile ARG ${name}`);
    return matches[0][2];
  }
  const pin = id === 'claude-sdk'
    ? JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')).packages?.[`node_modules/${sdk}`]?.version
    : arg(args[programs[id]]);
  if (typeof pin !== 'string' || !stable.test(pin)) throw new Error(`Invalid or missing ${programs[id]} pin`);
  if (id === 'antigravity') {
    if (![pin, 'v' + pin].includes(arg('AGY_TAG'))) throw new Error('Invalid AGY_TAG');
    for (const arch of architectures) {
      const key = 'AGY_SHA256_' + arch.toUpperCase();
      if (!sha256.test(arg(key))) throw new Error(`Invalid ${key}`);
    }
  }
  return pin;
}

function request(fetchImpl, token) {
  return async (url, timeout = 30_000) => {
    const options = { signal: AbortSignal.timeout(timeout) };
    if (token && new URL(url).origin === 'https://api.github.com') {
      options.headers = { Authorization: 'Bearer ' + token };
      options.redirect = 'error';
    }
    const response = await fetchImpl(url, options);
    if (!response.ok) throw new Error(`HTTP ${response.status} fetching ${url}`);
    return response;
  };
}

async function lookup(id, get) {
  if (id === 'kimi') {
    const version = (await (await get(`${kimiBase}/latest`)).text()).trim();
    if (!stable.test(version)) throw new Error('Invalid Kimi latest version');
    return { version };
  }
  if (id === 'antigravity') {
    const release = await (await get(`https://api.github.com/repos/${agyRepo}/releases/latest`)).json();
    if (release.draft || release.prerelease) return null;
    // Files replaced on an existing release get the wait too: count from the latest of the release and its archives.
    const times = [release.published_at, ...(release.assets ?? [])
      .filter(a => /^agy_cli_linux_(?:x64|arm64)\.tar\.gz$/.test(a.name)).map(a => a.updated_at)]
      .map(Date.parse).filter(Number.isFinite);
    const published = times.length ? new Date(Math.max(...times)).toISOString() : release.published_at;
    return { version: release.tag_name?.replace(/^v/, ''), published, release };
  }
  const name = id === 'codex' ? '@openai/codex' : sdk;
  const data = await (await get(`https://registry.npmjs.org/${name.replace('/', '%2f')}`)).json();
  const version = data['dist-tags']?.latest;
  return { version, published: data.time?.[version] };
}

export async function checkUpdates({
  root = process.cwd(), fetchImpl = fetch, token, now = Date.now(), ageHours = '6', hold = '',
  blocked = () => false, firstSeen = () => now, log = console.error,
  onFailure = (id, version, step, error) => { throw error; },
} = {}) {
  const hours = String(ageHours === '' ? '6' : ageHours).trim();
  if (!/^\d+(?:\.\d+)?$/.test(hours) || !Number.isFinite(Number(hours))) {
    throw new Error('Invalid AGENT_UPDATES_MIN_AGE_HOURS');
  }
  const get = request(fetchImpl, token);
  const held = heldPrograms(hold);
  for (const name of held) {
    if (!Object.hasOwn(programs, name)) log(`Unknown program in AGENT_UPDATES_HOLD: ${name} (use ${Object.keys(programs).join(', ')})`);
  }
  const ids = Object.keys(programs).filter(id => !held.has(id));
  // Fetch concurrently but evaluate in priority order, isolating lookup failures.
  const results = await Promise.allSettled(ids.map(id => lookup(id, get)));
  const current = {}, latest = {}, newer = [];
  let target;
  for (const [index, id] of ids.entries()) {
    const name = programs[id];
    let version = 'unknown';
    let step = 'release lookup';
    latest[name] = null;
    try {
      const result = results[index];
      if (result.status === 'rejected') throw result.reason;
      const info = result.value;
      const pin = current[name] = readPin(root, id);
      if (!info) continue;
      if (typeof info.version !== 'string' || !stable.test(info.version)) {
        if (/^\d+\.\d+\.\d+-/.test(info.version)) continue;
        throw new Error('Invalid release version');
      }
      version = latest[name] = info.version;
      if (!isNewer(version, pin) || blocked(id, version)) continue;
      step = 'release age';
      const published = id === 'kimi' ? await firstSeen(version) : Date.parse(info.published);
      if (!Number.isFinite(published)) throw new Error('Missing publication time');
      if (now - published < Number(hours) * 3_600_000) {
        log(`Skipping ${name} ${version} until it is ${hours} hours old`);
        continue;
      }
      newer.push(name);
      target ??= { id, name, pin, version, published, tag: info.release?.tag_name };
    } catch (error) {
      await onFailure(id, version, step, error);
    }
  }
  return { report: { current, latest, newer }, target };
}

function checkSdkFiles(before, after, version) {
  const expected = before.pkg.replace(/("@anthropic-ai\/claude-agent-sdk"\s*:\s*")[^"]+"/,
    (_, prefix) => prefix + '^' + version + '"');
  if (after.pkg !== expected || JSON.parse(after.pkg).dependencies[sdk] !== '^' + version) {
    throw new Error('Unexpected package.json change');
  }
  const key = 'node_modules/' + sdk;
  if (after.lock.packages[key]?.version !== version || after.lock.packages[''].dependencies[sdk] !== '^' + version) {
    throw new Error('npm did not lock the requested SDK');
  }
  // Remove only the SDK and its declared, platform-specific optional packages.
  for (const { lock } of [before, after]) {
    const packages = lock.packages;
    delete packages[''].dependencies[sdk];
    for (const name of Object.keys(packages[key].optionalDependencies ?? {})) {
      if (/^@anthropic-ai\/claude-agent-sdk-(linux|darwin|win32)-(x64|arm64)(-musl)?$/.test(name)) {
        delete packages['node_modules/' + name];
      }
    }
    delete packages[key];
  }
  if (!isDeepStrictEqual(before.lock, after.lock)) throw new Error('Unexpected package-lock.json change');
}

export async function applyUpdate(target, {
  root = process.cwd(), fetchImpl = fetch, token, run = execFileSync, stage = () => {},
} = {}) {
  const { id, pin, version, published, tag } = target;
  const get = request(fetchImpl, token);
  stage('release recheck');
  const info = await lookup(id, get);
  stage('changed since check');
  if (!Object.hasOwn(programs, id) || !stable.test(version) || info?.version !== version ||
      readPin(root, id) !== pin || !isNewer(version, pin) || info.release?.tag_name !== tag ||
      (id !== 'kimi' && Date.parse(info.published) !== published)) {
    throw new Error('Release information changed since check');
  }

  if (id === 'claude-sdk') {
    const files = () => ({
      pkg: readFileSync(join(root, 'package.json'), 'utf8'),
      lock: JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')),
    });
    stage('npm install');
    const before = files();
    const env = { ...process.env };
    delete env.GH_TOKEN;
    delete env.GITHUB_TOKEN;
    delete env.AGENT_UPDATES_VARIABLES_TOKEN;
    run('npm', ['install', `${sdk}@${version}`, '--save', '--ignore-scripts'],
      { cwd: root, stdio: 'inherit', env, timeout: 5 * 60_000 });
    stage('SDK package and lockfile guard');
    checkSdkFiles(before, files(), version);
    return;
  }
  const changes = { [args[programs[id]]]: version };
  if (id === 'antigravity') {
    stage('Antigravity download and checksum verification');
    changes.AGY_TAG = tag;
    const hashes = await agyChecksums(info.release, get);
    architectures.forEach((arch, i) => { changes[`AGY_SHA256_${arch.toUpperCase()}`] = hashes[i]; });
  }
  stage('Dockerfile edit');
  const dockerPath = join(root, 'Dockerfile');
  let edited = readFileSync(dockerPath, 'utf8');
  for (const [name, value] of Object.entries(changes)) {
    edited = edited.replace(argLine(name), (_, prefix) => prefix + value);
  }
  writeFileSync(dockerPath, edited);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  if (!['--check', '--apply'].includes(mode)) throw new Error('Use --check or --apply');
  const { report, target } = await checkUpdates({
    token: process.env.GH_TOKEN, hold: process.env.AGENT_UPDATES_HOLD, ageHours: process.env.AGENT_UPDATES_MIN_AGE_HOURS,
  });
  if (mode === '--apply' && target) await applyUpdate(target, { token: process.env.GH_TOKEN });
  console.log(JSON.stringify(report));
}
