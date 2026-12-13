import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { build, prepare, run, selectionIdentity, taskPrompt, taskSelection, temporary, toolPath } from "./workspace.mjs";
import { cases } from "./cases.mjs";
import { reviewArms, reviewPrompt, evidenceObserver } from "./review.mjs";
import { eventCounter } from "./metrics.mjs";

const judge = fileURLToPath(new URL("./judge.mjs", import.meta.url));

export async function codex(dir, prompt, { timeout, model, review }) {
  const args = [
    "exec", "--ignore-user-config", "--ephemeral", "--json", "--skip-git-repo-check",
    "--sandbox", "workspace-write", "--model", model,
    "-c", 'model_reasoning_effort="low"', "-c", "project_doc_max_bytes=0", "-"
  ];
  const counter = eventCounter(review ? evidenceObserver() : undefined);
  const child = spawn("codex", args, {
    cwd: dir, stdio: ["pipe", "pipe", "pipe"], detached: true,
    env: { HOME: process.env.HOME, PATH: toolPath, CODEX_HOME: process.env.CODEX_HOME, TMPDIR: dir }
  });
  let diagnostics = "";
  child.stderr.on("data", chunk => { diagnostics = (diagnostics + chunk).slice(-2048); });
  const stream = createInterface({ input: child.stdout });
  stream.on("line", line => counter.add(line));
  const exit = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  let timedOut = false;
  const kill = () => {
    if (child.pid && child.exitCode === null) {
      try { process.kill(-child.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    }
  };
  const timer = setTimeout(() => { timedOut = true; kill(); }, timeout * 1000);
  process.once("SIGINT", kill);
  process.once("SIGTERM", kill);
  try {
    child.stdin.on("error", () => {});
    child.stdin.end(prompt);
    const result = counter.finish(await exit, timedOut);
    if (result.status === "agent_error") {
      const reason = diagnostics.match(/not logged in|unauthorized|rate limit|quota|unsupported|unknown model|timed out|connection|unexpected argument|no such file|config error/i);
      console.error("Codex did not complete:", reason?.[0] ?? "check login, model and CLI version");
    }
    return result;
  } finally {
    clearTimeout(timer);
    process.off("SIGINT", kill);
    process.off("SIGTERM", kill);
    stream.close();
  }
}

// Only regular TypeScript source files cross into a fresh checkout. In
// particular, solver changes to scripts, compiled JS and tests cannot pass.
function transfer(dir, clean) {
  const src = path.join(dir, "cli/src");
  const target = path.join(clean, "cli/src");
  if (fs.realpathSync(src) !== src) throw new Error("Unexpected source root");
  fs.rmSync(target, { recursive: true, force: true });
  fs.cpSync(src, target, {
    recursive: true,
    filter(file) {
      const stat = fs.lstatSync(file);
      if (stat.isDirectory()) return true;
      if (!stat.isFile() || !file.endsWith(".ts")) throw new Error("Unexpected candidate file");
      return true;
    }
  });
}

export async function trial(task, arm, repeat, options, solve = codex) {
  const spec = cases[task];
  const base = spec.base;
  const dir = temporary();
  const row = { task, arm, repeat, base, model: options.model, effort: "low" };
  try {
    prepare(dir, base, { knowledge: arm !== "off" });
    build(dir);
    const started = performance.now();
    const selection = arm === "adaptive" ? taskSelection(dir, spec.prompt) : undefined;
    const review = reviewArms.includes(arm);
    const experiment = review ? reviewPrompt(dir, spec, arm) : undefined;
    const prompt = experiment?.prompt ?? taskPrompt(dir, spec, arm, selection);
    if (experiment) {
      row.promptSha256 = experiment.promptSha256;
      row.availableReviewReason = "unknown";
      row.warningShown = Boolean(experiment.warning);
    }
    row.preparationMs = Math.round(performance.now() - started);
    if (selection) {
      Object.assign(row, selectionIdentity(selection));
      row.passageCount = selection.passages.length;
      row.passageTokens = selection.estimatedTokens;
    }
    row.promptBytes = Buffer.byteLength(prompt);
    const start = performance.now();
    const result = await solve(dir, prompt, { ...options, review });
    Object.assign(row, result, { ms: Math.round(performance.now() - start) });
    if (row.status !== "completed") return row;
    const clean = temporary();
    try {
      prepare(clean, base);
      transfer(dir, clean);
      const raw = run(clean, "codex", ["sandbox", "-c", 'sandbox_mode="workspace-write"', "--", process.execPath, judge, task, ...(review ? ["--review"] : [])],
        { timeout: 90000 });
      const outcome = JSON.parse(raw);
      if (review) {
        row.originalPassed = outcome.passed;
        row.unmappedPassed = outcome.unmapped?.passed ?? null;
        if (outcome.unmapped && !outcome.unmapped.passed) row.unmappedFailure = outcome.unmapped.failure;
      }
      row.status = outcome.passed && (!review || row.unmappedPassed) ? "pass" : "fail";
      if (row.status === "fail") row.failure = outcome.failure ?? row.unmappedFailure;
    } finally {
      fs.rmSync(clean, { recursive: true, force: true });
    }
    return row;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
