import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runCli } from "../src/cli.js";
import { estimatePreloadTokens } from "../src/lib/markdown.js";
import { createFixture, removeGitDirectory, writeRepoFile } from "./helpers.js";

const retry = "api-client/retry-policy.mdx";
const errors = "api-client/error-model.mdx";
const source = "src/api/retry.ts";
const errorSource = "src/api/errors.ts";

describe("read-time review evidence", () => {
  let root: string;
  beforeEach(() => { root = createFixture(); });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const append = (file: string) => fs.appendFileSync(path.join(root, file), "\n// change\n");
  async function json(...args: string[]) {
    const result = await runCli(["--json", ...args], root);
    expect(result.exitCode, result.stdout).toBe(0);
    return JSON.parse(result.stdout);
  }
  const show = async (id = retry) => (await json("show", id)).documents[0];
  const metaFile = "llmdoc/meta.json";
  function anchor(id: string, revision: string | null) {
    const meta = JSON.parse(fs.readFileSync(path.join(root, metaFile), "utf8"));
    meta.documents[id].validatedRevision = revision;
    writeRepoFile(root, metaFile, JSON.stringify(meta));
  }

  it("distinguishes dirty and committed evidence and honors per-document re-verification", async () => {
    const original = await show();
    expect(original.review).toBeUndefined();
    git("add", metaFile);
    git("commit", "-qm", "only ledger");
    expect(await show()).toEqual(original);
    append(source);
    for (const staged of [false, true]) {
      if (staged) git("add", source);
      expect((await show()).review).toEqual({ reasons: ["dirty"], paths: [source], prerequisites: [] });
      expect((await show(errors)).review).toBeUndefined();
    }
    git("commit", "-qm", "implementation");
    const changed = await show();
    expect(changed.body).toBe(original.body);
    expect(changed.review.reasons).toEqual(["committed"]);
    append(source);
    expect((await show()).review.reasons).toEqual(["dirty", "committed"]);
    git("restore", "--worktree", source);
    expect((await runCli(["commit", "--verified", retry], root)).exitCode).toBe(0);
    expect((await show()).review).toBeUndefined();
    expect((await show("architecture.mdx")).review.reasons).toEqual(["committed"]);
  });

  it("checks one local requires hop even when only the dependent is requested", async () => {
    append(errorSource);
    expect((await show()).review).toEqual({
      reasons: ["prerequisite"], paths: [], prerequisites: ["llmdoc/" + errors]
    });
    expect((await show("api-client/overview.mdx")).review).toBeUndefined();
    const first = await json("show", retry, errors, "--limit", "1");
    expect(first.documents).toHaveLength(1);
    expect(first.pagination.returnedEstimatedTokens).toBe(Math.ceil(JSON.stringify(first.documents[0]).length / 4));
    const next = await json("show", retry, errors, "--cursor", first.pagination.nextCursor);
    expect(next.documents[0].review.paths).toEqual([errorSource]);
    fs.unlinkSync(path.join(root, "llmdoc", errors));
    expect((await show()).review.prerequisites).toEqual(["llmdoc/" + errors]);
  });

  it("uses mapped files and ignores control paths, including changes to ignore rules", async () => {
    const file = "llmdoc/" + retry;
    const raw = fs.readFileSync(path.join(root, file), "utf8");
    writeRepoFile(root, file, raw.replace(source, "'**/*'"));
    writeRepoFile(root, "llmdoc.probes.json", "{}");
    writeRepoFile(root, ".llmdocignore", ".llmdocignore\nsrc/generated/\n");
    writeRepoFile(root, "src/generated/hello world.ts", "passive");
    expect((await show()).review).toBeUndefined();
    writeRepoFile(root, ".llmdocignore", ".llmdocignore\n");
    expect((await show()).review.paths).toEqual(["src/generated/hello world.ts"]);
    for (let i = 0; i < 5; i++) writeRepoFile(root, "src/extra" + i + ".ts", "");
    expect((await show()).review.paths).toHaveLength(3);
    expect((await runCli(["show", retry], root)).stdout).toContain("sample, see delta");
  });

  it("preserves readable content when evidence is missing or cannot be resolved", async () => {
    const original = await show(errors);
    anchor(errors, null);
    expect((await show(errors)).review.reasons).toEqual(["unverified"]);
    for (const revision of ["deadbeef", "HEAD", "--help"]) {
      anchor(errors, revision);
      expect((await show(errors)).review.reasons).toEqual(["unknown"]);
    }
    removeGitDirectory(root);
    expect((await show()).review.reasons).toContain("unknown");
    expect((await show(errors)).body).toBe(original.body);
  });

  it("keeps content and avoids a clean hook report if Git cannot read the index", async () => {
    const original = await show(errors);
    writeRepoFile(root, "llmdoc.config.json", JSON.stringify({ schema: "llmdoc.config/v1", startup: { preload: [errors] } }));
    vi.stubEnv("GIT_INDEX_FILE", path.join(root, "llmdoc", errors));
    const doc = await show(errors);
    expect(doc.review.reasons).toEqual(["unknown"]);
    expect(doc.body).toBe(original.body);
    const hook = await runCli(["hook", "session-start"], root, "{}");
    expect(hook.stdout).toContain("Review before use: Git evidence unavailable");
    expect(hook.stdout).not.toContain("no actionable impacts");
    const ledger = fs.readFileSync(path.join(root, metaFile), "utf8");
    expect((await runCli(["fingerprint", "--all"], root)).exitCode).not.toBe(0);
    expect(fs.readFileSync(path.join(root, metaFile), "utf8")).toBe(ledger);
  });

  it("uses the document revision even when the repository baseline is unavailable", async () => {
    const meta = JSON.parse(fs.readFileSync(path.join(root, metaFile), "utf8"));
    meta.baseline.revision = "deadbeef";
    writeRepoFile(root, metaFile, JSON.stringify(meta));
    writeRepoFile(root, "llmdoc.config.json", JSON.stringify({ schema: "llmdoc.config/v1", startup: { preload: [errors] } }));
    expect((await show(errors)).review).toBeUndefined();
    const hook = await runCli(["hook", "session-start"], root, "{}");
    expect(hook.stdout).not.toContain("Review before use");
    expect(hook.stdout).toContain("Git evidence unavailable");
    append(errorSource);
    const impacted = await runCli(["hook", "session-start"], root, "{}");
    expect(impacted.stdout).toContain("Git evidence unavailable");
    expect(impacted.stdout).toContain("Review before use: uncommitted code");
  });

  it("never assesses a mounted document against the consumer repository", async () => {
    writeRepoFile(root, "vendor/guide.mdx", "---\ndescription: Guide\nkind: guide\n---\n# External rule");
    writeRepoFile(root, "llmdoc.config.json", JSON.stringify({ schema: "llmdoc.config/v2", sources: { team: { path: "vendor" } } }));
    append(source);
    const { documents } = await json("show", "@team/guide.mdx", retry);
    expect(documents[0].review).toBeUndefined();
    expect(documents[1].review.paths).toEqual([source]);
  });

  it("keeps task review within the budget and warns only once for the same owner", async () => {
    fs.appendFileSync(path.join(root, "llmdoc", retry), "\n\nReject duplicate refunds.\n\nFreeze pending payments.\n");
    const args = ["context", "--task", "duplicate refunds pending payments"];
    const clean = await json(...args);
    const one = await json(...args, "--limit", "1");
    append(source);
    const result = await json(...args);
    expect(result.passages).toHaveLength(2);
    expect(result.passages[0].review.paths).toEqual([source]);
    expect(result.passages[1].review).toBeUndefined();
    const text = (await runCli(args, root)).stdout;
    expect(text.match(/Review before use/g)).toHaveLength(1);
    expect(estimatePreloadTokens(text)).toBeLessThanOrEqual(result.estimatedTokens);
    expect(result.estimatedTokens).toBeGreaterThan(clean.estimatedTokens);
    const limited = await json(...args, "--budget", String(clean.estimatedTokens));
    expect(limited.passages.length).toBeLessThan(2);
    if (limited.passages.length) expect(limited.passages[0].review).toBeDefined();
    const tight = [...args, "--limit", "1", "--budget", String(one.estimatedTokens)];
    expect(await json(...tight)).toMatchObject({ passages: [], estimatedTokens: 0, reviewBudgetExceeded: true });
    expect((await runCli(tight, root)).stdout).toContain("Increase --budget");
  });

  it("limits detailed preload warnings without hiding further review needs", async () => {
    const preload = [retry, errors, "api-client/overview.mdx", "architecture.mdx"];
    for (const id of preload) anchor(id, "HEAD");
    writeRepoFile(root, "llmdoc.config.json", JSON.stringify({ schema: "llmdoc.config/v1", startup: { preload } }));
    const hook = await runCli(["hook", "session-start"], root, JSON.stringify({ source: "compact" }));
    expect(hook.stdout.match(/Review before use: Git evidence unavailable/g)).toHaveLength(3);
    expect(hook.stdout).toContain("1 more local preload");
  });

  it("surfaces preload review on cold and compact re-entry without repeating bodies", async () => {
    writeRepoFile(root, "llmdoc.config.json", JSON.stringify({ schema: "llmdoc.config/v1", startup: { preload: [retry] } }));
    const hook = (source: string) => runCli(["hook", "session-start"], root, JSON.stringify({ source }));
    expect((await hook("startup")).stdout).not.toContain("Review before use");
    append(errorSource);
    for (const mode of ["startup", "compact"]) {
      const result = await hook(mode);
      expect(result.stdout).toContain("Review before use: check prerequisite");
      expect(result.stdout).toContain("llmdoc/" + errors);
      expect(result.stdout.includes("# 请求重试策略")).toBe(mode === "startup");
    }
  });
});
