import fs from "node:fs";
import assert from "node:assert/strict";
import { arms, prepare, temporary, build, taskPrompt, taskSelection } from "./workspace.mjs";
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
      }
    }
  } finally {
    for (const dir of cache.values()) fs.rmSync(dir, { recursive: true, force: true });
  }
}
