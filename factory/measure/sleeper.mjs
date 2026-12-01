// A check program that just lasts: `node sleeper.mjs <seconds>`. RunAutomatedChecks runs it as the project's check, so the activity
// beats its heartbeat (checkHeartbeatMs) for the whole time. It does no work and spends no CPU.
const seconds = Number(process.argv[2] ?? "1");
setTimeout(() => process.exit(0), seconds * 1000);
