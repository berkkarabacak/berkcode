import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkUpdates, applyUpdate } from '../scripts/agent-updates.mjs';

const sdk = '@anthropic-ai/claude-agent-sdk';
const kimi = 'https://code.kimi.com/kimi-code';
const repo = 'google-antigravity/antigravity-cli';
const now = Date.parse('2026-12-13T10:00:00Z');
const published = '2026-12-13T04:00:00Z';
const codexUrl = 'https://registry.npmjs.org/@openai%2fcodex';
const docker = [
  '# ARG CODEX_VERSION=keep-this', '  ARG   CODEX_VERSION=0.9.9  # comment', '',
  'ARG KIMI_VERSION=2.8.1\t', 'ARG AGY_VERSION=1.5.23', 'ARG AGY_TAG=1.5.23',
  'ARG AGY_SHA256_X64=' + 'a'.repeat(64), 'ARG AGY_SHA256_ARM64=' + 'b'.repeat(64),
  'RUN echo 0.9.9 $CODEX_VERSION',
].join('\r\n');
const current = { Codex: '0.9.9', Kimi: '2.8.1', Antigravity: '1.5.23', 'Claude Agent SDK': '0.3.330' };
const files = ['agy_cli_linux_x64.tar.gz', 'agy_cli_linux_arm64.tar.gz'];
const hashes = files.map(name => createHash('sha256').update('archive ' + name).digest('hex'));

function fixture(t, changes = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agent-updates-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const read = name => readFileSync(join(root, name), 'utf8');
  const write = (name, data) => writeFileSync(join(root, name), data);
  function setSdk(v) {
    const dependencies = { [sdk]: v === '0.3.330' ? '^0.3.300' : '^' + v };
    write('package.json', JSON.stringify({ dependencies }));
    write('package-lock.json', JSON.stringify({ packages: {
      '': { dependencies }, ['node_modules/' + sdk]: { version: v },
    } }));
  }
  write('Dockerfile', docker);
  setSdk(current['Claude Agent SDK']);
  const latest = { ...current, ...changes };
  const assets = files.map((name, i) => ({ name, digest: 'sha256:' + hashes[i] }));
  const release = { published_at: published, tag_name: latest.Antigravity, assets };
  const download = `https://github.com/${repo}/releases/download/${release.tag_name}/`;
  const responses = {
    [codexUrl]: { 'dist-tags': { latest: latest.Codex }, time: { [latest.Codex]: published } },
    'https://registry.npmjs.org/@anthropic-ai%2fclaude-agent-sdk': {
      'dist-tags': { latest: latest['Claude Agent SDK'] }, time: { [latest['Claude Agent SDK']]: published },
    },
    [`${kimi}/latest`]: latest.Kimi + '\n',
    [`https://api.github.com/repos/${repo}/releases/latest`]: release,
  };
  const requests = [], warnings = [];
  async function fetchImpl(url, options) {
    requests.push({ url, options });
    const data = responses[url];
    assert.ok(data, `Unexpected request for ${url}`);
    if (data instanceof Response) return data;
    return typeof data === 'string' ? new Response(data) : Response.json(data);
  }
  const options = { root, fetchImpl, now, firstSeen: () => Date.parse(published), log: message => warnings.push(message),
    run: () => assert.fail('Unexpected npm call') };
  const check = extra => checkUpdates({ ...options, ...extra });
  async function update({ apply, expected, ...extra } = {}) {
    const { report, target } = expected ?? await check(extra);
    if (apply && target) await applyUpdate(target, { ...options, ...extra });
    return report;
  }
  function archives() {
    for (const name of files) responses[download + name] = 'archive ' + name;
  }
  return { check, root, read, write, setSdk, update, responses, requests, warnings, release, download, archives };
}

test('check compares numeric components and the locked SDK, without fetching archives or editing files', async t => {
  const f = fixture(t, { Codex: '0.10.0', Kimi: '2.10.0', Antigravity: '2.0.0', 'Claude Agent SDK': '0.3.320' });
  assert.deepEqual(await f.update(), {
    current, latest: { Codex: '0.10.0', Kimi: '2.10.0', Antigravity: '2.0.0', 'Claude Agent SDK': '0.3.320' },
    newer: ['Codex', 'Kimi', 'Antigravity'],
  });
  assert.equal(f.requests.length, 4);
  assert.equal(f.read('Dockerfile'), docker);
});

test('apply ignores prerelease tags and non-version strings from every source', async t => {
  const f = fixture(t, { Codex: '1.0.0-alpha.1', Kimi: '2.8.1', Antigravity: 'v1.6.0-rc.2', 'Claude Agent SDK': '1.0.0-beta' });
  const result = await f.update({ apply: true });
  assert.deepEqual(result.newer, []);
  assert.deepEqual(Object.values(result.latest), [null, '2.8.1', null, null]);
  assert.equal(f.read('Dockerfile'), docker);
});

test('rejects GitHub draft and prerelease flags even for stable-looking tags', async t => {
  const f = fixture(t, { Antigravity: '1.6.0' });
  f.release.prerelease = true;
  assert.deepEqual((await f.update()).newer, []);
  f.release.prerelease = false;
  f.release.draft = true;
  assert.deepEqual((await f.update()).newer, []);
});

test('apply verifies both archives and preserves every other byte, including CRLF and no final newline', async t => {
  const f = fixture(t, { Antigravity: '1.5.30' });
  const expected = await f.check();
  f.archives();
  f.release.assets[0].digest = null;
  f.release.assets.push({ name: 'SHA256SUMS' });
  f.responses[f.download + 'SHA256SUMS'] = files.map((name, i) => hashes[i] + '  ' + name).join('\n');
  await f.update({ apply: true, expected });
  assert.equal(f.read('Dockerfile'), docker.replaceAll('1.5.23', '1.5.30').replace('a'.repeat(64), hashes[0]).replace('b'.repeat(64), hashes[1]));
});

test('no published hashes still pins both locally computed digests', async t => {
  const f = fixture(t, { Antigravity: 'v1.6.0' });
  f.archives();
  for (const asset of f.release.assets) delete asset.digest;
  await f.update({ apply: true });
  assert.equal(f.read('Dockerfile'), docker.replace('AGY_VERSION=1.5.23', 'AGY_VERSION=1.6.0').replace('AGY_TAG=1.5.23', 'AGY_TAG=v1.6.0')
    .replace('a'.repeat(64), hashes[0]).replace('b'.repeat(64), hashes[1]));
});

for (const source of ['GitHub digest', 'release notes', 'sidecar', 'checksums.txt']) {
  test(`a mismatching ${source} stops the entire update before npm or Dockerfile changes`, async t => {
    const f = fixture(t, { Antigravity: '1.5.30', 'Claude Agent SDK': '0.4.0' });
    f.archives();
    const wrong = '0'.repeat(64);
    if (source === 'GitHub digest') f.release.assets[1].digest = 'sha256:' + wrong;
    else if (source === 'release notes') f.release.body = files[1] + ' ' + wrong;
    else {
      const name = source === 'sidecar' ? files[1] + '.sha256' : source;
      f.release.assets.push({ name });
      f.responses[f.download + name] = source === 'sidecar' ? wrong :
        hashes[0] + '  ' + files[0] + '\n' + wrong + '  ' + files[1];
    }
    await assert.rejects(f.update({ apply: true }), /SHA-256 mismatch.*arm64/);
    assert.equal(f.read('Dockerfile'), docker);
  });
}

test('SDK updates go through npm with scripts disabled and must produce the requested lock', async t => {
  const f = fixture(t, { 'Claude Agent SDK': '0.4.0' });
  await assert.rejects(f.update({ apply: true, run() {} }), /Unexpected package.json/);
  const result = await f.update({ apply: true, run(command, args, options) {
    assert.equal(command, 'npm');
    assert.deepEqual(args, ['install', sdk + '@0.4.0', '--save', '--ignore-scripts']);
    assert.equal(options.cwd, f.root);
    f.setSdk('0.4.0');
  } });
  assert.deepEqual(result.newer, ['Claude Agent SDK']);
  assert.equal(f.read('Dockerfile'), docker);
  assert.deepEqual((await f.update()).newer, []);
});

test('missing lock entry, malformed checksums and duplicate pins fail closed', async t => {
  const f = fixture(t);
  f.write('package-lock.json', '{"packages":{}}');
  await assert.rejects(f.update(), /Claude Agent SDK pin/);
  f.setSdk('0.3.330');
  f.write('Dockerfile', docker.replace('b'.repeat(64), 'oops'));
  await assert.rejects(f.update(), /Invalid AGY_SHA256_ARM64/);
  f.write('Dockerfile', docker + '\nARG KIMI_VERSION=2.0.0');
  await assert.rejects(f.update(), /Expected one Dockerfile ARG KIMI_VERSION/);

});

test('apply refuses a changed version for the selected program', async t => {
  const f = fixture(t, { Kimi: '2.9.0' });
  const expected = await f.check();
  f.responses[kimi + '/latest'] = '2.10.0';
  await assert.rejects(f.update({ apply: true, expected }), /changed since check/);
  assert.equal(f.read('Dockerfile'), docker);
});

test('priority, holds and open issues skip individual versions without blocking other programs', async t => {
  const f = fixture(t, { Codex: '1.0.0', Kimi: '2.9.0', Antigravity: '2.0.0', 'Claude Agent SDK': '0.4.0' });
  assert.equal((await f.check()).target.id, 'codex');
  const blocked = (id, version) => id === 'codex' && version === '1.0.0';
  assert.equal((await f.check({ blocked })).target.id, 'kimi');
  assert.equal((await f.check({ blocked, hold: ' KIMI , claude-sdk' })).target.id, 'antigravity');
  assert.equal((await f.check({ hold: 'codex,kimi,antigravity' })).target.id, 'claude-sdk');
  assert.equal((await f.check({ hold: 'codex,kimi,antigravity,claude-sdk' })).target, undefined);
  await f.update({ apply: true });
  assert.equal(f.read('Dockerfile'), docker.replace('VERSION=0.9.9', 'VERSION=1.0.0'));
});

test('release age uses npm time, GitHub published_at and Kimi first sight including exact boundary', async t => {
  const f = fixture(t, { Codex: '1.0.0', Kimi: '2.9.0', Antigravity: '2.0.0', 'Claude Agent SDK': '0.4.0' });
  assert.deepEqual((await f.check({ now: now - 1 })).report.newer, []);
  assert.equal(f.warnings.length, 4);
  assert.equal((await f.check()).report.newer.length, 4);
  assert.equal((await f.check({ ageHours: '7' })).target, undefined);
  assert.equal((await f.check({ ageHours: '0', firstSeen: () => now })).report.newer.length, 4);
  assert.deepEqual((await f.check({ firstSeen: () => now })).report.newer, ['Codex', 'Antigravity', 'Claude Agent SDK']);
  await assert.rejects(f.check({ ageHours: '-1' }), /MIN_AGE/);
  delete f.responses[codexUrl].time;
  await assert.rejects(f.check(), /Missing publication time/);
  f.release.published_at = 'bad';
  await assert.rejects(f.check({ hold: 'codex' }), /Missing publication time/);
});

test('Antigravity archives replaced after the release get the wait too', async t => {
  const f = fixture(t, { Antigravity: '2.0.0' });
  f.release.assets[1].updated_at = new Date(now - 3_600_000).toISOString();
  const result = await f.check({ hold: 'codex,kimi,claude-sdk' });
  assert.equal(result.target, undefined);
  assert.ok(f.warnings.some(w => /Antigravity 2\.0\.0 until it is 6 hours old/.test(w)));
  f.release.assets[1].updated_at = new Date(now - 7 * 3_600_000).toISOString();
  assert.equal((await f.check({ hold: 'codex,kimi,claude-sdk' })).target.id, 'antigravity');
});

test('a misspelled hold name is reported and holds nothing', async t => {
  const f = fixture(t, { Codex: '1.0.0' });
  assert.equal((await f.check({ hold: 'sdk' })).target.id, 'codex');
  assert.ok(f.warnings.some(w => /Unknown program in AGENT_UPDATES_HOLD: sdk/.test(w)));
});

test('invalid or missing Kimi is reported, without running any installer or blocking other releases', async t => {
  const f = fixture(t, { Antigravity: '2.0.0' });
  for (const data of ['\n', '1.2', 'v1.2.3', '2.9.0b1', '2.9.0-rc.1', '2.9.0\n3.0.0', new Response('', { status: 503 })]) {
    const failures = [];
    f.responses[kimi + '/latest'] = data;
    const result = await f.check({ onFailure: (...args) => failures.push(args.slice(0, 3)) });
    assert.deepEqual(failures, [['kimi', 'unknown', 'release lookup']]);
    assert.equal(result.target.id, 'antigravity');
  }
  assert.ok(f.requests.every(r => !r.url.includes('install.sh')));
});

test('only api.github.com receives authentication, including during archive downloads', async t => {
  const f = fixture(t, { Antigravity: '2.0.0' });
  f.archives();
  await f.update({ apply: true, token: 'test-only' });
  for (const { url, options } of f.requests) {
    if (new URL(url).hostname === 'api.github.com') {
      assert.equal(options.headers.Authorization, 'Bearer test-only');
      assert.equal(options.redirect, 'error');
    } else assert.equal(options.headers, undefined);
  }
});

test('SDK guard allows its own optional platform package', async t => {
  const f = fixture(t, { 'Claude Agent SDK': '0.4.0' });
  await f.update({ apply: true, run() {
    f.setSdk('0.4.0');
    const lock = JSON.parse(f.read('package-lock.json'));
    const name = sdk + '-linux-x64';
    lock.packages['node_modules/' + sdk].optionalDependencies = { [name]: '0.4.0' };
    lock.packages['node_modules/' + name] = { version: '0.4.0', optional: true };
    f.write('package-lock.json', JSON.stringify(lock));
  } });
});

for (const [file, change] of [
  ['package.json', data => { data.scripts = { start: 'other' }; }],
  ['package-lock.json', data => { data.packages[''].dependencies.other = '1'; }],
  ['package-lock.json', data => { data.packages['node_modules/' + sdk + '-other'] = {}; }],
  ['package-lock.json', data => { data.packages['node_modules/' + sdk].version = '0.4.1'; }],
]) {
  test('SDK guard rejects ' + change.toString(), async t => {
    const f = fixture(t, { 'Claude Agent SDK': '0.4.0' });
    await assert.rejects(f.update({ apply: true, run() {
      f.setSdk('0.4.0');
      const data = JSON.parse(f.read(file));
      change(data);
      f.write(file, JSON.stringify(data));
    } }), /Unexpected package|did not lock/);
  });
}
