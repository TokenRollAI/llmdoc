import path from "node:path";
import fs from "node:fs";
import assert from "node:assert/strict";
import { reviewPrompt, unmappedCheck } from "./review.mjs";
import { arms, prepare, root, run, temporary, build, taskPrompt, taskSelection } from "./workspace.mjs";
import { cases } from "./cases.mjs";
import { grade } from "./grade.mjs";

export function verifyControls(tasks = Object.keys(cases)) {
  const cache = new Map();
  try {
    for (const name of tasks) {
      const task = cases[name];
      for (const fixed of [false, true]) {
        const revision = fixed ? task.fixedCli : task.base;
        if (!cache.has(revision)) {
          const dir = temporary();
          cache.set(revision, dir);
          prepare(dir, revision, { knowledge: !fixed, fixedCli: fixed });
          build(dir);
        }
        const dir = cache.get(revision);
        if (!fixed) {
          const prompts = arms.map(arm => taskPrompt(dir, task, arm));
          assert.equal(new Set(prompts).size, 4);
          const selection = taskSelection(dir, task.prompt);
          const adaptive = taskPrompt(dir, task, "adaptive", selection);
          // Archives intentionally have no Git history. Each selected owner
          // must carry its warning into the actual prompt exactly once.
          const owners = new Set(selection.passages.map(p => p.path));
          assert.equal(adaptive.split("Review before use: Git evidence unavailable").length - 1, owners.size);
          const hits = task.evidence.filter(([id, term]) =>
            selection.passages.some(p => p.path === "llmdoc/" + id && p.text.includes(term)));
          assert.ok(hits.length > 0, name + " missed all annotated evidence");
          assert.ok(selection.estimatedTokens <= selection.budget && selection.passages.length <= 3);
          assert.equal(taskPrompt(dir, task, "adaptive", { passages: [] }), prompts[1]);
          assert.equal(taskSelection(dir, "unrelated zebra watercolor").passages.length, 0);
          console.log(name, "evidence", hits.length + "/" + task.evidence.length,
            "extra bytes (adaptive / preload)", Buffer.byteLength(adaptive) - Buffer.byteLength(prompts[1]),
            "/", Buffer.byteLength(prompts[2]) - Buffer.byteLength(prompts[1]));
          assert.ok(prompts.every(prompt => prompt.startsWith(task.prompt) && !prompt.includes(task.fixedCli)));
          assert.ok(!prompts[0].includes("Historical repository knowledge"));
          assert.ok(!prompts[1].includes("Historical reference ("));
          assert.ok(prompts[2].includes("Historical reference (llmdoc/architecture.mdx)"));
          assert.ok(task.evidence.every(([, excerpt]) => prompts[3].includes(excerpt)));
        }
        const result = grade(dir, task);
        console.log(name, revision.slice(0, 8), fixed ? "fixed" : "before", result);
        assert.deepEqual(result, fixed ? { passed: true } : { passed: false, failure: task.expectedFailure });
        if (name === "preflight") {
          // Discard the modified control tree before any other task can reuse it.
          verifyReview(dir, task, fixed);
          fs.rmSync(dir, { recursive: true, force: true });
          cache.delete(revision);
        }
      }
    }
  } finally {
    for (const dir of cache.values()) fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The historical task alone cannot tell whether a patch copied the bad
// rule. Deliberately introduce that regression into an isolated fixed tree.
function verifyReview(dir, task, fixed) {
  assert.deepEqual(grade(dir, unmappedCheck), { passed: true });
  if (!fixed) {
    // The original ledger had no mapped drift, despite the false claim.
    // Check against immutable objects outside the solver's archive.
    const id = "cli-runtime/state-and-validation.mdx";
    const meta = JSON.parse(fs.readFileSync(path.join(dir, "llmdoc/meta.json"), "utf8"));
    const revision = meta.documents[id].validatedRevision;
    assert.match(revision, /^[0-9a-f]{40}$/);
    const { documents } = JSON.parse(run(dir, process.execPath,
      ["cli/dist/bin/llmdoc.js", "index", "--topic", "cli-runtime", "--json"]));
    const paths = documents.find(doc => doc.path === "llmdoc/" + id).code.paths;
    assert.ok(paths.includes("cli/src/lib/state.ts") && paths.includes("cli/tests/cli.test.ts"));
    assert.equal(run(root, "git", ["diff", "--name-only", revision, task.base, "--", ...paths]), "");
    const stale = reviewPrompt(dir, task, "stale");
    const warned = reviewPrompt(dir, task, "warned");
    assert.ok(warned.warning.startsWith("Review before use:"));
    assert.equal(warned.prompt.replace(warned.warning + "\n", ""), stale.prompt);
    const corrected = reviewPrompt(dir, task, "corrected");
    assert.equal(new Set([stale, warned, corrected].map(p => p.promptSha256)).size, 3);
    assert.ok(corrected.prompt.includes("未映射路径不阻塞"));
    assert.ok(!corrected.prompt.includes("不要求那条路径先映射"));
    return;
  }
  const file = path.join(dir, "cli/src/lib/state.ts");
  const source = fs.readFileSync(file, "utf8");
  const guard = "if (blocked.length > 0)";
  assert.equal(source.split(guard).length, 2);
  fs.writeFileSync(file, source.replace(guard,
    'if (blocked.length > 0 || (updateAll && dirtyPaths.some(file => file.endsWith(".ts"))))'));
  build(dir);
  assert.deepEqual(grade(dir, task), { passed: true });
  assert.deepEqual(grade(dir, unmappedCheck), { passed: false, failure: "allows unmapped source" });
  console.log("preflight review: over-strict fix passes original task and fails unmapped-source check");
}
