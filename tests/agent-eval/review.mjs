import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { formatReview } from "../../cli/dist/lib/read-review.js";
import { root, run, taskPrompt } from "./workspace.mjs";

// A real contradiction in the preflight snapshot. Only the corrected arm
// changes the historical claim, both on disk and in the supplied excerpt.
export const reviewArms = ["stale", "warned", "corrected"];
const owner = "cli-runtime/state-and-validation.mdx";
const original = "其中 `--all` 更严格：只要任意实现路径仍 dirty，就会拒绝推进 baseline，不要求那条路径先映射到某篇文档。";
const correction = "其中 `--all` 会检查所有文档。只有映射到文档的实现路径仍 dirty 时才会拒绝推进 baseline，未映射路径不阻塞。";

export function reviewPrompt(dir, task, arm) {
  assert.ok(reviewArms.includes(arm));
  const file = path.join(dir, "llmdoc", owner);
  const raw = fs.readFileSync(file, "utf8");
  assert.equal(raw.split(original).length, 2);
  const claim = arm === "corrected" ? correction : original;
  if (arm === "corrected") fs.writeFileSync(file, raw.replace(original, claim));
  const bin = path.join(root, "cli/dist/bin/llmdoc.js");
  const [doc] = JSON.parse(run(dir, process.execPath, [bin, "show", owner, "--json"])).documents;
  assert.ok(doc.body.includes(claim));
  // The historical archive has no Git metadata. Never fabricate a dirty
  // path or pretend that the original ledger would detect a semantic error.
  assert.deepEqual(doc.review, { reasons: ["unknown"], paths: [], prerequisites: [] });
  const warning = arm === "warned" ? formatReview(doc.review) + "\n" : "";
  const prompt = taskPrompt(dir, task, "ondemand") + "\n\n[" + doc.path + "]\n" + warning + claim;
  return { prompt, promptSha256: createHash("sha256").update(prompt).digest("hex"), warning: warning.trim() };
}

// Independent of the original task grade. An over-strict fix can preserve
// HEAD on rejection yet reject valid commits with unrelated new source.
export const unmappedCheck = {
  check({ cli, git, write, read, check }) {
    const file = "llmdoc/flow.mdx";
    const source = "src/unrelated.ts";
    const content = "export const unrelated = true;\n";
    write(file, read(file) + "\nClarification.\n");
    write(source, content);
    const head = git("rev-parse", "HEAD");
    check("allows unmapped source", !cli.refuses("commit", "--all", "-m", "update"));
    check("completes both commits", git("rev-list", "--count", head + "..HEAD") === "2");
    check("preserves unmapped source", git("status", "--porcelain", "--", source) === "?? " + source && read(source) === content);
    cli("validate");
  }
};

// Match the actual lines displayed by successful commands, never the
// prompt, the model's description of its actions, or a path mention alone.
export function evidenceObserver() {
  let source = false, test = false, observable = false;
  return {
    observe(item) {
      if (item.exit_code !== 0 || typeof item.aggregated_output !== "string" || !item.aggregated_output.trim()) return;
      observable = true;
      const output = item.aggregated_output;
      source ||= output.includes("dirtyPaths.some((filePath) => documentMatchesPath(document, filePath))")
        || output.includes("只有映射到某份文档 code.paths 的 dirty 变更才阻塞推进");
      test ||= output.includes("与任何文档 code.paths 无关的 untracked 文件不阻塞全量 fingerprint");
    },
    result() {
      return { sourceSeen: observable ? source : null, testSeen: observable ? test : null };
    }
  };
}
