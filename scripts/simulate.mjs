#!/usr/bin/env node
// Runs the period simulations in test/sim and writes each one's timeline to sim-reports/ (not tracked).
// Nothing here reaches a real phone, lock, camera or the hosted service: the simulations run under the test
// runner, with test/noPaidApis.ts blocking the network, and test/sim/safety.ts refuses to start otherwise.
// Usage: npm run simulate            every simulation
//        npm run simulate -- crew    only files whose name has "crew"
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const only = process.argv.slice(2).filter((arg) => !arg.startsWith("-"));
const filters = only.length > 0 ? only.map((name) => `test/sim/${name}`) : ["test/sim/"];
const reports = join(root, "sim-reports");
const run = spawnSync(process.execPath, [join(root, "node_modules", "vitest", "vitest.mjs"), "run", "--project", "shared", ...filters], {
  cwd: root,
  stdio: "inherit",
  // SIM_FULL: a scenario with a short everyday run does its whole period here.
  env: { SIM_FULL: "1", ...process.env, SIM_REPORT_DIR: reports },
});
if (run.status === 0) console.log(`\nTimelines are in ${reports}`);
process.exit(run.status ?? 1);
