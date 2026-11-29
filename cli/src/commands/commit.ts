import fs from "node:fs";
import { spawnSync } from "node:child_process";

import { CliError } from "../lib/errors.js";
import { findProjectRoot } from "../lib/fs.js";
import { parseGitPorcelainZ, readCommitTimestampMs, resolveCommitObjectId } from "../lib/git.js";
import { isSourceRef } from "../lib/source-id.js";
import {
  assertRevisionAdvancePreconditions,
  readWorkspaceGitState,
  updateMetaRevisions,
  writeFileAtomically,
  writeMeta
} from "../lib/state.js";
import { loadWorkspace, validateWorkspace } from "../lib/workspace.js";
import type { WorkspaceData } from "../types.js";

const VERIFIED_AT_IDEMPOTENCY_MS = 60 * 60 * 1000;

interface CommitOptions {
  cwd: string;
  message?: string;
  all?: boolean;
  verified?: string[];
  refreshConvergence?: boolean;
  convergenceSource?: "prune" | "dream";
  noVerify?: boolean;
  json?: boolean;
}

interface CommitRollbackSnapshot {
  origHead: string;
  origBranchRef: string;
  origIndexTree: string;
  metaPath: string;
  origMetaBytes: Buffer | null;
}

// llmdoc 写入的一体化收尾:validate 门控 → commit llmdoc 写集 → fingerprint → meta 单独小 commit。
// 消灭手工三步曲及其 amend 追尾陷阱;--no-verify 透传给 git(husky 等重钩子仓库)。
export function runCommit(options: CommitOptions): unknown {
  const rootDir = findProjectRoot(options.cwd);

  const preflightWorkspace = loadWorkspace(rootDir);
  for (const value of options.verified ?? []) {
    if (isSourceRef(value)) {
      throw new CliError(`External source documents (@...) are read-only and cannot be passed to commit --verified: ${value}`);
    }
  }
  const verifiedPaths = uniquePaths(
    (options.verified ?? []).map((value) => (value.startsWith("llmdoc/") ? value.slice("llmdoc/".length) : value))
  );
  if (options.all && verifiedPaths.length > 0) {
    throw new CliError("commit cannot use --all and --verified together.");
  }
  if (options.convergenceSource && !options.refreshConvergence) {
    throw new CliError("--convergence-source requires --refresh-convergence.");
  }
  if (
    options.convergenceSource &&
    options.convergenceSource !== "prune" &&
    options.convergenceSource !== "dream"
  ) {
    throw new CliError(`Invalid convergence source: ${String(options.convergenceSource)}. Expected prune or dream.`);
  }
  const refreshConvergenceSource: "prune" | "dream" | undefined = options.refreshConvergence
    ? (options.convergenceSource ?? "prune")
    : undefined;
  for (const docPath of verifiedPaths) {
    if (!preflightWorkspace.documentsByLlmdocPath.has(docPath)) {
      throw new CliError(`Document does not exist: ${docPath}`);
    }
  }

  const preflightGit = readWorkspaceGitState(preflightWorkspace);
  if (preflightGit.available && preflightGit.detached) {
    throw new CliError("Cannot run commit on a detached HEAD. Create or switch to a branch first (e.g. `git checkout -b <branch>`).", 70);
  }

  const porcelainRaw = runGitRaw(rootDir, ["status", "--porcelain=v1", "-z", "--no-renames", "--", "llmdoc"]);
  const porcelainEntries = parseGitPorcelainZ(porcelainRaw);
  const hasLlmdocChanges = porcelainEntries.length > 0;
  const changedDocPaths = uniquePaths(
    porcelainEntries
      .map((entry) => entry.path)
      .filter((filePath) => filePath.startsWith("llmdoc/") && filePath.endsWith(".mdx"))
  );
  const gitDeletedDocPaths = new Set(
    porcelainEntries
      .filter(
        (entry) =>
          (entry.indexStatus === "D" || entry.worktreeStatus === "D") &&
          entry.path.startsWith("llmdoc/") &&
          entry.path.endsWith(".mdx")
      )
      .map((entry) => entry.path.slice("llmdoc/".length))
      .filter(
        (llmdocPath) =>
          !preflightWorkspace.documentsByLlmdocPath.has(llmdocPath) &&
          !preflightWorkspace.unparsedDocPaths?.has(llmdocPath)
      )
  );

  // Build candidate validation workspace with only Git-confirmed deleted docs stripped from meta.documents
  // so prune deletions pass preflight while dangling links, requires, preload refs, or unparsed docs still fail.
  const validationWorkspace = buildCandidateValidationWorkspace(preflightWorkspace, gitDeletedDocPaths);
  const issues = validateWorkspace(validationWorkspace);
  const errors = issues.filter((issue) => issue.severity === "error");
  if (errors.length > 0) {
    throw new CliError(`Validation failed; refusing to commit:\n${errors.map((issue) => `  ${issue.code} (${issue.path})`).join("\n")}`);
  }

  if (!hasLlmdocChanges && !options.all && verifiedPaths.length === 0 && !refreshConvergenceSource) {
    return options.json ? { status: "no_change", commits: [], updated: [] } : "no_change: llmdoc/ has no changes to commit";
  }

  const existingChangedDocPaths = changedDocPaths
    .map((filePath) => filePath.slice("llmdoc/".length))
    .filter((llmdocPath) => preflightWorkspace.documentsByLlmdocPath.has(llmdocPath));
  const targetPaths = uniquePaths([...existingChangedDocPaths, ...verifiedPaths]);

  const verifyFlags = options.noVerify ? ["--no-verify"] : [];
  // 在创建任何 commit 前预检 fingerprint 的全部前置条件(git 可推进、关联源码无 dirty):
  // 预检失败时 fail-closed,工作树保持调用前状态,避免留下 docs 已提交但 meta 未刷新的半完成状态。
  try {
    assertRevisionAdvancePreconditions({
      workspace: preflightWorkspace,
      llmdocPaths: targetPaths,
      updateAll: options.all ?? false,
      refreshConvergence: Boolean(refreshConvergenceSource)
    });
  } catch (error) {
    throw new CliError(`Fingerprint preflight failed; no commit was created: ${(error as Error).message}`, 70);
  }

  if (changedDocPaths.length === 0) {
    return commitMetaOnly({
      rootDir,
      workspace: preflightWorkspace,
      verifiedPaths,
      updateAll: options.all ?? false,
      refreshConvergenceSource,
      hasLlmdocChanges,
      verifyFlags,
      json: options.json ?? false
    });
  }

  const snapshot = captureRollbackSnapshot(rootDir, preflightWorkspace.metaPath);
  let docsCommit: string | null = null;
  try {
    runGit(rootDir, ["add", "--", "llmdoc"]);
    runGit(rootDir, ["commit", ...verifyFlags, "-m", options.message ?? "docs(llmdoc): update knowledge", "--", "llmdoc"]);
    docsCommit = runGit(rootDir, ["rev-parse", "HEAD"]).trim();

    // 重新加载:提交后的 workspace 是 fingerprint 的事实基础;已删除文档的 ledger 孤儿由 updateMetaRevisions 清理。
    const workspace = loadWorkspace(rootDir);
    const existingDocPaths = changedDocPaths
      .map((filePath) => filePath.slice("llmdoc/".length))
      .filter((llmdocPath) => workspace.documentsByLlmdocPath.has(llmdocPath));
    const { meta, updatedPaths } = updateMetaRevisions({
      workspace,
      llmdocPaths: uniquePaths([...existingDocPaths, ...verifiedPaths]),
      updateAll: options.all ?? false,
      refreshConvergenceSource
    });
    writeMeta(workspace.metaPath, meta);
    runGit(rootDir, ["add", "--", "llmdoc/meta.json"]);
    runGit(rootDir, ["commit", ...verifyFlags, "-m", "chore(llmdoc): refresh fingerprints", "--", "llmdoc/meta.json"]);
    const metaCommit = runGit(rootDir, ["rev-parse", "HEAD"]).trim();

    if (options.json) {
      return {
        status: "success",
        commits: [docsCommit, metaCommit],
        updated: updatedPaths,
        baselineAdvanced: options.all ?? false,
        ...(refreshConvergenceSource ? { convergenceRefreshed: true } : {})
      };
    }
    return [
      `committed: ${docsCommit.slice(0, 7)} (docs) + ${metaCommit.slice(0, 7)} (meta)`,
      `fingerprints: ${updatedPaths.length} document(s)${options.all ? ", baseline advanced" : ""}${refreshConvergenceSource ? `, convergence refreshed (${refreshConvergenceSource})` : ""}`
    ].join("\n");
  } catch (error) {
    rollbackCommitTransaction(rootDir, snapshot, docsCommit);
    throw error;
  }
}

function commitMetaOnly(input: {
  rootDir: string;
  workspace: ReturnType<typeof loadWorkspace>;
  verifiedPaths: string[];
  updateAll: boolean;
  refreshConvergenceSource?: "prune" | "dream";
  hasLlmdocChanges: boolean;
  verifyFlags: string[];
  json: boolean;
}): unknown {
  const { rootDir, workspace, verifiedPaths, updateAll, refreshConvergenceSource, hasLlmdocChanges, verifyFlags, json } = input;
  const headRevision = runGit(rootDir, ["rev-parse", "HEAD"]).trim();
  const nowMs = Date.now();
  const requestedPaths = updateAll ? workspace.documents.map((document) => document.llmdocPath) : verifiedPaths;

  const convergenceRefreshNeeded =
    Boolean(refreshConvergenceSource) &&
    !convergenceIsCurrent(rootDir, workspace, refreshConvergenceSource!, nowMs);
  const revisionRefreshNeeded = updateAll
    ? !revisionIsCurrent(rootDir, workspace.meta!.baseline.revision, headRevision) ||
      requestedPaths.some(
        (docPath) => !documentVerificationIsCurrent(rootDir, workspace.meta!.documents[docPath], headRevision, nowMs)
      )
    : requestedPaths.some(
        (docPath) => !documentVerificationIsCurrent(rootDir, workspace.meta!.documents[docPath], headRevision, nowMs)
      );
  const refreshNeeded = convergenceRefreshNeeded || revisionRefreshNeeded;

  if (!hasLlmdocChanges && !refreshNeeded) {
    return json
      ? { status: "no_change", commits: [], updated: [] }
      : "no_change: requested fingerprints are already current";
  }

  const snapshot = captureRollbackSnapshot(rootDir, workspace.metaPath);
  try {
    let updatedPaths: string[] = [];
    if (refreshNeeded) {
      const result = updateMetaRevisions({
        workspace,
        llmdocPaths: verifiedPaths,
        updateAll,
        refreshConvergenceSource
      });
      writeMeta(workspace.metaPath, result.meta);
      updatedPaths = result.updatedPaths;
    }

    runGit(rootDir, ["add", "--", "llmdoc/meta.json"]);
    runGit(rootDir, ["commit", ...verifyFlags, "-m", "chore(llmdoc): refresh fingerprints", "--", "llmdoc/meta.json"]);
    const metaCommit = runGit(rootDir, ["rev-parse", "HEAD"]).trim();

    if (json) {
      return {
        status: "success",
        commits: [metaCommit],
        updated: updatedPaths,
        baselineAdvanced: updateAll,
        ...(refreshConvergenceSource ? { convergenceRefreshed: true } : {})
      };
    }
    return [
      `committed: ${metaCommit.slice(0, 7)} (meta)`,
      `fingerprints: ${updatedPaths.length} document(s)${updateAll ? ", baseline advanced" : ""}${refreshConvergenceSource ? `, convergence refreshed (${refreshConvergenceSource})` : ""}`
    ].join("\n");
  } catch (error) {
    rollbackCommitTransaction(rootDir, snapshot, null);
    throw error;
  }
}

function buildCandidateValidationWorkspace(
  workspace: WorkspaceData,
  gitDeletedDocPaths: ReadonlySet<string>
): WorkspaceData {
  if (!workspace.meta || gitDeletedDocPaths.size === 0) {
    return workspace;
  }
  const candidateMeta = structuredClone(workspace.meta);
  for (const deletedPath of gitDeletedDocPaths) {
    delete candidateMeta.documents[deletedPath];
  }
  return {
    ...workspace,
    meta: candidateMeta
  };
}

function captureRollbackSnapshot(rootDir: string, metaPath: string): CommitRollbackSnapshot {
  const origHead = runGit(rootDir, ["rev-parse", "HEAD"]).trim();
  const origBranchRef = runGit(rootDir, ["symbolic-ref", "HEAD"]).trim();
  const origIndexTree = runGit(rootDir, ["write-tree"]).trim();
  const origMetaBytes = fs.existsSync(metaPath) ? fs.readFileSync(metaPath) : null;
  return {
    origHead,
    origBranchRef,
    origIndexTree,
    metaPath,
    origMetaBytes
  };
}

function rollbackCommitTransaction(rootDir: string, snapshot: CommitRollbackSnapshot, docsCommit: string | null): void {
  try {
    if (snapshot.origMetaBytes !== null) {
      writeFileAtomically(snapshot.metaPath, snapshot.origMetaBytes);
    } else if (fs.existsSync(snapshot.metaPath)) {
      fs.unlinkSync(snapshot.metaPath);
    }
  } catch {
    // Best-effort restore of meta.json.
  }

  if (docsCommit) {
    spawnSync("git", ["update-ref", snapshot.origBranchRef, snapshot.origHead, docsCommit], {
      cwd: rootDir,
      encoding: "utf8"
    });
  }

  spawnSync("git", ["read-tree", snapshot.origIndexTree], {
    cwd: rootDir,
    encoding: "utf8"
  });
}

function documentVerificationIsCurrent(
  rootDir: string,
  docMeta: { validatedRevision: string | null; verifiedAt?: string } | undefined,
  headRevision: string,
  nowMs: number
): boolean {
  if (!docMeta || !revisionIsCurrent(rootDir, docMeta.validatedRevision, headRevision)) {
    return false;
  }
  if (docMeta.verifiedAt) {
    const verifiedMs = Date.parse(docMeta.verifiedAt);
    if (Number.isNaN(verifiedMs) || nowMs - verifiedMs >= VERIFIED_AT_IDEMPOTENCY_MS) {
      return false;
    }
    return true;
  }
  // Legacy ledger without verifiedAt: allow zero-diff re-verification when the commit itself is old.
  const commitMs = docMeta.validatedRevision ? readCommitTimestampMs(rootDir, docMeta.validatedRevision) : null;
  if (commitMs === null || nowMs - commitMs >= VERIFIED_AT_IDEMPOTENCY_MS) {
    return false;
  }
  return true;
}

function convergenceIsCurrent(
  rootDir: string,
  workspace: WorkspaceData,
  source: "prune" | "dream",
  nowMs: number
): boolean {
  const convergence = workspace.meta?.convergence;
  if (!convergence || convergence.source !== source) {
    return false;
  }
  const currentDocumentCount = workspace.documents.length;
  const currentTotalEstimatedTokens = workspace.documents.reduce((sum, document) => sum + document.estimatedTokens, 0);
  if (
    convergence.documentCount !== currentDocumentCount ||
    convergence.totalEstimatedTokens !== currentTotalEstimatedTokens
  ) {
    return false;
  }
  const capturedMs = Date.parse(convergence.capturedAt);
  if (Number.isNaN(capturedMs) || nowMs - capturedMs >= VERIFIED_AT_IDEMPOTENCY_MS) {
    return false;
  }
  const headFiles = runGitRaw(rootDir, ["show", "--pretty=", "--name-only", "-z", "HEAD"])
    .split("\0")
    .filter(Boolean);
  return headFiles.length > 0 && headFiles.every((filePath) => filePath === "llmdoc/meta.json");
}

// commit 自身会在 fingerprint 锚点之后创建一个只修改 meta.json 的 follow-up commit。
// 这种差异不代表知识又过期了,否则重复 commit 会无限追逐自己创建的 meta commit。
function revisionIsCurrent(rootDir: string, revision: string | null, headRevision: string): boolean {
  if (!revision) {
    return false;
  }
  const revOid = resolveCommitObjectId(rootDir, revision);
  const headOid = resolveCommitObjectId(rootDir, headRevision);
  if (!revOid || !headOid) {
    return false;
  }
  if (revOid === headOid) {
    return true;
  }
  const changedPaths = runGitRaw(rootDir, ["diff", "-z", "--name-only", `${revOid}..${headOid}`, "--"])
    .split("\0")
    .filter(Boolean);
  return changedPaths.every((filePath) => filePath === "llmdoc/meta.json");
}

function uniquePaths(paths: string[]): string[] {
  return [...new Set(paths)].sort();
}

function runGit(rootDir: string, args: string[]): string {
  return runGitRaw(rootDir, args).trim();
}

function runGitRaw(rootDir: string, args: string[]): string {
  const result = spawnSync("git", ["-c", "core.quotePath=false", ...args], { cwd: rootDir, encoding: "utf8" });
  if (result.status !== 0) {
    throw new CliError((result.stderr || result.stdout || `git ${args[0]} failed`).trim());
  }
  return result.stdout;
}
