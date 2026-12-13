import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { updateAgents } from '../scripts/agent-updates.mjs';

const sdk = '@anthropic-ai/claude-agent-sdk';
const kimi = 'https://code.kimi.com/kimi-code';
const repo = 'google-antigravity/antigravity-cli';
const installer = [
  'KIMI_DOWNLOAD_BASE="https://code.kimi.com/kimi-code"',
  '    version="$(_download "${KIMI_DOWNLOAD_BASE}/latest" | tr -d \'[:space:]\')"',
].join('\n');
const docker = [
  '# ARG CODEX_VERSION=keep-this', '  ARG   CODEX_VERSION=0.9.9  # comment', '',
  'ARG KIMI_VERSION=2.8.1\t', 'ARG AGY_VERSION=1.5.23',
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
    const dependencies = { [sdk]: '^0.3.300' };
    write('package.json', JSON.stringify({ dependencies }));
    write('package-lock.json', JSON.stringify({ packages: {
      '': { dependencies }, ['node_modules/' + sdk]: { version: v },
    } }));
  }
  write('Dockerfile', docker);
  setSdk(current['Claude Agent SDK']);
  const latest = { ...current, ...changes };
  const assets = files.map((name, i) => ({ name, digest: 'sha256:' + hashes[i] }));
  const release = { tag_name: latest.Antigravity, assets };
  const download = `https://github.com/${repo}/releases/download/${release.tag_name}/`;
  const responses = {
    'https://registry.npmjs.org/@openai%2fcodex/latest': { version: latest.Codex },
    'https://registry.npmjs.org/@anthropic-ai%2fclaude-agent-sdk/latest': { version: latest['Claude Agent SDK'] },
    [`${kimi}/install.sh`]: installer,
    [`${kimi}/latest`]: latest.Kimi + '\n',
    [`https://api.github.com/repos/${repo}/releases/latest`]: release,
  };
  const requests = [], warnings = [];
  async function fetchImpl(url) {
    requests.push(url);
    const data = responses[url];
    assert.ok(data, `Unexpected request for ${url}`);
    if (data instanceof Response) return data;
    return typeof data === 'string' ? new Response(data) : Response.json(data);
  }
  function update(options) {
    return updateAgents({ root, fetchImpl, warn: message => warnings.push(message),
      run: () => assert.fail('Unexpected npm call'), ...options });
  }
  function archives() {
    for (const name of files) responses[download + name] = 'archive ' + name;
  }
  return { root, read, write, setSdk, update, responses, requests, warnings, release, download, archives };
}

test('check compares numeric components and the locked SDK, without fetching archives or editing files', async t => {
  const f = fixture(t, { Codex: '0.10.0', Kimi: '2.10.0', Antigravity: '2.0.0', 'Claude Agent SDK': '0.3.320' });
  assert.deepEqual(await f.update(), {
    current, latest: { Codex: '0.10.0', Kimi: '2.10.0', Antigravity: '2.0.0', 'Claude Agent SDK': '0.3.320' },
    newer: ['Codex', 'Kimi', 'Antigravity'],
  });
  assert.equal(f.requests.length, 5);
  assert.equal(f.read('Dockerfile'), docker);
});

test('apply ignores prerelease tags and non-version strings from every source', async t => {
  const f = fixture(t, { Codex: '1.0.0-alpha.1', Kimi: '2.9.0b1', Antigravity: 'v1.6.0-rc.2', 'Claude Agent SDK': '1.0.0-beta' });
  const result = await f.update({ apply: true });
  assert.deepEqual(result.newer, []);
  assert.deepEqual(Object.values(result.latest), [null, null, null, null]);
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

test('Kimi needs a recognized lookup, never follows arbitrary installer URLs, and does not block Codex', async t => {
  const f = fixture(t, { Codex: '1.0.0' });
  f.responses[kimi + '/install.sh'] = installer.replace(kimi, 'https://example.invalid');
  const result = await f.update({ apply: true });
  assert.deepEqual(result.newer, ['Codex']);
  assert.match(f.warnings[0], /Kimi unchanged: unrecognized latest version source/);
  assert.equal(f.requests.length, 4);
  assert.equal(f.read('Dockerfile'), docker.replace('VERSION=0.9.9', 'VERSION=1.0.0'));
});

test('Kimi lookup failure warns and leaves its pin alone', async t => {
  const f = fixture(t);
  f.responses[kimi + '/latest'] = new Response('', { status: 503 });
  assert.deepEqual((await f.update({ apply: true })).newer, []);
  assert.match(f.warnings[0], /Kimi unchanged: HTTP 503/);
});

test('apply verifies both archives and preserves every other byte, including CRLF and no final newline', async t => {
  const f = fixture(t, { Antigravity: '1.5.30', Kimi: '2.10.0', Codex: '0.10.0' });
  const expected = JSON.stringify(await f.update());
  f.archives();
  f.release.assets[0].digest = null;
  f.release.assets.push({ name: 'SHA256SUMS' });
  f.responses[f.download + 'SHA256SUMS'] = files.map((name, i) => hashes[i] + '  ' + name).join('\n');
  await f.update({ apply: true, expected });
  assert.equal(f.read('Dockerfile'), docker.replace('VERSION=0.9.9', 'VERSION=0.10.0').replace('2.8.1', '2.10.0')
    .replace('1.5.23', '1.5.30').replace('a'.repeat(64), hashes[0]).replace('b'.repeat(64), hashes[1]));
});

test('no published hashes still pins both locally computed digests', async t => {
  const f = fixture(t, { Antigravity: 'v1.6.0' });
  f.archives();
  for (const asset of f.release.assets) delete asset.digest;
  await f.update({ apply: true });
  assert.equal(f.read('Dockerfile'), docker.replace('1.5.23', 'v1.6.0')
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
  await assert.rejects(f.update({ apply: true, run() {} }), /did not lock/);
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

test('missing lock entry, malformed checksums and duplicate pins fail before any requests', async t => {
  const f = fixture(t);
  f.write('package-lock.json', '{"packages":{}}');
  await assert.rejects(f.update(), /Claude Agent SDK pin/);
  f.setSdk('0.3.330');
  f.write('Dockerfile', docker.replace('b'.repeat(64), 'oops'));
  await assert.rejects(f.update(), /Invalid AGY_SHA256_ARM64/);
  f.write('Dockerfile', docker + '\nARG KIMI_VERSION=2.0.0');
  await assert.rejects(f.update(), /Expected one Dockerfile ARG KIMI_VERSION/);
  assert.deepEqual(f.requests, []);
});

test('apply refuses a different set of releases from the one approved for testing', async t => {
  const f = fixture(t, { Kimi: '2.9.0' });
  const expected = JSON.stringify(await f.update());
  f.responses[kimi + '/latest'] = '2.10.0';
  await assert.rejects(f.update({ apply: true, expected }), /changed since --check/);
  assert.equal(f.read('Dockerfile'), docker);
});
