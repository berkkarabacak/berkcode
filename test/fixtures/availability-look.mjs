// One start of the app as far as the availability watcher goes (test/stand-in.test.js): a fresh process, so its first
// look, at the time given (epoch ms, argv[2]). Prints the activity report's availability part at that time as JSON.
// The environment (RUNNER_DATA_DIR, the fake agents) comes from the test.
const at = Number(process.argv[2]);
const { availabilityTick } = await import('../../src/availability.js');
const { subscriptionStatus } = await import('../../src/accounts.js');
const { activityReport } = await import('../../src/dailyStats.js');
await availabilityTick({ now: at, hooks: {} });
// Let the fake CLIs' status checks that the look may have started finish before this process ends.
await Promise.all(['codex', 'kimi', 'antigravity'].map((agent) => subscriptionStatus(agent).catch(() => null)));
process.stdout.write(JSON.stringify(activityReport({ period: '7d', nowMs: at }).availability));
process.exit(0);
