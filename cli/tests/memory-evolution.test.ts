import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";

import { runCli } from "../src/cli.js";
import { TELEMETRY_MAX_BYTES } from "../src/lib/constants.js";
import { gitCommitExists, readCommitTimestampMs } from "../src/lib/git.js";
import { readTelemetryEvents, recordTelemetryEvent, summarizeTelemetry, telemetryFilePath } from "../src/lib/telemetry.js";
import { commitAll, createFixture, readMeta, stageFile, writeRepoFile } from "./helpers.js";

const tempDirs: string[] = [];

function trackFixture(dir: string): string {
  tempDirs.push(dir);
  return dir;
}

function makeTempDir(prefix: string): string {
  return trackFixture(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function runGitChecked(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: env ?? process.env });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

function enableTelemetryGitignore(rootDir: string): void {
  writeRepoFile(rootDir, ".gitignore", ".llmdoc-tmp/\n");
  commitAll(rootDir, "ignore .llmdoc-tmp");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("retrieval telemetry, preload budget, dream, eval, and convergence refresh", () => {
  it("counts displayed summaries separately from bodies and ignores legacy candidate IDs", async () => {
    const root = trackFixture(createFixture());
    enableTelemetryGitignore(root);
    const args = ["context", "--files", "src/api/retry.ts", "--limit", "1", "--json"];
    const first = JSON.parse((await runCli(args, root)).stdout);
    const second = JSON.parse((await runCli([...args, "--cursor", first.pagination.nextCursor], root)).stdout);
    const query = "重试";
    const search = JSON.parse((await runCli(["search", query, "--limit", "1", "--json"], root)).stdout);
    const events = readTelemetryEvents(root);
    const visible = (item: { path: string }) => item.path.slice("llmdoc/".length);
    expect(events.map((event) => event.docs)).toEqual([
      first.impacted.map(visible), second.impacted.map(visible), search.results.map(visible)
    ]);
    expect(search.pagination.totalItems).toBeGreaterThan(1);
    expect(events[2]).toMatchObject({ hitCount: search.pagination.totalItems });
    expect(fs.readFileSync(telemetryFilePath(root), "utf8")).not.toContain(query);
    const ts = new Date().toISOString();
    const docs = ["legacy.mdx"];
    for (const event of [
      { ts, type: "context", docs, unmapped: ["src/legacy.ts"] },
      { ts, type: "search", docs, query: "legacy", hitCount: 1, mode: "lexical" }
    ]) fs.appendFileSync(telemetryFilePath(root), JSON.stringify(event) + "\n");
    const stats = summarizeTelemetry(root);
    expect(stats.byDocument.has("legacy.mdx")).toBe(false);
    expect(stats.unmappedProbes[0]?.filePath).toBe("src/legacy.ts");
    expect([...stats.byDocument.values()].every((entry) => entry.activeReads === 0)).toBe(true);
    const id = visible(first.impacted[0]);
    await runCli(["show", id], root);
    expect(summarizeTelemetry(root).byDocument.get(id)).toMatchObject({ contextHitCount: 1, activeReads: 1 });
  });

  it("uses one mixed-script preload estimate for warnings and dream without changing growth", async () => {
    const root = trackFixture(createFixture());
    enableTelemetryGitignore(root);
    fs.appendFileSync(path.join(root, "llmdoc/architecture.mdx"), "知识库".repeat(300));
    const config = (preload: string[]) => writeRepoFile(root, "llmdoc.config.json",
      JSON.stringify({ schema: "llmdoc.config/v1", startup: { preload, preloadBudgetTokens: 500 } }));
    config([]);
    for (let i = 0; i < 3; i++) recordTelemetryEvent(root, { type: "show", docs: ["architecture.mdx"] });
    const report = async () => JSON.parse((await runCli(["dream", "--report", "--json"], root)).stdout);
    const before = await report();
    expect(before.preload.promoteCandidates).toEqual([]);
    config(["architecture.mdx"]);
    const after = await report();
    expect(after.growth).toEqual(before.growth);
    expect(after.preload.totalEstimatedTokens).toBeGreaterThan(700);
    expect(after.preload.demoteCandidates[0].estimatedTokens).toBe(after.preload.totalEstimatedTokens);
    expect((await runCli(["validate"], root)).stdout).toContain("config.startup.preload.budget-exceeded");
    expect((await runCli(["hook", "session-start"], root)).stdout).toContain("~" + after.preload.totalEstimatedTokens + " tokens");
  });

  it("gates telemetry on Git ignore/untracked state and isolates external @source/ activity", async () => {
    // 1. Consumer repo WITHOUT .gitignore: telemetry must NOT pollute working tree.
    const unignoredRepo = trackFixture(createFixture());
    commitAll(unignoredRepo, "clean meta");
    const showUnignored = await runCli(["show", "api-client/retry-policy.mdx"], unignoredRepo);
    expect(showUnignored.exitCode).toBe(0);
    expect(fs.existsSync(telemetryFilePath(unignoredRepo))).toBe(false);
    expect(runGitChecked(unignoredRepo, ["status", "--short", "--untracked-files=all"]).trim()).toBe("");

    // 2. Consumer repo WITH .llmdoc-tmp/ in .gitignore: telemetry records cleanly and stays ignored.
    const rootDir = trackFixture(createFixture());
    enableTelemetryGitignore(rootDir);

    // Mount a real in-repo external path source containing an .mdx document.
    writeRepoFile(
      rootDir,
      "vendor/ext-docs/guide.mdx",
      `---
description: External private guidance about secretalpha token.
kind: reference
code:
  paths:
    - vendor/ext-docs/**
---

# External Guide

Contains unique external keyword secretalpha.
`
    );
    writeRepoFile(
      rootDir,
      "llmdoc.config.json",
      `${JSON.stringify(
        {
          schema: "llmdoc.config/v2",
          sources: {
            ext: { path: "vendor/ext-docs" }
          },
          startup: {
            preload: ["architecture.mdx", "@ext/guide.mdx"]
          }
        },
        null,
        2
      )}\n`
    );
    commitAll(rootDir, "add external source and startup config");

    const coldHook = await runCli(["hook", "session-start"], rootDir, JSON.stringify({ source: "startup" }));
    expect(coldHook.exitCode).toBe(0);
    const compactHook = await runCli(["hook", "session-start"], rootDir, JSON.stringify({ source: "compact" }));
    expect(compactHook.exitCode).toBe(0);

    expect((await runCli(["show", "api-client/retry-policy.mdx"], rootDir)).exitCode).toBe(0);
    expect((await runCli(["show", "@ext/guide.mdx"], rootDir)).exitCode).toBe(0);
    // Pure external search must NOT be recorded.
    expect((await runCli(["search", "secretalpha", "--topic", "@ext"], rootDir)).exitCode).toBe(0);
    // Direct query naming an external doc ID must be sanitized / skipped.
    expect((await runCli(["search", "@ext/guide.mdx"], rootDir)).exitCode).toBe(0);
    // Mixed search hitting ONLY external doc must still record local 0-hit signal without leaking @ext/.
    expect((await runCli(["search", "secretalpha"], rootDir)).exitCode).toBe(0);
    expect((await runCli(["context", "--files", "src/api/retry.ts", "src/unmapped/foo.ts"], rootDir)).exitCode).toBe(0);

    // Explicit external attempt with .mdx suffix must be stripped.
    recordTelemetryEvent(rootDir, { type: "show", docs: ["@ext/guide.mdx", "api-client/error-model.mdx"] });

    const logFile = telemetryFilePath(rootDir);
    expect(fs.existsSync(logFile)).toBe(true);
    expect(runGitChecked(rootDir, ["ls-files", "--others", "--exclude-standard", "--", ".llmdoc-tmp/telemetry/access.jsonl"]).trim()).toBe("");

    const rawText = fs.readFileSync(logFile, "utf8");
    expect(rawText).not.toContain("@ext");
    const events = rawText
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as { type: string; docs?: string[]; query?: string; hitCount?: number; unmapped?: string[] });

    expect(events.filter((entry) => entry.type === "preload")).toHaveLength(1);
    expect(events.some((entry) => entry.type === "preload" && entry.docs?.includes("architecture.mdx"))).toBe(true);
    expect(events.some((entry) => entry.type === "show" && entry.docs?.includes("api-client/retry-policy.mdx"))).toBe(true);
    expect(events.some((entry) => entry.type === "show" && entry.docs?.includes("api-client/error-model.mdx"))).toBe(true);
    expect(events.some((entry) => entry.type === "search" && entry.query === "secretalpha" && entry.hitCount === 0)).toBe(true);
    expect(events.some((entry) => entry.type === "context" && entry.unmapped?.includes("src/unmapped/foo.ts"))).toBe(true);

    // 3. Tracked telemetry file (force-added to Git): must never be appended to.
    const trackedRepo = trackFixture(createFixture());
    enableTelemetryGitignore(trackedRepo);
    const trackedLog = telemetryFilePath(trackedRepo);
    fs.mkdirSync(path.dirname(trackedLog), { recursive: true });
    fs.writeFileSync(trackedLog, '{"ts":"2026-01-01T00:00:00Z","type":"show","docs":["architecture.mdx"]}\n', "utf8");
    runGitChecked(trackedRepo, ["add", "-f", "--", ".llmdoc-tmp/telemetry/access.jsonl"]);
    runGitChecked(trackedRepo, ["commit", "-m", "force track telemetry"]);
    const trackedBefore = fs.readFileSync(trackedLog, "utf8");
    expect((await runCli(["show", "api-client/retry-policy.mdx"], trackedRepo)).exitCode).toBe(0);
    expect(fs.readFileSync(trackedLog, "utf8")).toBe(trackedBefore);
  });

  it("refuses symlink escapes and special files in telemetry and handles corrupt tail, future timestamps, and bounded rotation", async () => {
    const rootDir = trackFixture(createFixture());
    enableTelemetryGitignore(rootDir);

    // Symlinked telemetry directory pointing outside repo must be ignored fail-open with zero external writes.
    const outsideDir = makeTempDir("llmdoc-outside-tel-");
    fs.mkdirSync(path.join(rootDir, ".llmdoc-tmp"), { recursive: true });
    fs.symlinkSync(outsideDir, path.join(rootDir, ".llmdoc-tmp", "telemetry"));
    expect((await runCli(["show", "api-client/retry-policy.mdx"], rootDir)).exitCode).toBe(0);
    expect(fs.readdirSync(outsideDir)).toEqual([]);

    // Symlinked leaf access.jsonl pointing to an outside sentinel must not be touched.
    fs.unlinkSync(path.join(rootDir, ".llmdoc-tmp", "telemetry"));
    fs.mkdirSync(path.join(rootDir, ".llmdoc-tmp", "telemetry"), { recursive: true });
    const sentinel = path.join(outsideDir, "sentinel.txt");
    fs.writeFileSync(sentinel, "UNTOUCHED\n", "utf8");
    fs.symlinkSync(sentinel, telemetryFilePath(rootDir));
    expect((await runCli(["show", "api-client/retry-policy.mdx"], rootDir)).exitCode).toBe(0);
    expect(fs.readFileSync(sentinel, "utf8")).toBe("UNTOUCHED\n");
    fs.unlinkSync(telemetryFilePath(rootDir));

    // Symlinked pending reflections directory must also be ignored safely by dream.
    fs.mkdirSync(path.join(rootDir, ".llmdoc-tmp", "reflections"), { recursive: true });
    fs.writeFileSync(path.join(outsideDir, "leak.md"), "# Outside Leak\n", "utf8");
    fs.symlinkSync(outsideDir, path.join(rootDir, ".llmdoc-tmp", "reflections", "pending"));
    const dreamWithSymlinkRefl = await runCli(["dream", "--json"], rootDir);
    expect(dreamWithSymlinkRefl.exitCode).toBe(0);
    expect((JSON.parse(dreamWithSymlinkRefl.stdout) as { reflectionClusters: unknown[] }).reflectionClusters).toEqual([]);
    fs.unlinkSync(path.join(rootDir, ".llmdoc-tmp", "reflections", "pending"));

    // Corrupt partial tail line + future timestamp must not break subsequent writes or reads.
    const logFile = telemetryFilePath(rootDir);
    const futureTs = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    fs.writeFileSync(
      logFile,
      `${JSON.stringify({ ts: futureTs, type: "show", docs: ["architecture.mdx"] })}\n{"cut":`,
      "utf8"
    );
    recordTelemetryEvent(rootDir, { type: "show", docs: ["api-client/retry-policy.mdx"] });
    const parsedEvents = readTelemetryEvents(rootDir);
    expect(parsedEvents).toHaveLength(1);
    expect(parsedEvents[0]?.type).toBe("show");
    if (parsedEvents[0]?.type === "show") {
      expect(parsedEvents[0].docs).toEqual(["api-client/retry-policy.mdx"]);
    }

    // Oversized file rotation must enforce BOTH record cap AND 512 KiB byte cap even with long records.
    const longQuery = "a".repeat(115);
    const longDocs = Array.from({ length: 10 }, (_, idx) => `topic-${idx}/very-long-document-name-${idx}-details.mdx`);
    const bigLine = JSON.stringify({
      ts: new Date().toISOString(),
      type: "search",
      query: longQuery,
      mode: "lexical",
      hitCount: 1,
      docs: longDocs
    });
    const seedCount = Math.ceil((TELEMETRY_MAX_BYTES + 64 * 1024) / (Buffer.byteLength(bigLine, "utf8") + 1));
    fs.writeFileSync(logFile, `${Array.from({ length: seedCount }, () => bigLine).join("\n")}\n`, "utf8");
    expect(fs.statSync(logFile).size).toBeGreaterThan(TELEMETRY_MAX_BYTES);

    recordTelemetryEvent(rootDir, { type: "show", docs: ["api-client/error-model.mdx"] });
    const postSize = fs.statSync(logFile).size;
    expect(postSize).toBeLessThanOrEqual(TELEMETRY_MAX_BYTES);
    const afterRotate = readTelemetryEvents(rootDir);
    expect(afterRotate.some((entry) => entry.type === "show" && entry.docs.includes("api-client/error-model.mdx"))).toBe(true);
    // Every retained line must be valid JSON.
    const rawLines = fs.readFileSync(logFile, "utf8").trim().split(/\r?\n/);
    expect(() => rawLines.forEach((line) => JSON.parse(line))).not.toThrow();

    // Concurrent multi-process appends near rotation boundary must produce zero unparseable lines.
    const cliDistEntry = path.resolve(process.cwd(), "dist/bin/llmdoc.js");
    if (fs.existsSync(cliDistEntry)) {
      const children = Array.from({ length: 4 }, (_, idx) =>
        new Promise<number>((resolve) => {
          const child = spawn(process.execPath, [cliDistEntry, "search", `concurrent-probe-${idx}`], {
            cwd: rootDir,
            stdio: "ignore"
          });
          child.on("close", (code) => resolve(code ?? 1));
        })
      );
      const codes = await Promise.all(children);
      expect(codes.every((code) => code === 0)).toBe(true);
      const concurrentLines = fs.readFileSync(logFile, "utf8").trim().split(/\r?\n/);
      expect(() => concurrentLines.forEach((line) => JSON.parse(line))).not.toThrow();
    }
  });

  it("blocks Git option injection via validatedRevision while resolving valid short and full SHAs", () => {
    const rootDir = trackFixture(createFixture());
    const fullSha = runGitChecked(rootDir, ["rev-parse", "HEAD"]).trim();
    const shortSha = fullSha.slice(0, 7);
    const probeFile = path.join(rootDir, "should-not-be-created.txt");

    expect(gitCommitExists(rootDir, `--output=${probeFile}`)).toBe(false);
    expect(readCommitTimestampMs(rootDir, `--output=${probeFile}`)).toBeNull();
    expect(readCommitTimestampMs(rootDir, "--help")).toBeNull();
    expect(fs.existsSync(probeFile)).toBe(false);

    expect(gitCommitExists(rootDir, fullSha)).toBe(true);
    expect(gitCommitExists(rootDir, shortSha)).toBe(true);
    const fullTs = readCommitTimestampMs(rootDir, fullSha);
    const shortTs = readCommitTimestampMs(rootDir, shortSha);
    expect(fullTs).not.toBeNull();
    expect(shortTs).toBe(fullTs);
  });

  it("emits soft preload budget warnings with accurate local/shared config attribution without truncating or blocking commit", async () => {
    const rootDir = trackFixture(createFixture());
    const longBody = Array.from({ length: 40 }, (_, index) => `Decision rule ${index}: keep retry boundaries deterministic across retries.`).join("\n");
    writeRepoFile(
      rootDir,
      "llmdoc/architecture.mdx",
      `---
description: 整体架构与关键引导。
kind: architecture
code:
  paths:
    - src/api/retry.ts
---

# 整体架构

FIRST_MARKER_LINE
${longBody}
LAST_MARKER_LINE
`
    );
    writeRepoFile(
      rootDir,
      "vendor/ext/huge.mdx",
      `---
description: External doc excluded from local preload token budget.
kind: reference
---

# External Huge

${Array.from({ length: 80 }, (_, idx) => `External body line ${idx} should not count toward local budget.`).join("\n")}
`
    );

    // Local-only config (no llmdoc.config.json): warning must attribute llmdoc.config.local.json.
    writeRepoFile(
      rootDir,
      "llmdoc.config.local.json",
      `${JSON.stringify(
        {
          schema: "llmdoc.config/v2",
          sources: { ext: { path: "vendor/ext" } },
          startup: {
            preloadBudgetTokens: 50,
            preload: ["architecture.mdx", "@ext/huge.mdx"]
          }
        },
        null,
        2
      )}\n`
    );

    const validateLocal = await runCli(["validate", "--json"], rootDir);
    expect(validateLocal.exitCode).toBe(0);
    const parsedValidate = JSON.parse(validateLocal.stdout) as {
      ok: boolean;
      warnings: Array<{ code: string; path?: string }>;
    };
    expect(parsedValidate.ok).toBe(true);
    const budgetWarn = parsedValidate.warnings.find((issue) => issue.code === "config.startup.preload.budget-exceeded");
    expect(budgetWarn?.path).toBe("llmdoc.config.local.json");

    // Cold session-start warns AND emits complete un-truncated body (both start and end markers).
    const coldHook = await runCli(["hook", "session-start"], rootDir, JSON.stringify({ source: "startup" }));
    expect(coldHook.exitCode).toBe(0);
    expect(coldHook.stdout).toContain("llmdoc startup.preload warning:");
    expect(coldHook.stdout).toContain("FIRST_MARKER_LINE");
    expect(coldHook.stdout).toContain("LAST_MARKER_LINE");
    expect(coldHook.stdout).toContain("=== llmdoc startup preload complete ===");

    // Compact session-start does not re-inject bodies or budget warning.
    const compactHook = await runCli(["hook", "session-start"], rootDir, JSON.stringify({ source: "compact" }));
    expect(compactHook.exitCode).toBe(0);
    expect(compactHook.stdout).not.toContain("FIRST_MARKER_LINE");
    expect(compactHook.stdout).not.toContain("llmdoc startup.preload warning:");

    // Soft warning must never block commit.
    const commitRes = await runCli(["commit", "-m", "docs: keep over-budget preload", "--json"], rootDir);
    expect(commitRes.exitCode).toBe(0);
    expect((JSON.parse(commitRes.stdout) as { status: string }).status).toBe("success");

    // Raising budget above local tokens (even with large external doc) clears the local budget warning.
    writeRepoFile(
      rootDir,
      "llmdoc.config.local.json",
      `${JSON.stringify(
        {
          schema: "llmdoc.config/v2",
          sources: { ext: { path: "vendor/ext" } },
          startup: {
            preloadBudgetTokens: 2000,
            preload: ["architecture.mdx", "@ext/huge.mdx"]
          }
        },
        null,
        2
      )}\n`
    );
    const validateWithin = await runCli(["validate", "--json"], rootDir);
    expect(validateWithin.exitCode).toBe(0);
    const withinWarnings = (JSON.parse(validateWithin.stdout) as { warnings: Array<{ code: string }> }).warnings;
    expect(withinWarnings.some((issue) => issue.code === "config.startup.preload.budget-exceeded")).toBe(false);
  });

  it("separates dream exit codes (0/1/2), clears zero-diff audits via verifiedAt, re-verifies blind spots, flags preload candidates, and computes Borges safely", async () => {
    // 1. Missing workspace -> exit 1 (never 2!).
    const emptyDir = makeTempDir("llmdoc-no-workspace-");
    const noWorkspace = await runCli(["dream", "--check", "--quiet"], emptyDir);
    expect(noWorkspace.exitCode).toBe(1);

    // 2. Corrupt meta.json -> exit 1 (never 0 or 2!).
    const brokenMetaRepo = trackFixture(createFixture());
    fs.writeFileSync(path.join(brokenMetaRepo, "llmdoc", "meta.json"), "{broken json", "utf8");
    const brokenDream = await runCli(["dream", "--check", "--quiet"], brokenMetaRepo);
    expect(brokenDream.exitCode).toBe(1);

    // 3. Strict integer flags reject trailing junk like "14abc".
    const rootDir = trackFixture(createFixture());
    enableTelemetryGitignore(rootDir);
    const badInt = await runCli(["dream", "--window-days", "14abc"], rootDir);
    expect(badInt.exitCode).toBe(1);

    // 4. Quiet baseline -> exit 0 and silent under --check --quiet.
    const quietCheck = await runCli(["dream", "--check", "--quiet"], rootDir);
    expect(quietCheck.exitCode).toBe(0);
    expect(quietCheck.stdout).toBe("");

    // 5. Promote-only candidate is advisory: surfaced in --report/--json, but --check --quiet stays quiet (exit 0).
    for (let i = 0; i < 3; i += 1) {
      recordTelemetryEvent(rootDir, { type: "show", docs: ["architecture.mdx"] });
    }
    const promoteOnly = await runCli(["dream", "--check", "--json"], rootDir);
    expect(promoteOnly.exitCode).toBe(0);
    const parsedPromote = JSON.parse(promoteOnly.stdout) as {
      status: string;
      actionable: boolean;
      preload: { promoteCandidates: Array<{ path: string }> };
    };
    expect(parsedPromote.status).toBe("quiet");
    expect(parsedPromote.actionable).toBe(false);
    expect(parsedPromote.preload.promoteCandidates.some((item) => item.path === "llmdoc/architecture.mdx")).toBe(true);
    const promoteQuiet = await runCli(["dream", "--check", "--quiet"], rootDir);
    expect(promoteQuiet.exitCode).toBe(0);
    expect(promoteQuiet.stdout).toBe("");

    // 6. Within-budget demote-only candidate is advisory (exit 0), whereas over-budget preload triggers exit 2.
    const demoteRepo = trackFixture(createFixture());
    enableTelemetryGitignore(demoteRepo);
    const hugePreloadBody = Array.from(
      { length: 120 },
      (_, idx) => `Large architecture invariant ${idx} spanning enough tokens to cross 1200 tokens easily.`
    ).join("\n");
    writeRepoFile(
      demoteRepo,
      "llmdoc/architecture.mdx",
      `---
description: 整体架构说明。
kind: architecture
---

# 整体架构

${hugePreloadBody}
`
    );
    writeRepoFile(
      demoteRepo,
      "llmdoc.config.json",
      `${JSON.stringify({ schema: "llmdoc.config/v1", startup: { preload: ["architecture.mdx"] } }, null, 2)}\n`
    );
    commitAll(demoteRepo, "add large preloaded doc");
    // Refresh convergence baseline so growth gate is clear and demoteCandidate is tested in complete isolation.
    expect((await runCli(["commit", "--refresh-convergence", "--convergence-source", "dream"], demoteRepo)).exitCode).toBe(0);
    for (let i = 0; i < 5; i += 1) {
      recordTelemetryEvent(demoteRepo, { type: "preload", docs: ["architecture.mdx"] });
    }
    const demoteOnly = await runCli(["dream", "--check", "--json"], demoteRepo);
    expect(demoteOnly.exitCode).toBe(0);
    const parsedDemote = JSON.parse(demoteOnly.stdout) as {
      status: string;
      preload: { exceedsBudget: boolean; demoteCandidates: Array<{ path: string }> };
    };
    expect(parsedDemote.status).toBe("quiet");
    expect(parsedDemote.preload.exceedsBudget).toBe(false);
    expect(parsedDemote.preload.demoteCandidates.some((item) => item.path === "llmdoc/architecture.mdx")).toBe(true);

    // Lowering soft budget below preload tokens makes it actionable (exit 2).
    writeRepoFile(
      demoteRepo,
      "llmdoc.config.json",
      `${JSON.stringify({ schema: "llmdoc.config/v1", startup: { preloadBudgetTokens: 100, preload: ["architecture.mdx"] } }, null, 2)}\n`
    );
    const overBudgetCheck = await runCli(["dream", "--check", "--json"], demoteRepo);
    expect(overBudgetCheck.exitCode).toBe(2);
    expect((JSON.parse(overBudgetCheck.stdout) as { preload: { exceedsBudget: boolean } }).preload.exceedsBudget).toBe(true);

    // 7. Zero-diff hot stale doc audit + verifiedAt clears on commit --verified, and immediate retry is no_change.
    const auditRepo = trackFixture(createFixture());
    enableTelemetryGitignore(auditRepo);
    writeRepoFile(
      auditRepo,
      "llmdoc.config.json",
      `${JSON.stringify({ schema: "llmdoc.config/v1", startup: { preload: ["api-client/retry-policy.mdx"] } }, null, 2)}\n`
    );
    const oldDate = new Date(Date.now() - 25 * 24 * 60 * 60 * 1000).toISOString();
    runGitChecked(auditRepo, ["add", "."]);
    runGitChecked(auditRepo, ["commit", "-m", "old commit"], {
      ...process.env,
      GIT_AUTHOR_DATE: oldDate,
      GIT_COMMITTER_DATE: oldDate
    });
    const oldHead = runGitChecked(auditRepo, ["rev-parse", "HEAD"]).trim();
    const auditMeta = readMeta(auditRepo) as {
      baseline: { revision: string; verifiedAt: string };
      documents: Record<string, { validatedRevision: string; verifiedAt?: string }>;
      convergence: Record<string, unknown>;
    };
    auditMeta.documents["api-client/retry-policy.mdx"] = { validatedRevision: oldHead };
    fs.writeFileSync(path.join(auditRepo, "llmdoc", "meta.json"), `${JSON.stringify(auditMeta, null, 2)}\n`);
    runGitChecked(auditRepo, ["add", "llmdoc/meta.json"]);
    runGitChecked(auditRepo, ["commit", "-m", "old meta"], {
      ...process.env,
      GIT_AUTHOR_DATE: oldDate,
      GIT_COMMITTER_DATE: oldDate
    });
    for (let i = 0; i < 4; i += 1) {
      recordTelemetryEvent(auditRepo, { type: "show", docs: ["api-client/retry-policy.mdx"] });
    }
    const staleBefore = await runCli(["dream", "--check", "--json"], auditRepo);
    expect(staleBefore.exitCode).toBe(2);
    const parsedBefore = JSON.parse(staleBefore.stdout) as { hotStaleDocs: Array<{ path: string; daysSinceValidated: number | null }> };
    expect(parsedBefore.hotStaleDocs[0]?.path).toBe("llmdoc/api-client/retry-policy.mdx");
    expect(parsedBefore.hotStaleDocs[0]?.daysSinceValidated).toBeGreaterThanOrEqual(24);

    const verifyZeroDiff = await runCli(["commit", "--verified", "api-client/retry-policy.mdx", "--json"], auditRepo);
    expect(verifyZeroDiff.exitCode).toBe(0);
    expect((JSON.parse(verifyZeroDiff.stdout) as { status: string }).status).toBe("success");
    const updatedAuditMeta = readMeta(auditRepo) as { documents: Record<string, { verifiedAt?: string }> };
    expect(updatedAuditMeta.documents["api-client/retry-policy.mdx"]?.verifiedAt).toBeTruthy();

    // Immediately re-running dream --check is now quiet (exit 0)!
    const staleAfter = await runCli(["dream", "--check", "--quiet"], auditRepo);
    expect(staleAfter.exitCode).toBe(0);
    expect(staleAfter.stdout).toBe("");
    // Immediately retrying commit --verified returns no_change!
    const retryVerify = await runCli(["commit", "--verified", "api-client/retry-policy.mdx", "--json"], auditRepo);
    expect(retryVerify.exitCode).toBe(0);
    expect(JSON.parse(retryVerify.stdout)).toEqual({ status: "no_change", commits: [], updated: [] });

    // 8. One-off (1x) blind spot & unmapped probe stay quiet (exit 0); recurring (>= 2x) triggers exit 2 and clears once resolved.
    const blindRepo = trackFixture(createFixture());
    enableTelemetryGitignore(blindRepo);
    recordTelemetryEvent(blindRepo, {
      type: "search",
      query: "circuitbreakerx9",
      mode: "lexical",
      hitCount: 0,
      docs: []
    });
    recordTelemetryEvent(blindRepo, {
      type: "context",
      docs: [],
      unmapped: ["src/api/unmapped-helper.ts"]
    });
    const oneOffQuiet = await runCli(["dream", "--check", "--quiet"], blindRepo);
    expect(oneOffQuiet.exitCode).toBe(0);
    expect(oneOffQuiet.stdout).toBe("");

    // Second occurrence crosses recurring threshold (>= 2x) -> exit 2!
    recordTelemetryEvent(blindRepo, {
      type: "search",
      query: "circuitbreakerx9",
      mode: "lexical",
      hitCount: 0,
      docs: []
    });
    const blindBefore = await runCli(["dream", "--check", "--json"], blindRepo);
    expect(blindBefore.exitCode).toBe(2);
    expect((JSON.parse(blindBefore.stdout) as { searchBlindSpots: Array<{ query: string; occurrences: number }> }).searchBlindSpots).toEqual([
      expect.objectContaining({ query: "circuitbreakerx9", occurrences: 2 })
    ]);

    // Fixing the local doc immediately resolves the blind spot -> quiet (exit 0)!
    fs.appendFileSync(path.join(blindRepo, "llmdoc", "api-client", "retry-policy.mdx"), "\nAdded circuitbreakerx9 guidance.\n");
    const blindAfter = await runCli(["dream", "--check", "--quiet"], blindRepo);
    expect(blindAfter.exitCode).toBe(0);
    expect(blindAfter.stdout).toBe("");

    // Second unmapped probe occurrence also crosses threshold (>= 2x) -> exit 2!
    recordTelemetryEvent(blindRepo, {
      type: "context",
      docs: [],
      unmapped: ["src/api/unmapped-helper.ts"]
    });
    const unmappedActionable = await runCli(["dream", "--check", "--json"], blindRepo);
    expect(unmappedActionable.exitCode).toBe(2);
    expect((JSON.parse(unmappedActionable.stdout) as { unmappedProbes: Array<{ filePath: string; occurrences: number }> }).unmappedProbes).toEqual([
      expect.objectContaining({ filePath: "src/api/unmapped-helper.ts", occurrences: 2 })
    ]);

    // 9. Borges ratio: >200 mapped files with large total source must NOT false-alarm; gitignored build bundle must NOT mask real risk.
    const borgesRepo = trackFixture(createFixture());
    enableTelemetryGitignore(borgesRepo);
    for (let idx = 0; idx < 205; idx += 1) {
      writeRepoFile(
        borgesRepo,
        `src/many/file-${String(idx).padStart(3, "0")}.ts`,
        `export const moduleValue${idx} = "source payload tokens for file ${idx} across module";\n`
      );
    }
    const mediumDocBody = Array.from({ length: 30 }, (_, idx) => `Summary line ${idx} for many modules.`).join("\n");
    writeRepoFile(
      borgesRepo,
      "llmdoc/api-client/overview.mdx",
      `---
description: 覆盖 205 个源码文件的概览文档。
kind: guide
code:
  paths:
    - src/many/**
---

# 概览

${mediumDocBody}
`
    );
    const verboseErrorBody = Array.from(
      { length: 45 },
      (_, idx) => `Detailed inventory line ${idx} explaining every trivial token of errors.ts in excessive prose.`
    ).join("\n");
    writeRepoFile(
      borgesRepo,
      "llmdoc/api-client/error-model.mdx",
      `---
description: 错误分类与可重试判定来源。
kind: reference
code:
  paths:
    - src/api/errors*.ts
---

# 错误模型

${verboseErrorBody}
`
    );
    commitAll(borgesRepo, "setup borges scenarios");
    // Add a giant gitignored build bundle matching src/api/errors*.ts — must NOT hide the real Borges warning!
    fs.appendFileSync(path.join(borgesRepo, ".gitignore"), "src/api/errors.ignored.ts\n");
    writeRepoFile(
      borgesRepo,
      "src/api/errors.ignored.ts",
      Array.from({ length: 500 }, (_, idx) => `export const bundleLine${idx} = "ignored generated bundle code";`).join("\n")
    );

    const borgesRes = await runCli(["dream", "--check", "--json"], borgesRepo);
    expect(borgesRes.exitCode).toBe(2);
    const parsedBorges = JSON.parse(borgesRes.stdout) as { borgesRiskDocs: Array<{ path: string; ratio: number }> };
    expect(parsedBorges.borgesRiskDocs.some((doc) => doc.path === "llmdoc/api-client/overview.mdx")).toBe(false);
    expect(parsedBorges.borgesRiskDocs.some((doc) => doc.path === "llmdoc/api-client/error-model.mdx" && doc.ratio >= 0.6)).toBe(true);

    // 10. Malformed code.paths (string instead of array) and blank H1 reflection candidate must not crash dream --json.
    const malformedRepo = trackFixture(createFixture());
    enableTelemetryGitignore(malformedRepo);
    writeRepoFile(
      malformedRepo,
      "llmdoc/api-client/error-model.mdx",
      `---
description: Bad paths shape test.
kind: reference
code:
  paths: src/api/errors.ts
---

# Error Model

${verboseErrorBody}
`
    );
    const pendingDir = path.join(malformedRepo, ".llmdoc-tmp", "reflections", "pending");
    fs.mkdirSync(pendingDir, { recursive: true });
    fs.writeFileSync(path.join(pendingDir, "2026-11-01-blank-h1.md"), "#   \n\nBody text.\n", "utf8");
    const malformedDream = await runCli(["dream", "--check", "--json"], malformedRepo);
    expect(malformedDream.exitCode).toBe(2);
    const parsedMalformed = JSON.parse(malformedDream.stdout) as {
      reflectionClusters: Array<{ candidates: Array<{ title: string }> }>;
    };
    expect(parsedMalformed.reflectionClusters[0]?.candidates[0]?.title).toBe("2026-11-01-blank-h1.md");
  });

  it("keeps eval strictly aligned with context, immune to stale search cache and ambient external snapshots, and handles empty probes and symlink escapes", async () => {
    const rootDir = trackFixture(createFixture());

    // Missing probes file -> no_probes.
    const noProbes = await runCli(["eval", "--json"], rootDir);
    expect(noProbes.exitCode).toBe(0);
    expect(JSON.parse(noProbes.stdout)).toMatchObject({ status: "no_probes", ok: true, total: 0 });

    // Empty probes file (only schema) -> no_probes (NOT misleading pass 0/0).
    writeRepoFile(rootDir, "llmdoc.probes.json", `${JSON.stringify({ schema: "llmdoc.probes/v1" }, null, 2)}\n`);
    const emptyProbes = await runCli(["eval", "--json"], rootDir);
    expect(emptyProbes.exitCode).toBe(0);
    expect(JSON.parse(emptyProbes.stdout)).toMatchObject({ status: "no_probes", ok: true, total: 0 });

    // Mount an external source containing the same keyword to verify local concept probe ranking is NOT destabilized.
    writeRepoFile(
      rootDir,
      "vendor/ext-noise/noise.mdx",
      `---
description: 请求重试 退避规则 请求重试 退避规则 请求重试 退避规则
kind: reference
code:
  paths:
    - vendor/ext-noise/**
---

# External Noise

请求重试 退避规则 请求重试 退避规则 请求重试 退避规则
`
    );
    writeRepoFile(
      rootDir,
      "llmdoc.config.json",
      `${JSON.stringify({ schema: "llmdoc.config/v2", sources: { noise: { path: "vendor/ext-noise" } } }, null, 2)}\n`
    );

    writeRepoFile(
      rootDir,
      "llmdoc.probes.json",
      `${JSON.stringify(
        {
          schema: "llmdoc.probes/v1",
          concept: [{ query: "请求重试 退避规则", expectOwner: "api-client/retry-policy.mdx", maxRank: 1 }],
          file: [
            {
              path: "src/api/retry.ts",
              expectOwner: "api-client/retry-policy.mdx",
              expectRequires: ["api-client/error-model.mdx"]
            }
          ],
          negative: [{ path: "src/api/errors.ts", forbidOwner: "api-client/retry-policy.mdx" }]
        },
        null,
        2
      )}\n`
    );

    // llmdoc.probes.json is excluded from both dirty and committed implementation delta.
    const dirtyDelta = await runCli(["delta", "--json"], rootDir);
    expect((JSON.parse(dirtyDelta.stdout) as { unmapped: { dirty: string[] } }).unmapped.dirty).not.toContain("llmdoc.probes.json");
    commitAll(rootDir, "add probes and external noise");
    const committedDelta = await runCli(["delta", "--json"], rootDir);
    expect((JSON.parse(committedDelta.stdout) as { unmapped: { committed: string[] } }).unmapped.committed).not.toContain("llmdoc.probes.json");

    // Passes at rank #1 despite ambient external noise doc!
    const passRes = await runCli(["eval", "--json"], rootDir);
    expect(passRes.exitCode).toBe(0);
    expect(JSON.parse(passRes.stdout)).toMatchObject({ status: "pass", ok: true, passed: 3, failed: 0 });

    // Stale search disk cache immunity: populate cache, remove term while preserving original mtime, eval must FAIL.
    writeRepoFile(
      rootDir,
      "llmdoc/api-client/retry-policy.mdx",
      `---
description: 请求重试与退避规则 uniqueCacheWord42。
kind: guide
relations:
  requires:
    - api-client/error-model.mdx
    - missing-local.mdx
code:
  paths:
    - src/api/retry.ts
---

# 重试策略

uniqueCacheWord42
`
    );
    const retryDocPath = path.join(rootDir, "llmdoc", "api-client", "retry-policy.mdx");
    const originalStat = fs.statSync(retryDocPath);
    // Warm disk search cache.
    expect((await runCli(["search", "uniqueCacheWord42"], rootDir)).exitCode).toBe(0);
    // Mutate file removing keyword and restore exact mtime!
    fs.writeFileSync(retryDocPath, fs.readFileSync(retryDocPath, "utf8").replaceAll("uniqueCacheWord42", "removedTerm"), "utf8");
    fs.utimesSync(retryDocPath, originalStat.atime, originalStat.mtime);

    // Also test symlink path escaping workspace + missing local prerequisite + unconfigured external prerequisite.
    const outsideEscape = makeTempDir("llmdoc-eval-escape-");
    fs.symlinkSync(outsideEscape, path.join(rootDir, "src", "api", "escape-link"));

    writeRepoFile(
      rootDir,
      "llmdoc.probes.json",
      `${JSON.stringify(
        {
          schema: "llmdoc.probes/v1",
          concept: [{ query: "uniqueCacheWord42", expectOwner: "api-client/retry-policy.mdx" }],
          file: [
            {
              path: "src/api/retry.ts",
              expectOwner: "api-client/retry-policy.mdx",
              expectRequires: ["missing-local.mdx"]
            },
            {
              path: "src/api/escape-link/target.ts",
              expectOwner: "api-client/retry-policy.mdx"
            }
          ]
        },
        null,
        2
      )}\n`
    );

    const failRes = await runCli(["eval", "--json"], rootDir);
    expect(failRes.exitCode).toBe(1);
    const parsedFail = JSON.parse(failRes.stdout) as {
      status: string;
      failed: number;
      results: Array<{ kind: string; passed: boolean; reason?: string }>;
    };
    expect(parsedFail.status).toBe("fail");
    expect(parsedFail.failed).toBe(3);
    expect(parsedFail.results[0]?.passed).toBe(false); // stale cache ignored
    expect(parsedFail.results[1]?.reason).toContain("does not exist"); // missing local prerequisite fails!
    expect(parsedFail.results[2]?.reason).toContain("escapes"); // symlink escape rejected like context!
  });

  it("enforces full-repo dirty preflight (including escaped paths), atomic hook rollback, delete-safe prune, shallow clone safety, and convergence idempotency", async () => {
    const rootDir = trackFixture(createFixture());
    commitAll(rootDir, "baseline clean");

    // --convergence-source without --refresh-convergence must fail.
    const orphanFlag = await runCli(["commit", "--convergence-source", "dream"], rootDir);
    expect(orphanFlag.exitCode).toBe(1);
    expect(orphanFlag.stdout).toContain("--convergence-source requires --refresh-convergence");

    // Valid convergence refresh succeeds, and immediate retry returns no_change.
    const res = await runCli(
      ["commit", "--refresh-convergence", "--convergence-source", "dream", "--json"],
      rootDir
    );
    expect(res.exitCode).toBe(0);
    expect(JSON.parse(res.stdout)).toMatchObject({ status: "success", convergenceRefreshed: true });
    expect((readMeta(rootDir) as unknown as { convergence: { source: string; documentCount: number } }).convergence.source).toBe("dream");

    const retryRes = await runCli(
      ["commit", "--refresh-convergence", "--convergence-source", "dream", "--json"],
      rootDir
    );
    expect(retryRes.exitCode).toBe(0);
    expect(JSON.parse(retryRes.stdout)).toEqual({ status: "no_change", commits: [], updated: [] });

    // Full-repo dirty preflight blocks standalone --refresh-convergence (even WITHOUT --verified) AND handles tab-escaped filenames!
    writeRepoFile(rootDir, "llmdoc/api-client/overview.mdx", fs.readFileSync(path.join(rootDir, "llmdoc", "api-client", "overview.mdx"), "utf8").replace("src/api/retry.ts", "src/api/**"));
    commitAll(rootDir, "broaden overview glob for escaped filename test");
    const tabFile = "src/api/action\tfile.ts";
    writeRepoFile(rootDir, tabFile, "export const tab = 1;\n");
    commitAll(rootDir, "add tab filename");
    writeRepoFile(rootDir, tabFile, "export const tab = 2;\n");

    const headBeforeDirty = runGitChecked(rootDir, ["rev-parse", "HEAD"]).trim();
    const metaBeforeDirty = fs.readFileSync(path.join(rootDir, "llmdoc", "meta.json"), "utf8");
    const dirtyBlocked = await runCli(["commit", "--refresh-convergence", "--convergence-source", "dream"], rootDir);
    expect(dirtyBlocked.exitCode).toBe(70);
    expect(dirtyBlocked.stdout).toContain("Cannot refresh convergence snapshot while mapped code");
    expect(runGitChecked(rootDir, ["rev-parse", "HEAD"]).trim()).toBe(headBeforeDirty);
    expect(fs.readFileSync(path.join(rootDir, "llmdoc", "meta.json"), "utf8")).toBe(metaBeforeDirty);
    runGitChecked(rootDir, ["checkout", "--", tabFile]);

    // Atomic rollback when Git hook rejects meta-only commit (preserves HEAD, meta.json bytes, and unrelated staged file).
    writeRepoFile(rootDir, "src/unrelated-staged.ts", "export const keep = true;\n");
    stageFile(rootDir, "src/unrelated-staged.ts");
    const preCommitHook = path.join(rootDir, ".git", "hooks", "pre-commit");
    fs.writeFileSync(preCommitHook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const headBeforeHook1 = runGitChecked(rootDir, ["rev-parse", "HEAD"]).trim();
    const metaBeforeHook1 = fs.readFileSync(path.join(rootDir, "llmdoc", "meta.json"), "utf8");

    const rejectedMetaOnly = await runCli(["commit", "--refresh-convergence", "--convergence-source", "prune"], rootDir);
    expect(rejectedMetaOnly.exitCode).not.toBe(0);
    expect(runGitChecked(rootDir, ["rev-parse", "HEAD"]).trim()).toBe(headBeforeHook1);
    expect(fs.readFileSync(path.join(rootDir, "llmdoc", "meta.json"), "utf8")).toBe(metaBeforeHook1);
    expect(runGitChecked(rootDir, ["diff", "--cached", "--name-only"]).trim()).toBe("src/unrelated-staged.ts");
    fs.unlinkSync(preCommitHook);

    // Atomic rollback when commit-msg hook accepts docs commit but rejects ONLY the second meta commit!
    const commitMsgHook = path.join(rootDir, ".git", "hooks", "commit-msg");
    fs.writeFileSync(
      commitMsgHook,
      '#!/bin/sh\nif grep -q "refresh fingerprints" "$1"; then exit 1; fi\nexit 0\n',
      { mode: 0o755 }
    );
    fs.appendFileSync(path.join(rootDir, "llmdoc", "api-client", "retry-policy.mdx"), "\nAtomic rollback check.\n");
    const headBeforeHook2 = runGitChecked(rootDir, ["rev-parse", "HEAD"]).trim();
    const metaBeforeHook2 = fs.readFileSync(path.join(rootDir, "llmdoc", "meta.json"), "utf8");

    const rejectedSecondCommit = await runCli(
      ["commit", "-m", "docs(llmdoc): should roll back cleanly", "--refresh-convergence"],
      rootDir
    );
    expect(rejectedSecondCommit.exitCode).not.toBe(0);
    expect(runGitChecked(rootDir, ["rev-parse", "HEAD"]).trim()).toBe(headBeforeHook2);
    expect(fs.readFileSync(path.join(rootDir, "llmdoc", "meta.json"), "utf8")).toBe(metaBeforeHook2);
    expect(runGitChecked(rootDir, ["diff", "--cached", "--name-only"]).trim()).toBe("src/unrelated-staged.ts");
    expect(fs.readFileSync(path.join(rootDir, "llmdoc", "api-client", "retry-policy.mdx"), "utf8")).toContain("Atomic rollback check.");
    fs.unlinkSync(commitMsgHook);

    // Prune doc deletion: deleting unreferenced doc passes validate with pending-removal warning and cleans meta via commit!
    const pruneRepo = trackFixture(createFixture());
    commitAll(pruneRepo, "clean before prune");
    fs.unlinkSync(path.join(pruneRepo, "llmdoc", "api-client", "overview.mdx"));

    const validateDeleted = await runCli(["validate", "--json"], pruneRepo);
    expect(validateDeleted.exitCode).toBe(0);
    const parsedValDel = JSON.parse(validateDeleted.stdout) as { ok: boolean; warnings: Array<{ code: string }> };
    expect(parsedValDel.ok).toBe(true);
    expect(parsedValDel.warnings.some((issue) => issue.code === "meta.entry.pending-removal")).toBe(true);

    const commitPrune = await runCli(["commit", "-m", "docs(llmdoc): prune overview", "--refresh-convergence", "--json"], pruneRepo);
    expect(commitPrune.exitCode).toBe(0);
    const pruneMeta = readMeta(pruneRepo) as unknown as {
      documents: Record<string, unknown>;
      convergence: { source: string; documentCount: number };
    };
    expect("api-client/overview.mdx" in pruneMeta.documents).toBe(false);
    expect(pruneMeta.convergence.source).toBe("prune");
    expect(pruneMeta.convergence.documentCount).toBe(3);

    // Shallow clone with unreachable old validatedRevision: commit --verified must succeed instead of crashing on bad Git range.
    const originRepo = trackFixture(createFixture());
    enableTelemetryGitignore(originRepo);
    commitAll(originRepo, "c1");
    writeRepoFile(originRepo, "README.md", "second\n");
    commitAll(originRepo, "c2");
    writeRepoFile(originRepo, "README.md", "third\n");
    commitAll(originRepo, "c3");

    const shallowParent = makeTempDir("llmdoc-shallow-");
    const shallowRepo = path.join(shallowParent, "clone");
    runGitChecked(shallowParent, ["clone", "--depth", "1", `file://${originRepo}`, shallowRepo]);
    runGitChecked(shallowRepo, ["config", "user.name", "Test"]);
    runGitChecked(shallowRepo, ["config", "user.email", "test@example.com"]);

    const shallowVerify = await runCli(["commit", "--verified", "api-client/retry-policy.mdx", "--json"], shallowRepo);
    expect(shallowVerify.exitCode).toBe(0);
    expect((JSON.parse(shallowVerify.stdout) as { status: string }).status).toBe("success");
  });
});
