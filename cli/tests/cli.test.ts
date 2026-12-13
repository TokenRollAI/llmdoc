import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";

import { runCli } from "../src/cli.js";
import { assertOutputSchema } from "../src/lib/output-schema.js";
import { commitAll, createFixture, detachHead, readMeta, removeGitDirectory, stageFile, writeRepoFile } from "./helpers.js";

const PACKAGE_VERSION = (JSON.parse(fs.readFileSync(path.resolve(__dirname, "..", "package.json"), "utf8")) as { version: string }).version;

describe("llmdoc cli", () => {
  test("validate passes on a valid v3 workspace", async () => {
    const rootDir = createFixture();
    const result = await runCli(["validate"], rootDir);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("validate: ok");
  });

  test("validate reports dangling links and ledger mismatch", async () => {
    const danglingRoot = createFixture({ broken: "dangling-link" });
    const danglingResult = await runCli(["validate"], danglingRoot);
    expect(danglingResult.exitCode).toBe(1);
    expect(danglingResult.stdout).toContain("link.missing");

    const mismatchRoot = createFixture({ broken: "meta-mismatch" });
    const mismatchResult = await runCli(["validate"], mismatchRoot);
    expect(mismatchResult.exitCode).toBe(1);
    expect(mismatchResult.stdout).toContain("meta.entry.missing");
  });

  test("validate reports invalid yaml/json, forbidden mdx syntax, stray files, and bad git revisions as issues", async () => {
    const invalidYamlRoot = createFixture({ broken: "invalid-yaml" });
    const invalidYamlResult = await runCli(["validate"], invalidYamlRoot);
    expect(invalidYamlResult.exitCode).toBe(1);
    expect(invalidYamlResult.stdout).toContain("frontmatter.parse");

    const invalidJsonRoot = createFixture({ broken: "invalid-meta-json" });
    const invalidJsonResult = await runCli(["validate"], invalidJsonRoot);
    expect(invalidJsonResult.exitCode).toBe(1);
    expect(invalidJsonResult.stdout).toContain("meta.parse");

    const forbiddenMdxRoot = createFixture({ broken: "forbidden-jsx" });
    const forbiddenMdxResult = await runCli(["validate"], forbiddenMdxRoot);
    expect(forbiddenMdxResult.exitCode).toBe(1);
    expect(forbiddenMdxResult.stdout).toContain("mdx.syntax.forbidden");

    const strayFileRoot = createFixture({ broken: "non-mdx-file" });
    const strayFileResult = await runCli(["validate"], strayFileRoot);
    expect(strayFileResult.exitCode).toBe(1);
    expect(strayFileResult.stdout).toContain("file.extension.invalid");

    const badRevisionRoot = createFixture({ broken: "invalid-revision" });
    const badRevisionResult = await runCli(["validate"], badRevisionRoot);
    expect(badRevisionResult.exitCode).toBe(1);
    expect(badRevisionResult.stdout).toContain("meta.baseline.revision.missing");
    expect(badRevisionResult.stdout).toContain("meta.document.revision.missing");

    const invalidTimestampRoot = createFixture({ broken: "invalid-timestamp" });
    const invalidTimestampResult = await runCli(["validate"], invalidTimestampRoot);
    expect(invalidTimestampResult.exitCode).toBe(1);
    expect(invalidTimestampResult.stdout).toContain("meta.invalid");
  });

  test("tree, index, show, search and context expose progressive disclosure surfaces", async () => {
    const rootDir = createFixture();

    const tree = await runCli(["tree"], rootDir);
    expect(tree.stdout).toContain("api-client/");
    expect(tree.stdout).toContain("architecture.mdx");

    const treePage1 = await runCli(["tree", "--limit", "1", "--json"], rootDir);
    const treePage1Json = JSON.parse(treePage1.stdout) as {
      rootSingletons: Array<{ path: string }>;
      topics: Array<{ topic: string }>;
      pagination: { totalItems: number; returnedItems: number; nextCursor: string | null };
    };
    expect(treePage1Json.rootSingletons.map((item) => item.path)).toEqual(["llmdoc/architecture.mdx"]);
    expect(treePage1Json.topics).toEqual([]);
    expect(treePage1Json.pagination.totalItems).toBe(2);
    expect(treePage1Json.pagination.returnedItems).toBe(1);
    expect(treePage1Json.pagination.nextCursor).not.toBeNull();

    const treePage2 = await runCli(["tree", "--limit", "1", "--cursor", treePage1Json.pagination.nextCursor!, "--json"], rootDir);
    const treePage2Json = JSON.parse(treePage2.stdout) as {
      rootSingletons: Array<{ path: string }>;
      topics: Array<{ topic: string }>;
      pagination: { totalItems: number; returnedItems: number; nextCursor: string | null };
    };
    expect(treePage2Json.rootSingletons).toEqual([]);
    expect(treePage2Json.topics.map((item) => item.topic)).toEqual(["api-client"]);
    expect(treePage2Json.pagination.totalItems).toBe(2);
    expect(treePage2Json.pagination.returnedItems).toBe(1);
    expect(treePage2Json.pagination.nextCursor).toBeNull();

    const index = await runCli(["index", "--topic", "api-client"], rootDir);
    expect(index.stdout).toContain("retry-policy.mdx");
    expect(index.stdout).toContain("code.paths");

    const show = await runCli(["show", "api-client/retry-policy.mdx"], rootDir);
    expect(show.stdout).toContain("请求重试策略");

    const search = await runCli(["search", "重试"], rootDir);
    expect(search.stdout).toContain("retry-policy.mdx");
    expect(fs.existsSync(path.join(rootDir, ".llmdoc-tmp", "cache", "search-index.json"))).toBe(true);

    const context = await runCli(["context", "--files", "src/api/retry.ts"], rootDir);
    expect(context.stdout).toContain("retry-policy.mdx");
    expect(context.stdout).toContain("requires -> llmdoc/api-client/error-model.mdx");
  });

  test("show rejects symlink escape paths", async () => {
    const rootDir = createFixture({ withSymlinkEscape: true });
    const result = await runCli(["show", "escape/secret.mdx"], rootDir);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain("Document does not exist");
  });

  test("workspace loading rejects an llmdoc root symlink that escapes the repository", async () => {
    const rootDir = createFixture();
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "llmdoc-outside-root-"));
    const externalLlmdoc = path.join(outsideDir, "llmdoc");
    fs.cpSync(path.join(rootDir, "llmdoc"), externalLlmdoc, { recursive: true });
    fs.rmSync(path.join(rootDir, "llmdoc"), { recursive: true });
    fs.symlinkSync(externalLlmdoc, path.join(rootDir, "llmdoc"));

    const result = await runCli(["tree"], rootDir);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain("through a symlink");
  });

  test("context validates file inputs and paginates instead of silently truncating", async () => {
    const rootDir = createFixture();
    const result = await runCli(["context", "--files", "src/api/retry.ts", "--budget", "1"], rootDir);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("cursor:");

    const invalid = await runCli(["context", "--files", "../outside.ts"], rootDir);
    expect(invalid.exitCode).toBe(1);
    expect(invalid.stdout).toContain("normalized repository-relative path");
  });

  test("context reports mapped and unmapped inputs independently", async () => {
    const rootDir = createFixture();

    const mapped = await runCli(["--json", "context", "--files", "src/api/retry.ts"], rootDir);
    expect(mapped.exitCode).toBe(0);
    const mappedPayload = JSON.parse(mapped.stdout) as {
      impacted: Array<{ path: string }>;
      unmappedFiles: string[];
    };
    expect(mappedPayload.impacted.some((document) => document.path === "llmdoc/api-client/retry-policy.mdx")).toBe(true);
    expect(mappedPayload.unmappedFiles).toEqual([]);

    const unmapped = await runCli(["--json", "context", "--files", "src/api/new-feature.ts"], rootDir);
    expect(unmapped.exitCode).toBe(0);
    const unmappedPayload = JSON.parse(unmapped.stdout) as {
      impacted: Array<{ path: string }>;
      prerequisites: Array<{ path: string }>;
      unmappedFiles: string[];
    };
    expect(unmappedPayload.impacted).toEqual([]);
    expect(unmappedPayload.prerequisites).toEqual([]);
    expect(unmappedPayload.unmappedFiles).toEqual(["src/api/new-feature.ts"]);

    const mixedJson = await runCli(
      [
        "--json",
        "context",
        "--files",
        "src/api/retry.ts",
        "src/api/new-feature.ts",
        "src/core/unmapped.ts"
      ],
      rootDir
    );
    expect(mixedJson.exitCode).toBe(0);
    const mixedPayload = JSON.parse(mixedJson.stdout) as {
      impacted: Array<{ path: string }>;
      unmappedFiles: string[];
    };
    expect(mixedPayload.impacted.some((document) => document.path === "llmdoc/api-client/retry-policy.mdx")).toBe(
      true
    );
    expect(mixedPayload.unmappedFiles).toEqual(["src/api/new-feature.ts", "src/core/unmapped.ts"]);

    const mixed = await runCli(["context", "--files", "src/api/retry.ts", "src/api/new-feature.ts"], rootDir);
    expect(mixed.exitCode).toBe(0);
    expect(mixed.stdout).toContain("retry-policy.mdx");
    expect(mixed.stdout).toContain("unmapped files: 1");
    expect(mixed.stdout).toContain("unmapped -> src/api/new-feature.ts");
  });

  test("validate rejects a code.paths glob whose existing static prefix has zero file matches", async () => {
    const rootDir = createFixture();
    fs.writeFileSync(
      path.join(rootDir, "llmdoc", "architecture.mdx"),
      `---
description: 整体架构与关键引导。
kind: architecture
code:
  paths:
    - src/api/*.tsx
---

# 整体架构
`
    );

    const result = await runCli(["validate"], rootDir);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain("code.paths.unmatched");
    expect(result.stdout).toContain("src/api/*.tsx");
  });

  test("metadata commands budget their projected output instead of full document bodies", async () => {
    const rootDir = createFixture();
    fs.appendFileSync(path.join(rootDir, "llmdoc", "api-client", "overview.mdx"), `\n${"large body ".repeat(4000)}`);

    const index = await runCli(["index", "--topic", "api-client", "--budget", "500", "--json"], rootDir);
    const payload = JSON.parse(index.stdout) as {
      documents: unknown[];
      pagination: { totalItems: number; returnedItems: number; totalEstimatedTokens: number; nextCursor: string | null };
    };

    expect(payload.pagination.totalItems).toBe(3);
    expect(payload.pagination.returnedItems).toBe(3);
    expect(payload.pagination.totalEstimatedTokens).toBeLessThan(500);
    expect(payload.pagination.nextCursor).toBeNull();
    expect(payload.documents).toHaveLength(3);

    const malformedCursor = Buffer.from(JSON.stringify({ offset: "0" })).toString("base64url");
    const invalid = await runCli(["index", "--cursor", malformedCursor], rootDir);
    expect(invalid.exitCode).toBe(1);
    expect(invalid.stdout).toContain("cursor is invalid");
  });

  test("new scaffolds a document under llmdoc", async () => {
    const rootDir = createFixture();
    const result = await runCli(["new", "api-client/updating-hooks.mdx", "--kind", "guide"], rootDir);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("created");
    expect(fs.readFileSync(path.join(rootDir, "llmdoc", "api-client", "updating-hooks.mdx"), "utf8")).toContain("kind: guide");
  });

  test("new creates docs in fresh topics, syncs meta entry, and rejects invalid shapes or symlink escape", async () => {
    const rootDir = createFixture();
    const fresh = await runCli(["new", "fresh-topic/getting-started.mdx", "--kind", "guide"], rootDir);
    expect(fresh.exitCode).toBe(0);
    expect(fs.existsSync(path.join(rootDir, "llmdoc", "fresh-topic", "getting-started.mdx"))).toBe(true);
    const meta = readMeta(rootDir);
    expect(meta.documents["fresh-topic/getting-started.mdx"]).toBeTruthy();
    expect(meta.documents["fresh-topic/getting-started.mdx"].validatedRevision).toBeNull();

    const indexName = await runCli(["new", "fresh-topic/index.mdx", "--kind", "guide"], rootDir);
    expect(indexName.exitCode).toBe(1);
    expect(indexName.stdout).toContain("does not use index.mdx");

    const invalidKind = await runCli(["new", "another.mdx", "--kind", "index"], rootDir);
    expect(invalidKind.exitCode).toBe(1);
    expect(invalidKind.stdout).toContain("Invalid kind");

    const nested = await runCli(["new", "topic/nested/file.mdx", "--kind", "guide"], rootDir);
    expect(nested.exitCode).toBe(1);
    expect(nested.stdout).toContain("topic/file depth");

    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "outside-"));
    fs.symlinkSync(outsideDir, path.join(rootDir, "llmdoc", "escape-topic"));
    const escaped = await runCli(["new", "escape-topic/file.mdx", "--kind", "guide"], rootDir);
    expect(escaped.exitCode).toBe(1);
    expect(escaped.stdout).toContain("escapes the repository");
  });

  test("equivalent local relation IDs agree across index, context, delta, and mv", async () => {
    const root = createFixture();
    const retry = "llmdoc/api-client/retry-policy.mdx";
    const overview = "llmdoc/api-client/overview.mdx";
    const owner = "api-client/error-model.mdx";
    const read = (file: string) => fs.readFileSync(path.join(root, file), "utf8");
    writeRepoFile(root, retry, read(retry).replace(owner, "./api-client/./error-model.mdx"));
    writeRepoFile(root, overview, read(overview).replace("api-client/retry-policy.mdx", "api-client\\error-model.mdx"));
    writeRepoFile(root, "src/api/errors.ts", "export const RETRYABLE = [];\n");
    commitAll(root, "alias relation IDs and change mapped code");

    expect((await runCli(["validate"], root)).exitCode).toBe(0);
    const index = JSON.parse((await runCli(["index", "--json"], root)).stdout);
    expect(index.documents).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: retry, relations: { requires: [owner] } }),
      expect.objectContaining({ path: overview, relations: { related: [owner] } })
    ]));
    const context = JSON.parse((await runCli(["context", "--files", "src/api/retry.ts", "--json"], root)).stdout);
    expect(context.prerequisites).toMatchObject([{ path: "llmdoc/" + owner }]);
    const delta = JSON.parse((await runCli(["delta", "--json"], root)).stdout);
    expect(delta.needsReview).toEqual([retry]);
    const untouched = read("llmdoc/architecture.mdx");
    const next = "api-client/errors.mdx";
    expect((await runCli(["mv", owner, next], root)).exitCode).toBe(0);
    expect(read(retry)).toContain(next);
    expect(read(overview)).toContain(next);
    expect(read("llmdoc/architecture.mdx")).toBe(untouched);
    expect((await runCli(["validate"], root)).exitCode).toBe(0);
  });

  test("context exposes missing local dependencies and mv refuses invalid or duplicate relations before writing", async () => {
    const root = createFixture();
    const retry = "llmdoc/api-client/retry-policy.mdx";
    const owner = "api-client/error-model.mdx";
    const original = fs.readFileSync(path.join(root, retry), "utf8");
    writeRepoFile(root, retry, original.replace(owner, "./missing.mdx"));
    const args = ["context", "--files", "src/api/retry.ts"];
    expect((await runCli(args, root)).stdout).toContain("missing -> llmdoc/missing.mdx");
    expect(JSON.parse((await runCli([...args, "--json"], root)).stdout).missingPrerequisites)
      .toMatchObject([{ path: "llmdoc/missing.mdx" }]);
    for (const target of [owner + "\n    - ./" + owner, "../escape.mdx", "./@team/doc.mdx"]) {
      writeRepoFile(root, retry, original.replace(owner, target));
      expect((await runCli(["validate"], root)).exitCode).toBe(1);
      expect((await runCli(["mv", owner, "api-client/new.mdx"], root)).exitCode).toBe(1);
      expect(fs.existsSync(path.join(root, "llmdoc", owner))).toBe(true);
    }
  });

  test("mv uses git move and rewrites links plus meta ledger", async () => {
    const rootDir = createFixture();
    writeRepoFile(
      rootDir,
      "llmdoc.config.json",
      `${JSON.stringify(
        {
          schema: "llmdoc.config/v1",
          startup: {
            remindSkill: false,
            preload: ["architecture.mdx", "llmdoc/api-client/retry-policy.mdx"]
          }
        },
        null,
        2
      )}\n`
    );
    fs.appendFileSync(
      path.join(rootDir, "llmdoc", "api-client", "overview.mdx"),
      "\n[query link](./retry-policy.mdx?view=full#anchor)\n\n`[inline example](./retry-policy.mdx)`\n\n```md\n[fenced example](./retry-policy.mdx)\n```\n"
    );
    const result = await runCli(["mv", "api-client/retry-policy.mdx", "api-client/retry-strategy.mdx", "--json"], rootDir);

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ rewrittenConfig: true });
    expect(fs.existsSync(path.join(rootDir, "llmdoc", "api-client", "retry-strategy.mdx"))).toBe(true);
    expect(fs.existsSync(path.join(rootDir, "llmdoc", "api-client", "retry-policy.mdx"))).toBe(false);

    const indexDoc = fs.readFileSync(path.join(rootDir, "llmdoc", "api-client", "overview.mdx"), "utf8");
    expect(indexDoc).toContain("retry-strategy.mdx");
    expect(indexDoc).toContain("retry-strategy.mdx?view=full#anchor");
    expect(indexDoc).toContain("`[inline example](./retry-policy.mdx)`");
    expect(indexDoc).toContain("[fenced example](./retry-policy.mdx)");

    const meta = JSON.parse(fs.readFileSync(path.join(rootDir, "llmdoc", "meta.json"), "utf8")) as {
      documents: Record<string, unknown>;
    };
    expect(meta.documents["api-client/retry-strategy.mdx"]).toBeTruthy();
    expect(meta.documents["api-client/retry-policy.mdx"]).toBeUndefined();

    const config = JSON.parse(fs.readFileSync(path.join(rootDir, "llmdoc.config.json"), "utf8")) as {
      startup: { preload: string[] };
    };
    expect(config.startup.preload).toEqual(["architecture.mdx", "llmdoc/api-client/retry-strategy.mdx"]);

    const validate = await runCli(["validate"], rootDir);
    expect(validate.exitCode).toBe(0);
    const commit = await runCli(["commit", "-m", "docs: move retry policy"], rootDir);
    expect(commit.exitCode).toBe(0);
  });

  test("mv rejects invalid targets before git mv runs", async () => {
    const rootDir = createFixture();
    const nested = await runCli(["mv", "api-client/retry-policy.mdx", "api-client/nested/retry-policy.mdx"], rootDir);
    expect(nested.exitCode).toBe(1);
    expect(fs.existsSync(path.join(rootDir, "llmdoc", "api-client", "retry-policy.mdx"))).toBe(true);

    const wrongIndex = await runCli(["mv", "api-client/retry-policy.mdx", "api-client/index.mdx"], rootDir);
    expect(wrongIndex.exitCode).toBe(1);
    expect(wrongIndex.stdout).toContain("does not use index.mdx");
    expect(fs.existsSync(path.join(rootDir, "llmdoc", "api-client", "retry-policy.mdx"))).toBe(true);

    const metaMove = await runCli(["mv", "meta.json", "meta2.json"], rootDir);
    expect(metaMove.exitCode).toBe(1);
    expect(fs.existsSync(path.join(rootDir, "llmdoc", "meta.json"))).toBe(true);

    // mv 到不存在的 topic 会自动创建目录(topic 即纯目录)
    const freshTopicMove = await runCli(["mv", "api-client/retry-policy.mdx", "other/retry-policy.mdx"], rootDir);
    expect(freshTopicMove.exitCode).toBe(0);
    expect(fs.existsSync(path.join(rootDir, "llmdoc", "other", "retry-policy.mdx"))).toBe(true);

    const existingTarget = await runCli(["mv", "api-client/error-model.mdx", "api-client/overview.mdx"], rootDir);
    expect(existingTarget.exitCode).toBe(1);
    expect(existingTarget.stdout).toContain("Target already exists");
  });

  test("status and delta reflect committed, dirty, unmapped, and scope-aware git state", async () => {
    const rootDir = createFixture();
    writeRepoFile(rootDir, "src/api/retry.ts", "export function isRetryable() { return false; }\n");
    commitAll(rootDir, "change retry behavior");
    writeRepoFile(rootDir, "src/api/errors.ts", "export const RETRYABLE = ['timeout', 'network'];\n");
    stageFile(rootDir, "src/api/errors.ts");
    writeRepoFile(rootDir, "src/new-feature.ts", "export const fresh = true;\n");

    const status = await runCli(["status", "--json"], rootDir);
    const statusJson = JSON.parse(status.stdout) as {
      commitsBehindHead: number;
      documents: { impacted: number; dirty: number };
      unmapped: { committed: string[]; dirty: string[] };
    };
    expect(statusJson.commitsBehindHead).toBe(1);
    expect(statusJson.documents.impacted).toBeGreaterThanOrEqual(1);
    expect(statusJson.documents.dirty).toBeGreaterThanOrEqual(1);
    expect(statusJson.unmapped.dirty).toContain("src/new-feature.ts");

    const delta = await runCli(["delta", "--scope", "api-client", "--json"], rootDir);
    const deltaJson = JSON.parse(delta.stdout) as {
      suggestedMode: string;
      impacted: Array<{ path: string; changedCommittedPaths: string[]; dirtyPaths: string[] }>;
    };
    expect(deltaJson.suggestedMode).toBe("deep");
    expect(deltaJson.impacted.some((item) => item.path === "llmdoc/api-client/retry-policy.mdx")).toBe(true);
  });

  test("delta uses per-document validatedRevision while unmapped still follows baseline", async () => {
    const rootDir = createFixture();
    writeRepoFile(rootDir, "src/api/retry.ts", "export function isRetryable() { return false; }\n");
    commitAll(rootDir, "retry update");
    const refreshed = await runCli(["fingerprint", "--update", "api-client/retry-policy.mdx"], rootDir);
    expect(refreshed.exitCode).toBe(0);

    writeRepoFile(rootDir, "src/api/errors.ts", "export const RETRYABLE = ['timeout', 'network'];\n");
    commitAll(rootDir, "error update");

    const delta = await runCli(["delta", "--json"], rootDir);
    const deltaJson = JSON.parse(delta.stdout) as {
      impacted: Array<{ path: string }>;
      unmapped: { committed: string[] };
    };
    expect(deltaJson.impacted.some((item) => item.path === "llmdoc/api-client/retry-policy.mdx")).toBe(false);
    expect(deltaJson.impacted.some((item) => item.path === "llmdoc/api-client/error-model.mdx")).toBe(true);

    writeRepoFile(rootDir, "src/unmapped.ts", "export const x = 1;\n");
    commitAll(rootDir, "unmapped");
    const withUnmapped = await runCli(["delta", "--json"], rootDir);
    const withUnmappedJson = JSON.parse(withUnmapped.stdout) as { unmapped: { committed: string[] } };
    expect(withUnmappedJson.unmapped.committed).toContain("src/unmapped.ts");
  });

  test("delta treats missing or nonexistent per-document revision as degraded impacted state, never false-clean", async () => {
    const rootDir = createFixture();
    const metaPath = path.join(rootDir, "llmdoc", "meta.json");
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as {
      documents: Record<string, { validatedRevision?: string }>;
    };
    delete meta.documents["api-client/retry-policy.mdx"];
    meta.documents["api-client/error-model.mdx"]!.validatedRevision = "cafebabe";
    fs.writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`);

    const delta = await runCli(["delta", "--json"], rootDir);
    const deltaJson = JSON.parse(delta.stdout) as {
      suggestedMode: string;
      reasons: string[];
      impacted: Array<{ path: string; changedCommittedPaths: string[]; dirtyPaths: string[] }>;
    };
    expect(deltaJson.suggestedMode).toBe("deep");
    expect(deltaJson.reasons.some((reason) => reason.includes("has no validatedRevision"))).toBe(true);
    expect(deltaJson.reasons.some((reason) => reason.includes("does not exist in current Git history"))).toBe(true);
    expect(deltaJson.impacted.some((item) => item.path === "llmdoc/api-client/retry-policy.mdx")).toBe(true);
    expect(deltaJson.impacted.some((item) => item.path === "llmdoc/api-client/error-model.mdx")).toBe(true);
  });

  test("fingerprint scopes updates, blocks mapped changes and accepts unmapped files and detached HEAD", async () => {
    const rootDir = createFixture();
    writeRepoFile(rootDir, "src/api/retry.ts", "export function isRetryable() { return false; }\n");
    commitAll(rootDir, "retry update");

    const before = readMeta(rootDir);
    const partial = await runCli(["fingerprint", "--update", "api-client/retry-policy.mdx", "--json"], rootDir);
    const partialJson = JSON.parse(partial.stdout) as { updated: string[]; baselineRevision: string };
    const afterPartial = readMeta(rootDir);
    expect(partialJson.updated).toEqual(["api-client/retry-policy.mdx"]);
    expect(afterPartial.documents["api-client/retry-policy.mdx"].validatedRevision).not.toBe(
      before.documents["api-client/retry-policy.mdx"].validatedRevision
    );
    expect(afterPartial.baseline.revision).toBe(before.baseline.revision);

    writeRepoFile(rootDir, "src/api/errors.ts", "export const RETRYABLE = ['timeout', 'network'];\n");
    const blocked = await runCli(["fingerprint", "--update", "api-client/error-model.mdx"], rootDir);
    expect(blocked.exitCode).toBe(1);
    expect(blocked.stdout).toContain("dirty");

    writeRepoFile(rootDir, "src/unmapped.ts", "export const UNMAPPED = true;\n");
    const blockedAll = await runCli(["fingerprint", "--all"], rootDir);
    expect(blockedAll.exitCode).toBe(1);
    expect(blockedAll.stdout).toContain("api-client/error-model.mdx");

    execFileSync("git", ["commit", "-qm", "error update", "--", "src/api/errors.ts"], { cwd: rootDir });
    const unmappedStatus = () => execFileSync("git", ["status", "--porcelain", "--", "src/unmapped.ts"], {
      cwd: rootDir, encoding: "utf8"
    }).trim();
    expect(unmappedStatus()).toBe("?? src/unmapped.ts");
    // 与任何文档 code.paths 无关的 untracked 文件不阻塞全量 fingerprint。
    const all = await runCli(["fingerprint", "--all", "--json"], rootDir);
    expect(all.exitCode).toBe(0);
    expect(unmappedStatus()).toBe("?? src/unmapped.ts");
    const allJson = JSON.parse(all.stdout) as { baselineRevision: string };
    const afterAll = readMeta(rootDir);
    expect(afterAll.baseline.revision).toBe(allJson.baselineRevision);
    fs.rmSync(path.join(rootDir, "src", "unmapped.ts"));

    // detached HEAD 指向真实 commit,允许推进;只有 merge/rebase/cherry-pick 中间态才阻塞。
    detachHead(rootDir);
    const detached = await runCli(["fingerprint", "--all"], rootDir);
    expect(detached.exitCode).toBe(0);
  });

  test("hook commands fail-open and preserve their text/json contracts", async () => {
    const rootDir = createFixture();
    writeRepoFile(rootDir, "src/api/retry.ts", "export function isRetryable() { return false; }\n");
    commitAll(rootDir, "retry update");

    const sessionStart = await runCli(["hook", "session-start"], rootDir, JSON.stringify({ source: "compact" }));
    expect(sessionStart.exitCode).toBe(0);
    expect(sessionStart.stdout).toContain("compact re-entry");
    expect(sessionStart.stdout).toContain("llmdoc skill");
    expect(sessionStart.stdout).toContain("investigator");
    expect(sessionStart.stdout).toContain("/llmdoc:update");
    expect(sessionStart.stdout).not.toMatch(/[\p{Script=Han}]/u);

    const stop = await runCli(["hook", "stop"], rootDir);
    const stopJson = JSON.parse(stop.stdout) as { continue: boolean; systemMessage?: string };
    expect(stop.exitCode).toBe(0);
    expect(Object.keys(stopJson).every((key) => key === "continue" || key === "systemMessage")).toBe(true);
    expect(stopJson.continue).toBe(true);
    expect(stop.stdout).not.toMatch(/[\p{Script=Han}]/u);

    const compact = await runCli(["hook", "compact"], rootDir);
    const compactJson = JSON.parse(compact.stdout) as { continue: boolean; systemMessage?: string };
    expect(compact.exitCode).toBe(0);
    expect(compactJson.continue).toBe(true);
    expect(compactJson.systemMessage).toContain("LLMDOC_STATE");
    expect(compactJson.systemMessage).toContain("lesson_candidates");
    expect(compact.stdout).not.toMatch(/[\p{Script=Han}]/u);

    removeGitDirectory(rootDir);
    const degradedStop = await runCli(["hook", "stop"], rootDir);
    expect(degradedStop.exitCode).toBe(0);
    expect(() => JSON.parse(degradedStop.stdout)).not.toThrow();
  });

  test("session-start follows startup config for skill reminders and direct document preload", async () => {
    const rootDir = createFixture();
    writeRepoFile(
      rootDir,
      "llmdoc.config.json",
      `${JSON.stringify(
        {
          schema: "llmdoc.config/v1",
          startup: {
            remindSkill: true,
            preload: ["architecture.mdx", "llmdoc/api-client/error-model.mdx"]
          }
        },
        null,
        2
      )}\n`
    );

    const validate = await runCli(["validate"], rootDir);
    expect(validate.exitCode).toBe(0);

    const sessionStart = await runCli(["hook", "session-start"], rootDir);
    expect(sessionStart.exitCode).toBe(0);
    expect(sessionStart.stdout).toContain("Operating guidance:");
    expect(sessionStart.stdout).toContain("llmdoc skill");
    expect(sessionStart.stdout).toContain("investigator");
    expect(sessionStart.stdout).toContain("startup preload begins (2 document(s))");
    expect(sessionStart.stdout).toContain("do not need another search/show");
    expect(sessionStart.stdout).toContain("Host truncation overrides the final completion marker");
    expect(sessionStart.stdout).toContain("=== llmdoc/architecture.mdx [architecture] (startup preload) ===");
    expect(sessionStart.stdout).toContain("=== llmdoc/api-client/error-model.mdx [reference] (startup preload) ===");
    expect(sessionStart.stdout).toContain("# 错误模型");
    expect(sessionStart.stdout).toContain("=== llmdoc startup preload complete ===");

    const compactReentry = await runCli(["hook", "session-start"], rootDir, JSON.stringify({ source: "compact" }));
    expect(compactReentry.stdout).toContain("compact re-entry");
    expect(compactReentry.stdout).toContain("startup preload bodies were not re-injected after compaction");
    expect(compactReentry.stdout).toContain("llmdoc/api-client/error-model.mdx");
    expect(compactReentry.stdout).not.toContain("# 错误模型");
    expect(compactReentry.stdout).not.toContain("startup preload complete");

    const status = await runCli(["--json", "status"], rootDir);
    const statusJson = JSON.parse(status.stdout) as { unmapped: { dirty: string[] } };
    expect(statusJson.unmapped.dirty).not.toContain("llmdoc.config.json");

    commitAll(rootDir, "configure llmdoc startup context");
    const committedStatus = await runCli(["--json", "status"], rootDir);
    const committedStatusJson = JSON.parse(committedStatus.stdout) as { relevantCommitsBehindHead: number };
    expect(committedStatusJson.relevantCommitsBehindHead).toBe(0);
    const configOnlySessionStart = await runCli(["hook", "session-start"], rootDir);
    expect(configOnlySessionStart.stdout).toContain("documents have no actionable impacts");
    expect(configOnlySessionStart.stdout).not.toContain("behind HEAD");
  });

  test("startup config can keep the skill reminder disabled", async () => {
    const rootDir = createFixture();
    writeRepoFile(
      rootDir,
      "llmdoc.config.json",
      `${JSON.stringify(
        {
          schema: "llmdoc.config/v1",
          startup: { remindSkill: false, preload: ["api-client/error-model.mdx"] }
        },
        null,
        2
      )}\n`
    );

    const sessionStart = await runCli(["hook", "session-start"], rootDir);
    expect(sessionStart.stdout).not.toContain("Operating guidance:");
    expect(sessionStart.stdout).not.toContain("llmdoc skill");
    expect(sessionStart.stdout).toContain("# 错误模型");
    expect(sessionStart.stdout).toContain("startup preload complete");
  });

  test("validate rejects invalid startup config while session-start stays fail-open", async () => {
    const rootDir = createFixture();
    writeRepoFile(
      rootDir,
      "llmdoc.config.json",
      `${JSON.stringify(
        {
          schema: "llmdoc.config/v1",
          startup: { remindSkill: false, preload: ["api-client/missing.mdx"] }
        },
        null,
        2
      )}\n`
    );

    const validate = await runCli(["validate"], rootDir);
    expect(validate.exitCode).toBe(1);
    expect(validate.stdout).toContain("config.startup.preload.missing");
    expect(validate.stdout).not.toMatch(/[\p{Script=Han}]/u);

    const sessionStart = await runCli(["hook", "session-start"], rootDir);
    expect(sessionStart.exitCode).toBe(0);
    expect(sessionStart.stdout).toContain("invalid startup.preload entries");
    expect(sessionStart.stdout).toContain("valid remindSkill preference remained applied");
    expect(sessionStart.stdout).not.toContain("Operating guidance:");
    expect(sessionStart.stdout).not.toContain("startup preload begins");

    const invalidSchemaRoot = createFixture();
    writeRepoFile(
      invalidSchemaRoot,
      "llmdoc.config.json",
      `${JSON.stringify(
        {
          schema: "llmdoc.config/v0",
          startup: { remindSkill: false, preload: ["architecture.mdx"] }
        },
        null,
        2
      )}\n`
    );
    const invalidSchemaSession = await runCli(["hook", "session-start"], invalidSchemaRoot);
    expect(invalidSchemaSession.stdout).toContain("llmdoc.config.json could not be applied");
    expect(invalidSchemaSession.stdout).toContain("default skill reminder remains active");
    expect(invalidSchemaSession.stdout).toContain("Operating guidance:");
    expect(invalidSchemaSession.stdout).not.toContain("startup preload begins");
  });

  test("startup config deduplicates normalized preload aliases with a warning", async () => {
    const rootDir = createFixture();
    writeRepoFile(
      rootDir,
      "llmdoc.config.json",
      `${JSON.stringify(
        {
          schema: "llmdoc.config/v1",
          startup: { remindSkill: false, preload: ["architecture.mdx", "llmdoc/architecture.mdx"] }
        },
        null,
        2
      )}\n`
    );

    const validate = await runCli(["validate"], rootDir);
    expect(validate.exitCode).toBe(0);
    expect(validate.stdout).toContain("config.startup.preload.duplicate");

    const sessionStart = await runCli(["hook", "session-start"], rootDir);
    expect(sessionStart.stdout).not.toContain("Operating guidance:");
    expect(sessionStart.stdout).toContain("normalized duplicate startup.preload entries were ignored");
    expect(sessionStart.stdout.match(/=== llmdoc\/architecture\.mdx \[architecture\] \(startup preload\) ===/g)).toHaveLength(1);
  });

  test("startup preload has no character or token budget", async () => {
    const rootDir = createFixture();
    const marker = "UNBOUNDED_STARTUP_CONTEXT_END";
    fs.appendFileSync(
      path.join(rootDir, "llmdoc", "architecture.mdx"),
      `\n${"large startup context ".repeat(1_000)}${marker}\n`
    );
    writeRepoFile(
      rootDir,
      "llmdoc.config.json",
      `${JSON.stringify(
        { schema: "llmdoc.config/v1", startup: { remindSkill: false, preload: ["architecture.mdx"] } },
        null,
        2
      )}\n`
    );

    const validate = await runCli(["validate"], rootDir);
    expect(validate.exitCode).toBe(0);

    const sessionStart = await runCli(["hook", "session-start"], rootDir);
    expect(sessionStart.exitCode).toBe(0);
    expect(sessionStart.stdout).toContain(marker);
    expect(sessionStart.stdout).toContain("=== llmdoc startup preload complete ===");
  });

  test("llmdoc and tmp-only changes do not become unmapped update signals", async () => {
    const rootDir = createFixture();
    writeRepoFile(rootDir, "llmdoc/api-client/overview.mdx", "---\ndescription: API client 的边界与路由。\nkind: reference\n---\n\n# API Client\n");
    writeRepoFile(rootDir, ".llmdoc-tmp/records/note.md", "scratch\n");

    const status = await runCli(["status", "--json"], rootDir);
    const statusJson = JSON.parse(status.stdout) as { unmapped: { dirty: string[] } };
    expect(statusJson.unmapped.dirty).toEqual([]);

    const stop = await runCli(["hook", "stop"], rootDir);
    const stopJson = JSON.parse(stop.stdout) as { continue: boolean; systemMessage?: string };
    expect(stopJson.continue).toBe(true);
    expect(stopJson.systemMessage).toBeUndefined();
  });

  test("fingerprint follow-up commits stay quiet in lifecycle hooks", async () => {
    const rootDir = createFixture();
    fs.appendFileSync(path.join(rootDir, "llmdoc", "api-client", "retry-policy.mdx"), "\n补充一段稳定知识。\n");

    const finalize = await runCli(["--json", "commit", "--all", "-m", "docs(llmdoc): update"], rootDir);
    expect(finalize.exitCode).toBe(0);

    // fingerprint 后的 meta follow-up 会让 raw baseline 天然落后 1 commit，但它不是可执行的更新信号。
    const status = await runCli(["--json", "status"], rootDir);
    const statusJson = JSON.parse(status.stdout) as { commitsBehindHead: number; relevantCommitsBehindHead: number };
    expect(statusJson.commitsBehindHead).toBe(1);
    expect(statusJson.relevantCommitsBehindHead).toBe(0);

    const sessionStart = await runCli(["hook", "session-start"], rootDir);
    expect(sessionStart.exitCode).toBe(0);
    expect(sessionStart.stdout).toContain("documents have no actionable impacts");
    expect(sessionStart.stdout).not.toContain("behind HEAD");

    const stop = await runCli(["hook", "stop"], rootDir);
    const stopJson = JSON.parse(stop.stdout) as { continue: boolean; systemMessage?: string };
    expect(stopJson.continue).toBe(true);
    expect(stopJson.systemMessage).toBeUndefined();
  });

  test("pending reflection candidates trigger hook signals without a code delta", async () => {
    const rootDir = createFixture();
    writeRepoFile(rootDir, ".llmdoc-tmp/reflections/pending/user-correction.md", "# 用户纠正\n");
    writeRepoFile(rootDir, ".llmdoc-tmp/reflections/pending/test-failure.md", "# 测试失败\n");
    writeRepoFile(rootDir, ".llmdoc-tmp/reflections/pending/notes.txt", "not a candidate\n");

    const sessionStart = await runCli(["hook", "session-start"], rootDir);
    expect(sessionStart.exitCode).toBe(0);
    expect(sessionStart.stdout).toContain("2 pending reflection candidate(s)");

    const stop = await runCli(["hook", "stop"], rootDir);
    const stopJson = JSON.parse(stop.stdout) as { continue: boolean; systemMessage?: string };
    expect(stop.exitCode).toBe(0);
    expect(stopJson.continue).toBe(true);
    expect(stopJson.systemMessage).toContain("2 reflection candidate(s) pending");
    expect(stopJson.systemMessage).toContain("/llmdoc:update --reflection");
    expect(stopJson.systemMessage).not.toContain("user-correction.md");
    expect(stopJson.systemMessage).not.toContain("test-failure.md");
  });

  test("hooks omit reflection signals when no pending markdown candidates exist", async () => {
    const rootDir = createFixture();
    writeRepoFile(rootDir, ".llmdoc-tmp/reflections/pending/notes.txt", "not a candidate\n");

    const sessionStart = await runCli(["hook", "session-start"], rootDir);
    expect(sessionStart.stdout).not.toContain("reflection candidate");

    const stop = await runCli(["hook", "stop"], rootDir);
    expect(JSON.parse(stop.stdout)).toEqual({ continue: true });
  });

  test("prune report and upgrade inventory stay read-only and deterministic", async () => {
    const rootDir = createFixture();
    const prune = await runCli(["prune", "--report", "--json"], rootDir);
    const pruneJson = JSON.parse(prune.stdout) as {
      status: string;
      writable: boolean;
      growth: { currentDocumentCount: number };
      startupPreloads: string[];
      mergeCandidates: unknown[];
    };
    expect(pruneJson.status).toBe("dry_run");
    expect(pruneJson.writable).toBe(false);
    expect(pruneJson.growth.currentDocumentCount).toBeGreaterThan(0);
    expect(pruneJson.startupPreloads).toEqual([]);
    expect(Array.isArray(pruneJson.mergeCandidates)).toBe(true);

    writeRepoFile(
      rootDir,
      "llmdoc.config.json",
      `${JSON.stringify(
        { schema: "llmdoc.config/v1", startup: { preload: ["api-client/error-model.mdx"] } },
        null,
        2
      )}\n`
    );
    const configuredPrune = await runCli(["prune", "--report"], rootDir);
    expect(configuredPrune.stdout).toContain("startup preload references:");
    expect(configuredPrune.stdout).toContain("llmdoc/api-client/error-model.mdx");
    expect(configuredPrune.stdout).toContain("Keep llmdoc.config.json synchronized");

    const v3Upgrade = await runCli(["upgrade", "--json"], rootDir);
    const v3UpgradeJson = JSON.parse(v3Upgrade.stdout) as { status: string; requiresRecorderSemanticMigration: boolean };
    expect(v3UpgradeJson.status).toBe("no_change");
    expect(v3UpgradeJson.requiresRecorderSemanticMigration).toBe(false);

    const legacyRoot = createFixture({ broken: "legacy-v2" });
    const legacyUpgrade = await runCli(["upgrade", "--json"], legacyRoot);
    const legacyUpgradeJson = JSON.parse(legacyUpgrade.stdout) as {
      status: string;
      legacyPaths: string[];
      requiresRecorderSemanticMigration: boolean;
    };
    expect(legacyUpgradeJson.status).toBe("dry_run");
    expect(legacyUpgradeJson.legacyPaths).toContain("index.md");
    expect(legacyUpgradeJson.legacyPaths).toContain("state/sync.md");
    expect(legacyUpgradeJson.requiresRecorderSemanticMigration).toBe(true);

    const invalidV3Root = createFixture();
    writeRepoFile(invalidV3Root, "llmdoc/bad-root.mdx", "---\ndescription: bad\nkind: bogus\n---\n\n# Bad\n");
    const invalidV3Upgrade = await runCli(["upgrade", "--json"], invalidV3Root);
    const invalidV3Json = JSON.parse(invalidV3Upgrade.stdout) as { status: string };
    expect(invalidV3Json.status).toBe("dry_run");
  });

  test("installed file dependency exposes executable node_modules/.bin/llmdoc", async () => {
    const packageDir = path.resolve(__dirname, "..");
    const consumerDir = fs.mkdtempSync(path.join(process.cwd(), "llmdoc-consumer-"));
    try {
      const { spawnSync } = await import("node:child_process");
      spawnSync("npm", ["init", "-y"], { cwd: consumerDir, encoding: "utf8" });
      const packageJsonPath = path.join(consumerDir, "package.json");
      const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf8")) as {
        dependencies?: Record<string, string>;
      };
      packageJson.dependencies = {
        ...(packageJson.dependencies ?? {}),
        "@tokenroll/llmdoc": `file:${packageDir}`
      };
      fs.writeFileSync(packageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`);
      const install = spawnSync("npm", ["install"], { cwd: consumerDir, encoding: "utf8" });
      expect(install.status).toBe(0);
      const binPath = path.join(consumerDir, "node_modules", ".bin", "llmdoc");
      expect(fs.existsSync(binPath)).toBe(true);
      const mode = fs.statSync(binPath).mode & 0o111;
      expect(mode).not.toBe(0);
      const installedPackageJson = JSON.parse(fs.readFileSync(path.join(consumerDir, "node_modules", "@tokenroll/llmdoc", "package.json"), "utf8")) as {
        version: string;
      };
      expect(installedPackageJson.version).toBe(PACKAGE_VERSION);
      const result = spawnSync(binPath, ["--help"], { cwd: consumerDir, encoding: "utf8" });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("Usage: llmdoc");
      expect(result.stdout).toContain("Quick reference by purpose");
      expect(result.stdout).not.toMatch(/[\p{Script=Han}]/u);
    } finally {
      fs.rmSync(consumerDir, { recursive: true, force: true });
    }
  });

  test("json pagination omits raw items and show body appears only once", async () => {
    const rootDir = createFixture();
    const search = await runCli(["search", "重试", "--json"], rootDir);
    expect(search.stdout).not.toContain("absolutePath");
    expect(search.stdout).not.toContain("\"raw\"");
    const searchJson = JSON.parse(search.stdout) as { pagination: { totalItems: number; nextCursor: string | null } };
    expect(searchJson.pagination.totalItems).toBeGreaterThan(0);

    const show = await runCli(["--json", "show", "api-client/retry-policy.mdx"], rootDir);
    const showJson = JSON.parse(show.stdout) as { documents: Array<{ body: string }>; pagination: { returnedItems: number } };
    expect(show.stdout.match(/幂等 GET 之外的请求默认不重试/g)?.length).toBe(1);
    expect(showJson.pagination.returnedItems).toBe(1);
  });

  test("scope, kind, CodeRef, glob prefix and search cache degraded paths are enforced", async () => {
    const rootDir = createFixture();

    const badScope = await runCli(["delta", "--scope", "missing-topic"], rootDir);
    expect(badScope.exitCode).toBe(1);
    expect(badScope.stdout).toContain("Scope did not match");

    const badFingerprint = await runCli(["fingerprint", "--all", "--update", "api-client/overview.mdx"], rootDir);
    expect(badFingerprint.exitCode).toBe(1);
    expect(badFingerprint.stdout).toContain("cannot use --all and --update together");

    const badKindIndex = await runCli(["index", "--kind", "bad-kind"], rootDir);
    expect(badKindIndex.exitCode).toBe(1);
    expect(badKindIndex.stdout).toContain("Invalid kind");

    const badKindSearch = await runCli(["search", "重试", "--kind", "bad-kind"], rootDir);
    expect(badKindSearch.exitCode).toBe(1);
    expect(badKindSearch.stdout).toContain("Invalid kind");

    writeRepoFile(
      rootDir,
      "llmdoc/api-client/coderef-rules.mdx",
      `---
description: CodeRef rules.
kind: guide
code:
  paths:
    - src/*/foo.ts
---

# CodeRef Rules

\`\`\`mdx
<CodeRef symbol="fake" />
[fake](./missing.mdx)
{fake()}
\`\`\`

\`<CodeRef path="src/missing.ts" foo="x" />\`

<CodeRef symbol="dup" path="src/api/retry.ts" foo="x" />
`
    );
    const metaPath = path.join(rootDir, "llmdoc", "meta.json");
    const metaForRules = JSON.parse(fs.readFileSync(metaPath, "utf8")) as {
      schema: string;
      baseline: { revision: string; verifiedAt: string };
      documents: Record<string, { validatedRevision: string }>;
      convergence: { capturedAt: string; source: string; documentCount: number; totalEstimatedTokens: number };
    };
    metaForRules.documents["api-client/coderef-rules.mdx"] = { validatedRevision: metaForRules.baseline.revision };
    fs.writeFileSync(metaPath, `${JSON.stringify(metaForRules, null, 2)}\n`);
    writeRepoFile(rootDir, "src/team/foo.ts", "export const foo = true;\n");
    const validate = await runCli(["validate"], rootDir);
    expect(validate.exitCode).toBe(1);
    expect(validate.stdout).toContain("CodeRef contains an unknown attribute");
    expect(validate.stdout).not.toContain("Body link points to a missing document: ./missing.mdx");
    expect(validate.stdout).not.toContain("MDX/JS expressions are forbidden");
    expect(validate.stdout).not.toContain("code.paths points to a missing path: src/*/foo.ts");

    const tmpEscape = fs.mkdtempSync(path.join(rootDir, "tmp-escape-"));
    fs.symlinkSync(tmpEscape, path.join(rootDir, ".llmdoc-tmp"));
    const searchWithSymlink = await runCli(["search", "重试"], rootDir);
    expect(searchWithSymlink.exitCode).toBe(0);
    expect(searchWithSymlink.stdout).toContain("retry-policy.mdx");

    fs.rmSync(path.join(rootDir, ".llmdoc-tmp"), { force: true });
    fs.mkdirSync(path.join(rootDir, ".llmdoc-tmp", "cache"), { recursive: true });
    fs.chmodSync(path.join(rootDir, ".llmdoc-tmp"), 0o555);
    const searchReadOnly = await runCli(["search", "重试"], rootDir);
    expect(searchReadOnly.exitCode).toBe(0);
    expect(searchReadOnly.stdout).toContain("retry-policy.mdx");
  });

  test("version/help and lint surface are publishable", async () => {
    const rootDir = createFixture();
    const version = await runCli(["--version"], rootDir);
    expect(version.exitCode).toBe(0);
    expect(version.stdout.trim()).toBe(PACKAGE_VERSION);

  });

  test("all public json payloads validate through runtime output schemas", async () => {
    const rootDir = createFixture();
    const treeTopics = await runCli(["--json", "tree"], rootDir);
    expect(() => JSON.parse(treeTopics.stdout)).not.toThrow();
    const treeDocs = await runCli(["--json", "tree", "--docs"], rootDir);
    expect(() => JSON.parse(treeDocs.stdout)).not.toThrow();
    const index = await runCli(["--json", "index"], rootDir);
    expect(() => JSON.parse(index.stdout)).not.toThrow();
    const show = await runCli(["--json", "show", "api-client/overview.mdx"], rootDir);
    expect(() => JSON.parse(show.stdout)).not.toThrow();
    const search = await runCli(["--json", "search", "重试"], rootDir);
    expect(() => JSON.parse(search.stdout)).not.toThrow();
    const context = await runCli(["--json", "context", "--files", "src/api/retry.ts"], rootDir);
    expect(() => JSON.parse(context.stdout)).not.toThrow();
    const validate = await runCli(["--json", "validate"], rootDir);
    expect(() => JSON.parse(validate.stdout)).not.toThrow();
    const status = await runCli(["--json", "status"], rootDir);
    expect(() => JSON.parse(status.stdout)).not.toThrow();
    const delta = await runCli(["--json", "delta"], rootDir);
    expect(() => JSON.parse(delta.stdout)).not.toThrow();
    const fingerprint = await runCli(["--json", "fingerprint", "--update", "api-client/overview.mdx"], rootDir);
    expect(() => JSON.parse(fingerprint.stdout)).not.toThrow();
    const prune = await runCli(["--json", "prune", "--report"], rootDir);
    expect(() => JSON.parse(prune.stdout)).not.toThrow();
    const upgrade = await runCli(["--json", "upgrade"], rootDir);
    expect(() => JSON.parse(upgrade.stdout)).not.toThrow();
    const created = await runCli(["--json", "new", "fresh-topic/getting-started.mdx", "--kind", "guide"], rootDir);
    expect(() => JSON.parse(created.stdout)).not.toThrow();
    const moved = await runCli(["--json", "mv", "api-client/retry-policy.mdx", "api-client/retry-strategy.mdx"], rootDir);
    expect(() => JSON.parse(moved.stdout)).not.toThrow();
    const stop = await runCli(["hook", "stop"], rootDir);
    expect(() => JSON.parse(stop.stdout)).not.toThrow();
    const compact = await runCli(["hook", "compact"], rootDir);
    expect(() => JSON.parse(compact.stdout)).not.toThrow();
  });

  test("output schema validator rejects extra fields and wrong types", () => {
    expect(() =>
      assertOutputSchema("status", {
        baseline: null,
        head: null,
        commitsBehindHead: null,
        degradedReason: null,
        documents: { total: 1, impacted: 0, needsReview: 0, dirty: 0, extra: true },
        unmapped: { committed: [], dirty: [] },
        growth: {
          currentDocumentCount: 1,
          currentTotalEstimatedTokens: 1,
          baselineDocumentCount: 1,
          baselineTotalEstimatedTokens: 1,
          documentDelta: 0,
          tokenDelta: 0,
          exceedsGate: false
        }
      })
    ).toThrow("Internal output contract error");

    expect(() =>
      assertOutputSchema("hook", {
        continue: true,
        systemMessage: 42
      })
    ).toThrow("Internal output contract error");
  });

  test("mv stays correct when an ancestor directory is named llmdoc", async () => {
    // 回归 H1:仓库根(或祖先)目录名恰为 llmdoc 时,相对路径推导不能错位。
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "llmdoc-ancestor-"));
    const rootDir = path.join(parent, "llmdoc");
    fs.cpSync(createFixture(), rootDir, { recursive: true });

    const result = await runCli(["mv", "api-client/retry-policy.mdx", "api-client/retry-rules.mdx"], rootDir);
    expect(result.exitCode).toBe(0);

    const meta = readMeta(rootDir);
    expect(meta.documents["api-client/retry-rules.mdx"]).toBeTruthy();
    expect(meta.documents["api-client/retry-policy.mdx"]).toBeUndefined();
    const indexBody = fs.readFileSync(path.join(rootDir, "llmdoc", "api-client", "overview.mdx"), "utf8");
    expect(indexBody).toContain("retry-rules.mdx");
    expect(indexBody).not.toContain("retry-policy.mdx");

    const validated = await runCli(["validate"], rootDir);
    expect(validated.exitCode).toBe(0);
  });

  test("non-ascii paths survive git status parsing", async () => {
    // 回归 H2:中文文件名不得以八进制转义形式出现,否则与 code.paths 永不匹配。
    const rootDir = createFixture();
    writeRepoFile(rootDir, "src/api/中文模块.ts", "export const 中文 = true;\n");

    const status = await runCli(["--json", "status"], rootDir);
    const payload = JSON.parse(status.stdout) as { unmapped: { dirty: string[] } };
    expect(payload.unmapped.dirty).toContain("src/api/中文模块.ts");
    expect(payload.unmapped.dirty.some((item) => item.includes("\\"))).toBe(false);
  });

  test("dot-prefixed code.paths still map to documents", async () => {
    // 回归 H3:front matter 里写 ./src/... 不能让文档静默脱离影响面。
    const rootDir = createFixture();
    fs.writeFileSync(
      path.join(rootDir, "llmdoc", "architecture.mdx"),
      `---
description: 整体架构与关键引导。
kind: architecture
code:
  paths:
    - ./src/api/retry.ts
---

# 整体架构

`
    );

    const context = await runCli(["--json", "context", "--files", "src/api/retry.ts"], rootDir);
    const payload = JSON.parse(context.stdout) as { impacted: { path: string }[] };
    expect(payload.impacted.some((item) => item.path === "llmdoc/architecture.mdx")).toBe(true);
  });

  test("invalid global option values fail cleanly instead of crashing", async () => {
    const rootDir = createFixture();
    const result = await runCli(["tree", "--limit", "abc"], rootDir);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain("Invalid integer");
  });

  test("hooks stay silent in repositories without llmdoc", async () => {
    // 回归 M3:未启用 llmdoc 的项目不应被注入任何 hook 噪音。
    const bareDir = fs.mkdtempSync(path.join(os.tmpdir(), "llmdoc-bare-"));

    const sessionStart = await runCli(["hook", "session-start"], bareDir);
    expect(sessionStart.exitCode).toBe(0);
    expect(sessionStart.stdout).toBe("");

    const stop = await runCli(["hook", "stop"], bareDir);
    expect(stop.exitCode).toBe(0);
    expect(JSON.parse(stop.stdout)).toEqual({ continue: true });

    const compact = await runCli(["hook", "compact"], bareDir);
    expect(compact.exitCode).toBe(0);
    expect(JSON.parse(compact.stdout)).toEqual({ continue: true });

    // 回归:不得越过当前 Git 根目录，把同级名为 llmdoc 的仓库误认为知识目录。
    const workspaceParent = fs.mkdtempSync(path.join(os.tmpdir(), "llmdoc-sibling-"));
    const siblingRepository = path.join(workspaceParent, "llmdoc");
    const unrelatedRepository = path.join(workspaceParent, "website");
    fs.mkdirSync(siblingRepository);
    fs.mkdirSync(path.join(unrelatedRepository, ".git"), { recursive: true });

    const isolatedSessionStart = await runCli(["hook", "session-start"], unrelatedRepository);
    expect(isolatedSessionStart.exitCode).toBe(0);
    expect(isolatedSessionStart.stdout).toBe("");

    const enabledRepository = createFixture();
    const nestedDirectory = path.join(enabledRepository, "src", "api");
    const nestedSessionStart = await runCli(["hook", "session-start"], nestedDirectory);
    expect(nestedSessionStart.exitCode).toBe(0);
    expect(nestedSessionStart.stdout).toContain("llmdoc cold start");
  });

  test("new escapes hostile descriptions into valid front matter", async () => {
    // 回归 M10:description 含引号/冒号/替换模式时仍要产出合法 YAML。
    const rootDir = createFixture();
    const hostile = `包含 "引号": 与 $& 替换模式`;
    const created = await runCli(["new", "api-client/hostile.mdx", "--kind", "guide", "--description", hostile], rootDir);
    expect(created.exitCode).toBe(0);

    const validated = await runCli(["validate"], rootDir);
    expect(validated.exitCode).toBe(0);

    const index = await runCli(["--json", "index", "--topic", "api-client"], rootDir);
    const payload = JSON.parse(index.stdout) as { documents: { path: string; description: string }[] };
    const doc = payload.documents.find((item) => item.path === "llmdoc/api-client/hostile.mdx");
    expect(doc?.description).toBe(hostile);
  });

  // CI runner 上 server 启动 + fixture git init + 6 次请求会超默认 5s
  test("viewer server serves app shell, state, and doc detail", { timeout: 20000 }, async () => {
    const rootDir = createFixture();
    const { startViewerServer } = await import("../src/commands/serve.js");
    const server = await startViewerServer(rootDir, 0);
    try {
      const home = await fetch(`${server.url}/`);
      expect(home.status).toBe(200);
      expect(await home.text()).toContain("llmdoc viewer");

      const stateResponse = await fetch(`${server.url}/api/state`);
      expect(stateResponse.status).toBe(200);
      const state = (await stateResponse.json()) as {
        nodes: { path: string; status: string; topic: string | null }[];
        edges: { from: string; to: string; type: string }[];
        validate: { ok: boolean };
        baseline: { revision: string | null };
      };
      expect(state.validate.ok).toBe(true);
      expect(state.baseline.revision).toBeTruthy();
      expect(state.nodes.some((node) => node.path === "api-client/retry-policy.mdx")).toBe(true);
      // requires 边 + index.mdx 正文链接边都要进图
      expect(state.edges.some((edge) => edge.from === "api-client/retry-policy.mdx" && edge.to === "api-client/error-model.mdx" && edge.type === "requires")).toBe(true);
      expect(state.edges.some((edge) => edge.from === "api-client/overview.mdx" && edge.to === "api-client/retry-policy.mdx")).toBe(true);

      const docResponse = await fetch(`${server.url}/api/doc?path=${encodeURIComponent("api-client/retry-policy.mdx")}`);
      expect(docResponse.status).toBe(200);
      const doc = (await docResponse.json()) as { frontmatter: { kind: string }; body: string };
      expect(doc.frontmatter.kind).toBe("guide");
      expect(doc.body).toContain("CodeRef");

      const missing = await fetch(`${server.url}/api/doc?path=${encodeURIComponent("../../etc/passwd")}`);
      expect(missing.status).toBe(404);

      const markedAsset = await fetch(`${server.url}/assets/marked.js`);
      expect(markedAsset.status).toBe(200);
      expect((await markedAsset.text()).length).toBeGreaterThan(100);
    } finally {
      await server.close();
    }
  });

  test("init-state seeds a null-revision ledger and refuses to overwrite", async () => {
    const rootDir = createFixture();
    fs.rmSync(path.join(rootDir, "llmdoc", "meta.json"));

    const seeded = await runCli(["--json", "init-state"], rootDir);
    expect(seeded.exitCode).toBe(0);
    const payload = JSON.parse(seeded.stdout) as { status: string; documents: number; next: string };
    expect(payload.status).toBe("success");
    expect(payload.documents).toBe(4);
    const meta = readMeta(rootDir);
    expect(meta.documents["api-client/retry-policy.mdx"].validatedRevision).toBeNull();

    const refused = await runCli(["init-state"], rootDir);
    expect(refused.exitCode).toBe(1);
    expect(refused.stdout).toContain("already exists");
  });

  test("commit finalizes llmdoc writes as docs+meta commits with fingerprints", async () => {
    const rootDir = createFixture();
    fs.appendFileSync(path.join(rootDir, "llmdoc", "api-client", "retry-policy.mdx"), "\n新增一段稳定知识。\n");
    // 用户 stage 的非 llmdoc 文件不得被卷入
    writeRepoFile(rootDir, "src/unrelated.ts", "export const X = 1;\n");
    stageFile(rootDir, "src/unrelated.ts");

    const result = await runCli(["--json", "commit", "-m", "docs(llmdoc): test update"], rootDir);
    expect(result.exitCode).toBe(0);
    const payload = JSON.parse(result.stdout) as { status: string; commits: string[]; updated: string[] };
    expect(payload.status).toBe("success");
    expect(payload.commits).toHaveLength(2);
    expect(payload.updated).toEqual(["api-client/retry-policy.mdx"]);

    const { spawnSync } = await import("node:child_process");
    const staged = spawnSync("git", ["diff", "--cached", "--name-only"], { cwd: rootDir, encoding: "utf8" }).stdout;
    expect(staged).toContain("src/unrelated.ts");
    const lastTwo = spawnSync("git", ["log", "-2", "--name-only", "--pretty=%s"], { cwd: rootDir, encoding: "utf8" }).stdout;
    expect(lastTwo).toContain("refresh fingerprints");
    expect(lastTwo).not.toContain("src/unrelated.ts");

    const again = await runCli(["commit"], rootDir);
    expect(again.exitCode).toBe(0);
    expect(again.stdout).toContain("no_change");
  });

  test("commit --verified creates one meta-only commit and preserves unrelated staged files", async () => {
    const rootDir = createFixture();
    writeRepoFile(rootDir, "src/api/retry.ts", "export function isRetryable() { return false; }\n");
    commitAll(rootDir, "change retry behavior");

    const { spawnSync } = await import("node:child_process");
    const verifiedRevision = spawnSync("git", ["rev-parse", "HEAD"], { cwd: rootDir, encoding: "utf8" }).stdout.trim();
    writeRepoFile(rootDir, "src/unrelated.ts", "export const staged = true;\n");
    stageFile(rootDir, "src/unrelated.ts");

    const result = await runCli(
      ["--json", "commit", "--verified", "api-client/retry-policy.mdx"],
      rootDir
    );
    expect(result.exitCode).toBe(0);
    const payload = JSON.parse(result.stdout) as { status: string; commits: string[]; updated: string[] };
    expect(payload.status).toBe("success");
    expect(payload.commits).toHaveLength(1);
    expect(payload.updated).toEqual(["api-client/retry-policy.mdx"]);
    expect(readMeta(rootDir).documents["api-client/retry-policy.mdx"].validatedRevision).toBe(verifiedRevision);

    const committedPaths = spawnSync("git", ["show", "--pretty=", "--name-only", "HEAD"], {
      cwd: rootDir,
      encoding: "utf8"
    }).stdout.trim();
    expect(committedPaths).toBe("llmdoc/meta.json");
    const staged = spawnSync("git", ["diff", "--cached", "--name-only"], { cwd: rootDir, encoding: "utf8" }).stdout;
    expect(staged).toContain("src/unrelated.ts");

    const again = await runCli(["--json", "commit", "--verified", "llmdoc/api-client/retry-policy.mdx"], rootDir);
    expect(again.exitCode).toBe(0);
    expect(JSON.parse(again.stdout)).toEqual({ status: "no_change", commits: [], updated: [] });
  });

  test("commit fingerprints the union of changed and explicitly verified documents", async () => {
    const rootDir = createFixture();
    fs.appendFileSync(path.join(rootDir, "llmdoc", "api-client", "error-model.mdx"), "\n补充错误边界。\n");

    const result = await runCli(
      ["--json", "commit", "--verified", "api-client/retry-policy.mdx", "-m", "docs(llmdoc): union"],
      rootDir
    );
    expect(result.exitCode).toBe(0);
    const payload = JSON.parse(result.stdout) as { commits: string[]; updated: string[] };
    expect(payload.commits).toHaveLength(2);
    expect(payload.updated).toEqual(["api-client/error-model.mdx", "api-client/retry-policy.mdx"]);
    const meta = readMeta(rootDir);
    expect(meta.documents["api-client/error-model.mdx"].validatedRevision).toBe(payload.commits[0]);
    expect(meta.documents["api-client/retry-policy.mdx"].validatedRevision).toBe(payload.commits[0]);
  });

  test("commit --all can advance stale revisions with a meta-only commit and then becomes a no-op", async () => {
    const rootDir = createFixture();
    writeRepoFile(rootDir, "src/api/retry.ts", "export function isRetryable() { return false; }\n");
    commitAll(rootDir, "change retry behavior");

    const { spawnSync } = await import("node:child_process");
    const verifiedRevision = spawnSync("git", ["rev-parse", "HEAD"], { cwd: rootDir, encoding: "utf8" }).stdout.trim();
    const result = await runCli(["--json", "commit", "--all"], rootDir);
    expect(result.exitCode).toBe(0);
    const payload = JSON.parse(result.stdout) as {
      status: string;
      commits: string[];
      updated: string[];
      baselineAdvanced: boolean;
    };
    expect(payload.status).toBe("success");
    expect(payload.commits).toHaveLength(1);
    expect(payload.updated).toHaveLength(4);
    expect(payload.baselineAdvanced).toBe(true);
    const meta = readMeta(rootDir);
    expect(meta.baseline.revision).toBe(verifiedRevision);
    expect(Object.values(meta.documents).every((entry) => entry.validatedRevision === verifiedRevision)).toBe(true);

    const again = await runCli(["--json", "commit", "--all"], rootDir);
    expect(again.exitCode).toBe(0);
    expect(JSON.parse(again.stdout)).toEqual({ status: "no_change", commits: [], updated: [] });
  });

  test("commit --verified rejects conflicts and invalid paths, and preflights even an otherwise current document", async () => {
    const rootDir = createFixture();

    const conflict = await runCli(["commit", "--all", "--verified", "api-client/retry-policy.mdx"], rootDir);
    expect(conflict.exitCode).not.toBe(0);
    expect(conflict.stdout).toContain("cannot use --all and --verified together");

    const missing = await runCli(["commit", "--verified", "api-client/missing.mdx"], rootDir);
    expect(missing.exitCode).not.toBe(0);
    expect(missing.stdout).toContain("Document does not exist");

    fs.appendFileSync(path.join(rootDir, "src", "api", "retry.ts"), "// dirty change\n");
    const blocked = await runCli(["commit", "--verified", "api-client/retry-policy.mdx"], rootDir);
    expect(blocked.exitCode).not.toBe(0);
    expect(blocked.stdout).toContain("Fingerprint preflight failed");
  });

  test("llmdocignore filters unmapped noise", async () => {
    const rootDir = createFixture();
    writeRepoFile(rootDir, "data/state.sqlite3", "binary-ish\n");
    writeRepoFile(rootDir, "notes.local.md", "scratch\n");
    writeRepoFile(rootDir, ".llmdocignore", "# local runtime files\ndata/\n*.local.md\n");

    const status = await runCli(["--json", "status"], rootDir);
    const payload = JSON.parse(status.stdout) as { unmapped: { dirty: string[] } };
    expect(payload.unmapped.dirty).not.toContain("data/state.sqlite3");
    expect(payload.unmapped.dirty).not.toContain("notes.local.md");
    // .llmdocignore 本身是 untracked 的,不在忽略清单里则会出现——把它也忽略掉不是默认行为
  });

  test("commit fails closed before creating any commit when mapped source is dirty", async () => {
    const rootDir = createFixture();
    // 被 code.paths 映射的源码保持未提交,llmdoc 写集有变更 → fingerprint 预检必须在任何 commit 前拒绝
    fs.appendFileSync(path.join(rootDir, "src", "api", "retry.ts"), "// dirty change\n");
    fs.appendFileSync(path.join(rootDir, "llmdoc", "api-client", "retry-policy.mdx"), "\n新增一段。\n");

    const { spawnSync } = await import("node:child_process");
    const headBefore = spawnSync("git", ["rev-parse", "HEAD"], { cwd: rootDir, encoding: "utf8" }).stdout.trim();

    const result = await runCli(["commit", "--all", "-m", "repro: llmdoc partial commit"], rootDir);
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).toContain("no commit was created");

    const headAfter = spawnSync("git", ["rev-parse", "HEAD"], { cwd: rootDir, encoding: "utf8" }).stdout.trim();
    expect(headAfter).toBe(headBefore);
    // llmdoc 写集仍 dirty,修复源码后可直接重跑 commit
    const porcelain = spawnSync("git", ["status", "--porcelain", "--", "llmdoc"], { cwd: rootDir, encoding: "utf8" }).stdout;
    expect(porcelain.trim()).not.toBe("");

    execFileSync("git", ["restore", "--worktree", "--", "src/api/retry.ts"], { cwd: rootDir });
    const unrelated = "export const unrelated = true;\n";
    writeRepoFile(rootDir, "src/unmapped.ts", unrelated);
    const retry = await runCli(["commit", "--all", "--json", "-m", "update"], rootDir);
    expect(retry.exitCode).toBe(0);
    expect(JSON.parse(retry.stdout).commits).toHaveLength(2);
    expect(execFileSync("git", ["status", "--porcelain", "--", "src/unmapped.ts"], {
      cwd: rootDir, encoding: "utf8"
    }).trim()).toBe("?? src/unmapped.ts");
    expect(fs.readFileSync(path.join(rootDir, "src/unmapped.ts"), "utf8")).toBe(unrelated);
  });

  test("adopt registers existing mdx into meta.json losslessly and idempotently", async () => {
    const rootDir = createFixture();
    const docPath = path.join(rootDir, "llmdoc", "api-client", "adopt-repro.mdx");
    const body = "---\ndescription: 已由外部流程写好的合法文档。\nkind: reference\n---\n\n# Adopt repro\n\n正文内容。\n";
    fs.writeFileSync(docPath, body);

    const invalid = await runCli(["validate"], rootDir);
    expect(invalid.exitCode).toBe(1);
    expect(invalid.stdout).toContain("meta.entry.missing");
    expect(invalid.stdout).toContain("llmdoc adopt");

    const result = await runCli(["--json", "adopt", "api-client/adopt-repro.mdx"], rootDir);
    expect(result.exitCode).toBe(0);
    const payload = JSON.parse(result.stdout) as { adopted: string[]; alreadyRegistered: string[] };
    expect(payload.adopted).toEqual(["api-client/adopt-repro.mdx"]);
    expect(fs.readFileSync(docPath, "utf8")).toBe(body);
    const meta = readMeta(rootDir);
    expect(meta.documents["api-client/adopt-repro.mdx"].validatedRevision).toBeNull();

    const valid = await runCli(["validate"], rootDir);
    expect(valid.exitCode).toBe(0);

    const again = await runCli(["--json", "adopt", "api-client/adopt-repro.mdx"], rootDir);
    expect(again.exitCode).toBe(0);
    const againPayload = JSON.parse(again.stdout) as { adopted: string[]; alreadyRegistered: string[] };
    expect(againPayload.adopted).toEqual([]);
    expect(againPayload.alreadyRegistered).toEqual(["api-client/adopt-repro.mdx"]);

    const missing = await runCli(["adopt", "api-client/not-there.mdx"], rootDir);
    expect(missing.exitCode).toBe(1);
    expect(missing.stdout).toContain("Target does not exist");
  });

  test("status distinguishes metadata-only commits behind baseline from relevant source commits", async () => {
    const rootDir = createFixture();
    fs.appendFileSync(path.join(rootDir, "llmdoc", "api-client", "retry-policy.mdx"), "\n补充一段稳定知识。\n");
    const finalize = await runCli(["--json", "commit", "--all", "-m", "docs(llmdoc): update"], rootDir);
    expect(finalize.exitCode).toBe(0);

    // 收尾成功后 baseline 只落后自己的 meta follow-up commit,不代表知识过期
    const status = await runCli(["--json", "status"], rootDir);
    const payload = JSON.parse(status.stdout) as { commitsBehindHead: number; relevantCommitsBehindHead: number };
    expect(payload.commitsBehindHead).toBe(1);
    expect(payload.relevantCommitsBehindHead).toBe(0);

    const text = await runCli(["status"], rootDir);
    expect(text.stdout).toContain("metadata-only; knowledge clean");

    writeRepoFile(rootDir, "src/api/retry.ts", "export function isRetryable() { return false; }\n");
    commitAll(rootDir, "change source");
    const statusAfterSource = await runCli(["--json", "status"], rootDir);
    const payloadAfterSource = JSON.parse(statusAfterSource.stdout) as {
      commitsBehindHead: number;
      relevantCommitsBehindHead: number;
    };
    expect(payloadAfterSource.commitsBehindHead).toBe(2);
    expect(payloadAfterSource.relevantCommitsBehindHead).toBe(1);
  });

  test("validate warns on wikilink syntax", async () => {
    const rootDir = createFixture();
    fs.appendFileSync(path.join(rootDir, "llmdoc", "api-client", "retry-policy.mdx"), "\n另见 [[api-client/error-model]]。\n");
    const result = await runCli(["validate"], rootDir);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("link.wikilink");
  });
});
