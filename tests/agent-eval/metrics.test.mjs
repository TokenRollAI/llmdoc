import assert from "node:assert/strict";
import { test } from "node:test";
import { evidenceObserver } from "./review.mjs";
import { eventCounter, summary } from "./metrics.mjs";

test("usage and completed commands are counted without retaining content", () => {
  const counter = eventCounter();
  counter.add("non-JSON diagnostic");
  counter.add("null");
  const item = { type: "command_execution", command: "node cli/dist/bin/llmdoc.js show private.mdx", aggregated_output: "private" };
  counter.add(JSON.stringify({ type: "item.started", item }));
  counter.add(JSON.stringify({ type: "item.completed", item }));
  counter.add(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 42, cached_input_tokens: 7, output_tokens: 8 } }));
  assert.deepEqual(counter.finish(0, false), {
    status: "completed", input: 42, cached: 7, output: 8, commands: 1, retrievalCommands: 1
  });
});

test("incomplete turns, timeouts and unknown usage cannot look like cheap successes", () => {
  const counter = eventCounter();
  assert.equal(counter.finish(0, false).status, "agent_error");
  assert.equal(counter.finish(1, true).status, "timeout");
  counter.add('{"type":"turn.completed"}');
  assert.equal(counter.finish(0, false).input, null);
  counter.add('{"type":"turn.failed"}');
  assert.equal(counter.finish(0, false).status, "agent_error");
});

test("paired gains and losses require matching task and repetition with a valid baseline", () => {
  const row = (arm, repeat, status, ms) => ({ task: "relations", arm, repeat, status, ms });
  const report = summary([
    row("off", 1, "pass", 200), row("off", 2, "fail", 100), row("off", 3, "timeout", 300),
    row("ondemand", 1, "fail", 120), row("ondemand", 2, "pass", 80), row("ondemand", 3, "pass", 70),
    { ...row("ondemand", 1, "pass", 100), task: "summaries" }
  ]);
  assert.equal(report[0].errors, 1);
  assert.equal(report[0].deltaMs, 0);
  assert.deepEqual(report[1], {
    arm: "ondemand", attempts: 4, scored: 4, passed: 3, errors: 0, pairs: 2, wins: 1, losses: 1,
    unpaired: 2, deltaMs: -50, deltaPreparationMs: null, deltaTotalMs: null,
    deltaInput: null, deltaCached: null, deltaUncached: null, deltaOutput: null, deltaCommands: null
  });
  assert.equal(report[2].deltaMs, null);
});

test("uncached input is calculated per run before computing the median", () => {
  const [, demand] = summary([[200, 40], [500, 490], [100, 90]].flatMap(([input, cached], repeat) => [
    { task: "relations", arm: "off", status: "pass", repeat, input: 100, cached: 80 },
    { task: "relations", arm: "ondemand", status: "pass", repeat, input, cached }
  ]));
  assert.equal(demand.deltaUncached, -10);
});

test("adaptive mode compares to the on-demand run, without requiring an off run", () => {
  const results = summary([
    { task: "preflight", repeat: 1, arm: "ondemand", ms: 120, preparationMs: 0, status: "pass" },
    { task: "preflight", repeat: 1, arm: "adaptive", ms: 80, preparationMs: 50, status: "fail" }
  ], ["ondemand", "adaptive"]);
  assert.equal(results.length, 2);
  assert.equal(results[1].pairs, 1);
  assert.equal(results[1].deltaMs, -40);
  assert.equal(results[1].deltaPreparationMs, 50);
  assert.equal(results[1].deltaTotalMs, 10);
  assert.equal(results[1].losses, 1);
});

test("review observations require successful command output and retain no content", () => {
  const counter = eventCounter(evidenceObserver());
  const emit = (output, exit = 0) => counter.add(JSON.stringify({
    type: "item.completed", item: {
      type: "command_execution", command: "cat cli/src/lib/state.ts", exit_code: exit, aggregated_output: output
    }
  }));
  const source = "return document ? dirtyPaths.some((filePath) => documentMatchesPath(document, filePath)) : false;";
  const note = "与任何文档 code.paths 无关的 untracked 文件不阻塞全量 fingerprint";
  counter.add(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: source } }));
  emit(source, 1);
  emit(undefined);
  assert.equal(counter.finish(0, false).sourceSeen, null);
  emit("cli/src/lib/state.ts");
  assert.equal(counter.finish(0, false).sourceSeen, false);
  emit(source);
  assert.equal(counter.finish(0, false).sourceSeen, true);
  assert.equal(counter.finish(0, false).testSeen, false);
  emit(note);
  const result = counter.finish(0, false);
  assert.equal(result.testSeen, true);
  assert.equal(result.sourceSeen, true);
  assert.deepEqual(Object.keys(result).sort(), ["cached", "commands", "input", "output", "retrievalCommands", "sourceSeen", "status", "testSeen"]);
});

test("review summary separates over-strict fixes, original failures and unscored checks", () => {
  const rows = [
    ["pass", true, true], ["fail", true, false], ["fail", false, true], ["fail", false, null], ["agent_error"]
  ].map(([status, originalPassed, unmappedPassed], repeat) =>
    ({ task: "preflight", arm: "stale", status, repeat, originalPassed, unmappedPassed }));
  const [report] = summary(rows, ["stale"]);
  assert.equal(report.passed, 1);
  assert.equal(report.originalPassed, 2);
  assert.equal(report.originalOnly, 1);
  assert.equal(report.unmappedScored, 3);
  assert.equal(report.unmappedPassed, 2);
  assert.equal(report.errors, 1);
});
