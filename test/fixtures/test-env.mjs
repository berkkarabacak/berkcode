// The SDK and child test servers must never send a fixture key to Anthropic.
process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:1';

// When the suite runs inside Subcrew, each fake CLI must use the test's own data directory.
// Individual fixtures can still supply explicit homes after this preload.
for (const name of ['RUNNER_CODEX_HOME', 'RUNNER_CODEX_API_HOME', 'RUNNER_ANTIGRAVITY_HOME']) {
  delete process.env[name];
}
