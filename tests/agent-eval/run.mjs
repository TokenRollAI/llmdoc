import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { execFileSync } from "node:child_process";
import { cases } from "./cases.mjs";
import { verifyControls } from "./controls.mjs";
import { summary } from "./metrics.mjs";
import { reviewArms } from "./review.mjs";
import { trial } from "./trials.mjs";
import { arms as defaults, root } from "./workspace.mjs";

const { values: args } = parseArgs({ options: {
  review: { type: "boolean" }, adaptive: { type: "boolean" }, live: { type: "boolean" }, task: { type: "string" }, model: { type: "string" },
  repeat: { type: "string", default: "1" }, timeout: { type: "string", default: "300" }
} });
if (args.review && args.adaptive) throw new Error("Choose --review or --adaptive.");
if (args.review && args.task !== "preflight") throw new Error("--review requires --task preflight");
const arms = args.review ? reviewArms : args.adaptive ? ["ondemand", "adaptive"] : defaults;
const tasks = args.task && args.task !== "all" ? [args.task] : Object.keys(cases);
if (tasks.some(t => !Object.hasOwn(cases, t))) throw new Error("Unknown task. Choose " + Object.keys(cases).join(", "));
if (args.live && (!args.model || !args.task)) throw new Error("--live requires --model and --task (name or all)");
if (args.live && process.env.CI) throw new Error("Live evaluation is disabled in CI.");
function integer(value, max) {
  if (!/^[1-9]\d*$/.test(value) || Number(value) > max) throw new Error("Expected a positive integer up to " + max);
  return Number(value);
}
const repeat = integer(args.repeat, 10);
const timeout = integer(args.timeout, 1800);
verifyControls(tasks);
if (args.live) {
  const cli = execFileSync("codex", ["--version"], { encoding: "utf8" }).trim();
  const parent = path.join(root, ".llmdoc-tmp/agent-eval");
  fs.mkdirSync(parent, { recursive: true });
  const file = path.join(fs.mkdtempSync(path.join(parent, "run-")), "results.json");
  console.log(file);
  const rows = [];
  const save = () => {
    const complete = rows.length === repeat * tasks.length * arms.length;
    const balanced = complete && repeat % arms.length === 0 && rows.every(row => ["pass", "fail"].includes(row.status));
    const report = {
      schema: 1, arms, cli, node: process.version, model: args.model, effort: "low", timeout, tasks, repeat,
      design: balanced ? "balanced-order" : "smoke", complete, rows, summary: summary(rows, arms)
    };
    fs.writeFileSync(file + ".tmp", JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(file + ".tmp", file);
  };
  save();
  outer: for (let round = 0; round < repeat; round++) {
    for (const [idx, task] of tasks.entries()) {
      for (let i = 0; i < arms.length; i++) {
        const arm = arms[(i + round + idx) % arms.length];
        console.log("Running", task, arm, round + 1);
        let result;
        try {
          result = await trial(task, arm, round + 1, { timeout, model: args.model });
        } catch (error) {
          console.error("Trial infrastructure failure:", error.message.slice(0, 240));
          result = { task, arm, repeat: round + 1, status: "harness_error" };
        }
        rows.push(result);
        save();
        console.log(result);
        if (["agent_error", "harness_error"].includes(result.status)) break outer;
      }
    }
  }
  if (repeat % arms.length) console.log("Smoke run only. Group order is not balanced.");
  console.log(`Median paired differences from ${arms[0]}. Negative values indicate lower consumption.`);
  console.table(summary(rows, arms));
  if (rows.some(row => !["pass", "fail"].includes(row.status))) process.exitCode = 1;
}
