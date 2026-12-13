import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { estimatePreloadTokens } from "../src/lib/markdown.js";
import { createFixture, writeRepoFile } from "./helpers.js";

describe("task context", () => {
  let root: string;
  beforeEach(() => {
    root = createFixture();
    writeRepoFile(root, ".gitignore", ".llmdoc-tmp/\n");
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function add(id: string, body: string) {
    writeRepoFile(root, "llmdoc/" + id, "---\ndescription: Policy\nkind: guide\n---\n\n" + body);
  }
  async function query(task: string, ...args: string[]) {
    const result = await runCli(["--json", "context", "--task", task, ...args], root);
    expect(result.exitCode, result.stdout).toBe(0);
    return JSON.parse(result.stdout);
  }

  it("returns complete local paragraphs with provenance, caps output, and is deterministic", async () => {
    add("fees.mdx", "# Billing\n\n## Refunds\n\nReject duplicate refunds before settling payment.\n\nApply discounts only at checkout.");
    const task = "Avoid duplicate refunds and validate checkout discounts";
    const result = await query(task);
    expect(result.passages).toHaveLength(2);
    expect(result.passages[0]).toMatchObject({ path: "llmdoc/fees.mdx", heading: "Refunds" });
    expect(await query(task)).toEqual(result);
    expect((await query(task, "--limit", "1")).passages).toEqual(result.passages.slice(0, 1));
    const text = (await runCli(["context", "--task", task], root)).stdout;
    expect(text).toContain("[llmdoc/fees.mdx — Refunds]");
    expect(text).toContain("Reject duplicate refunds before settling payment.");
    expect(estimatePreloadTokens(text)).toBeLessThanOrEqual(result.estimatedTokens);
    expect(result.estimatedTokens).toBeLessThanOrEqual(result.budget);
    expect(await query(task, "--budget", "1")).toEqual({ budget: 1, estimatedTokens: 0, passages: [] });
    expect(await query(task, "--budget=1")).toEqual({ budget: 1, estimatedTokens: 0, passages: [] });
    expect((await query(task, "--limit=1")).passages).toHaveLength(1);
  });

  it("skips oversized or fenced content and retains Chinese list conditions", async () => {
    add("rules.mdx", "# 结算\n\n重复付款和退款" + "必须复核".repeat(200) +
      "\n\n~~~\n付款退款重复 令牌\n~~~\n\n退款前检查：\n\n- 付款状态\n- 重复记录");
    const result = await query("付款 退款 重复", "--budget", "80");
    expect(result.passages).toHaveLength(1);
    expect(result.passages[0].text).toMatch(/退款前检查：[\s\S]+付款状态[\s\S]+重复记录/);
  });

  it("uses section titles and keeps references out of unclosed code fences", async () => {
    add("refund.mdx", "# Billing\n## Duplicate refunds\nRequire an independent approval.\n\n~~~js\n## Duplicate refunds\nDo not quote this.");
    const result = await query("duplicate refunds");
    expect(result.passages).toEqual([{
      review: { reasons: ["unverified"], paths: [], prerequisites: [] },
      path: "llmdoc/refund.mdx", heading: "Duplicate refunds", text: "Require an independent approval."
    }]);
  });

  it("prefers adjacent Chinese terms to isolated occurrences", async () => {
    add("a.mdx", "文档说明本地操作。");
    add("b.mdx", "本地文档支持按需检索。");
    const result = await query("本地文档", "--limit=1");
    expect(result.passages[0].path).toBe("llmdoc/b.mdx");
  });

  it("prefers literal source anchors when the paragraph also matches", async () => {
    add("alpha.mdx", "Reconcile payments before settlement.");
    writeRepoFile(root, "llmdoc/beta.mdx",
      "---\ndescription: Billing\nkind: guide\ncode:\n  paths: [src/reconcile.ts]\n---\nReconcile payments before settlement.");
    const result = await query("reconcile payments");
    expect(result.passages.map((p: {path: string}) => p.path)).toEqual(["llmdoc/beta.mdx"]);
    expect((await query("reconcile unrelated")).passages).toEqual([]);
  });

  it("falls back to no selection on weak, substring-only or repeated evidence", async () => {
    add("one.mdx", "# Cartography\n\nCatalogs contain partial references.");
    add("two.mdx", "# Cache\n\nRun with --no-cache.\n\n需要确认哪些情况可以使用。");
    for (const description of ["cat art", "catalogs catalogs", "how does the system work", "unknown zebra",
      "--no-cache --no-cache", "需要哪些情况可以处理"]) {
      expect((await query(description)).passages).toEqual([]);
    }
    const result = await runCli(["context", "--task", "unknown zebra"], root);
    expect(result.stdout).toContain("search or context --files");
  });

  it("keeps local task text out of telemetry, cache and output, and ignores mounted documents", async () => {
    add("local.mdx", "# Invoices\n\nFreeze payments before closing accounts.");
    writeRepoFile(root, "vendor/guide.mdx", "---\ndescription: billing\nkind: guide\n---\nFreeze payments secretExternal");
    writeRepoFile(root, "llmdoc.config.json", JSON.stringify({ schema: "llmdoc.config/v2", sources: { team: { path: "vendor" } } }));
    const data = await query("Freeze payments privateTaskMarker");
    expect(data.passages.map((x: { path: string }) => x.path)).toEqual(["llmdoc/local.mdx"]);
    expect(JSON.stringify(data)).not.toMatch(/secretExternal|privateTaskMarker/);
    expect(fs.existsSync(path.join(root, ".llmdoc-tmp"))).toBe(false);
  });

  it("rejects empty or oversized tasks, conflicting inputs and pagination", async () => {
    for (const args of [[], ["--task", " "], ["--task", "x".repeat(4097)], ["--task", "retry rules", "--files", "src/api/retry.ts"],
      ["--task", "retry rules", "--cursor", "x"], ["--task", "retry rules", "--cursor=x"]]) {
      expect((await runCli(["context", ...args], root)).exitCode).toBe(1);
    }
  });
});
