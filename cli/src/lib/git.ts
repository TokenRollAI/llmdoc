import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { CliError } from "./errors.js";
import { GitState } from "../types.js";

const COMMIT_OID_PATTERN = /^[0-9a-f]{40,64}$/i;

function runGit(rootDir: string, args: string[]): string {
  const result = spawnSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd: rootDir,
    encoding: "utf8"
  });

  if (result.status !== 0) {
    throw new CliError((result.stderr || result.stdout || "Git command failed").trim());
  }

  return result.stdout.trim();
}

export function gitMove(rootDir: string, fromRepoPath: string, toRepoPath: string): void {
  runGit(rootDir, ["mv", "--", fromRepoPath, toRepoPath]);
}

export function gitRestorePaths(rootDir: string, repoRelativePaths: string[]): void {
  runGit(rootDir, ["reset", "--quiet", "--", ...repoRelativePaths]);
  runGit(rootDir, ["checkout", "--quiet", "--", ...repoRelativePaths]);
}

export function resolveCommitObjectId(rootDir: string, revision: string): string | null {
  if (!revision || revision.startsWith("-") || /[\s\0]/.test(revision)) {
    return null;
  }
  const resolved = runGitSafe(rootDir, ["rev-parse", "--verify", "--end-of-options", `${revision}^{commit}`]);
  if (!resolved || !COMMIT_OID_PATTERN.test(resolved)) {
    return null;
  }
  return resolved.toLowerCase();
}

export function gitCommitExists(rootDir: string, revision: string): boolean {
  return resolveCommitObjectId(rootDir, revision) !== null;
}

export function readCommitTimestampMs(rootDir: string, revision: string): number | null {
  const oid = resolveCommitObjectId(rootDir, revision);
  if (!oid) {
    return null;
  }
  const output = runGitSafe(rootDir, ["show", "-s", "--format=%ct", oid, "--"]);
  if (!output) {
    return null;
  }
  const seconds = Number.parseInt(output, 10);
  return Number.isFinite(seconds) ? seconds * 1000 : null;
}

export function isGitRepository(rootDir: string): boolean {
  const result = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], {
    cwd: rootDir,
    encoding: "utf8"
  });
  return result.status === 0 && result.stdout.trim() === "true";
}

export function isGitFileTracked(rootDir: string, repoRelativePath: string): boolean {
  const result = spawnSync("git", ["ls-files", "--error-unmatch", "--", repoRelativePath], {
    cwd: rootDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"]
  });
  return result.status === 0;
}

export function isGitPathIgnored(rootDir: string, repoRelativePath: string): boolean {
  const result = spawnSync("git", ["check-ignore", "-q", "--", repoRelativePath], {
    cwd: rootDir,
    encoding: "utf8",
    stdio: ["ignore", "ignore", "ignore"]
  });
  return result.status === 0;
}

export function listGitTrackedFiles(rootDir: string): string[] | null {
  if (!isGitRepository(rootDir)) {
    return null;
  }
  const raw = runGitSafeRaw(rootDir, ["ls-files", "-z"]);
  if (raw === null) {
    return null;
  }
  return raw.split("\0").filter(Boolean).sort();
}

export interface GitPorcelainEntry {
  indexStatus: string;
  worktreeStatus: string;
  path: string;
}

export function parseGitPorcelainZ(raw: string): GitPorcelainEntry[] {
  const entries: GitPorcelainEntry[] = [];
  const tokens = raw.split("\0");
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token || token.length < 4 || token[2] !== " ") {
      continue;
    }
    const indexStatus = token[0]!;
    const worktreeStatus = token[1]!;
    const entryPath = token.slice(3);
    entries.push({
      indexStatus,
      worktreeStatus,
      path: entryPath
    });
    // In porcelain v1 -z, R/C entries emit a second NUL-terminated source path; skip it safely if present.
    if (indexStatus === "R" || indexStatus === "C" || worktreeStatus === "R" || worktreeStatus === "C") {
      index += 1;
    }
  }
  return entries;
}

export function listGitDeletedLlmdocPaths(rootDir: string): Set<string> {
  if (!isGitRepository(rootDir)) {
    return new Set();
  }
  const raw = runGitSafeRaw(rootDir, ["status", "--porcelain=v1", "-z", "--no-renames", "--", "llmdoc"]);
  if (!raw) {
    return new Set();
  }
  const deleted = new Set<string>();
  for (const entry of parseGitPorcelainZ(raw)) {
    if (
      (entry.indexStatus === "D" || entry.worktreeStatus === "D") &&
      entry.path.startsWith("llmdoc/") &&
      entry.path.endsWith(".mdx")
    ) {
      deleted.add(entry.path.slice("llmdoc/".length));
    }
  }
  return deleted;
}

export function isUnbornHead(rootDir: string): boolean {
  if (!isGitRepository(rootDir) || runGitSafe(rootDir, ["rev-parse", "--verify", "HEAD"]) !== null) {
    return false;
  }
  return runGitSafe(rootDir, ["symbolic-ref", "--quiet", "HEAD"]) !== null;
}

// shallow clone(CI 常态)里历史 commit 不可达,revision 校验需要据此降级而不是误报陈旧。
export function isShallowRepository(rootDir: string): boolean {
  return runGitSafe(rootDir, ["rev-parse", "--is-shallow-repository"]) === "true";
}

export function readGitState(rootDir: string, baselineRevision: string | null): GitState {
  if (!isGitRepository(rootDir)) {
    return {
      available: false,
      headRevision: null,
      detached: false,
      inProgressOperation: null,
      baselineBehindHead: null,
      committedChangedPaths: [],
      stagedPaths: [],
      unstagedPaths: [],
      untrackedPaths: [],
      degradedReason: "The current directory is not a Git repository; state diagnostics are unavailable."
    };
  }

  const headRevision = runGitSafe(rootDir, ["rev-parse", "--verify", "HEAD"]);
  const detached = runGitSafe(rootDir, ["symbolic-ref", "--quiet", "--short", "HEAD"]) === null;
  const inProgressOperation = detectInProgressOperation(rootDir);
  const stagedPaths = readNulPathList(rootDir, ["diff", "-z", "--name-only", "--no-renames", "--cached"]);
  const unstagedPaths = readNulPathList(rootDir, ["diff", "-z", "--name-only", "--no-renames"]);
  const untrackedPaths = readNulPathList(rootDir, ["ls-files", "-z", "--others", "--exclude-standard"]);
  const baselineOid = baselineRevision ? resolveCommitObjectId(rootDir, baselineRevision) : null;
  const headOid = headRevision ? resolveCommitObjectId(rootDir, headRevision) : null;
  const committedChangedPaths =
    baselineOid && headOid
      ? readNulPathList(rootDir, ["diff", "-z", "--name-only", "--no-renames", `${baselineOid}..${headOid}`, "--"])
      : [];
  const baselineBehindHead = baselineOid && headOid ? readBehindCount(rootDir, baselineOid, headOid) : null;

  let degradedReason: string | null = null;
  if (!headRevision) {
    degradedReason = isUnbornHead(rootDir) ? "HEAD has no commit (the current branch is unborn)." : "Unable to resolve the HEAD commit.";
  } else if (!stagedPaths || !unstagedPaths || !untrackedPaths || !committedChangedPaths) {
    degradedReason = "Git could not list changed paths.";
  } else if (baselineRevision && !baselineOid) {
    degradedReason = `baseline.revision does not exist in current Git history: ${baselineRevision}`;
  }

  return {
    available: true,
    headRevision,
    detached,
    inProgressOperation,
    baselineBehindHead,
    committedChangedPaths: committedChangedPaths ?? [],
    workingTreeUnavailable: !stagedPaths || !unstagedPaths || !untrackedPaths,
    stagedPaths: stagedPaths ?? [],
    unstagedPaths: unstagedPaths ?? [],
    untrackedPaths: untrackedPaths ?? [],
    degradedReason
  };
}

export function readChangedPathsSince(rootDir: string, revision: string, headRevision: string): string[] | null {
  const revOid = resolveCommitObjectId(rootDir, revision);
  const headOid = resolveCommitObjectId(rootDir, headRevision);
  if (!revOid || !headOid) {
    return null;
  }
  return readNulPathList(rootDir, ["diff", "-z", "--name-only", "--no-renames", `${revOid}..${headOid}`, "--"]);
}

// 逐 commit 列出 baseline..HEAD 中每个提交触碰的路径,供"有效源码落后"计数:
// \x01 前缀作 commit 分隔哨兵,避免 40 位 hex 路径名的歧义;merge commit 默认不列文件,视为无自身变更。
export function readCommitsWithChangedPathsSince(
  rootDir: string,
  revision: string,
  headRevision: string
): Array<{ revision: string; paths: string[] }> | null {
  const revOid = resolveCommitObjectId(rootDir, revision);
  const headOid = resolveCommitObjectId(rootDir, headRevision);
  if (!revOid || !headOid) {
    return null;
  }
  const output = runGitSafeRaw(rootDir, [
    "log",
    "-z",
    "--format=%x01%H",
    "--name-only",
    "--no-renames",
    `${revOid}..${headOid}`,
    "--"
  ]);
  if (output === null) {
    return null;
  }
  const commits: Array<{ revision: string; paths: string[] }> = [];
  let awaitingFirstPath = false;
  for (const segment of output.split("\0")) {
    if (!segment) {
      continue;
    }
    if (segment.startsWith("\u0001")) {
      commits.push({ revision: segment.slice(1).trim(), paths: [] });
      awaitingFirstPath = true;
    } else if (commits.length > 0) {
      // git log -z places a single newline separator between the commit format chunk and the first --name-only path.
      const filePath = awaitingFirstPath && segment.startsWith("\n") ? segment.slice(1) : segment;
      awaitingFirstPath = false;
      if (filePath) {
        commits[commits.length - 1]!.paths.push(filePath);
      }
    }
  }
  return commits;
}

export function canAdvanceRevisions(gitState: GitState): { ok: true } | { ok: false; reason: string } {
  if (!gitState.available || !gitState.headRevision || gitState.workingTreeUnavailable) {
    return { ok: false, reason: gitState.degradedReason ?? "Git state is unavailable." };
  }
  if (gitState.inProgressOperation) {
    return { ok: false, reason: `${gitState.inProgressOperation} is in progress; revisions cannot advance.` };
  }
  return { ok: true };
}

function runGitSafe(rootDir: string, args: string[]): string | null {
  const raw = runGitSafeRaw(rootDir, args);
  return raw === null ? null : raw.trim();
}

function runGitSafeRaw(rootDir: string, args: string[]): string | null {
  const result = spawnSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd: rootDir,
    encoding: "utf8"
  });
  if (result.status !== 0 || result.error) {
    return null;
  }
  return result.stdout;
}

function readNulPathList(rootDir: string, args: string[]): string[] | null {
  const output = runGitSafeRaw(rootDir, args);
  return output === null ? null : output.split("\0").filter(Boolean);
}

function readBehindCount(rootDir: string, baselineOid: string, headOid: string): number | null {
  const output = runGitSafe(rootDir, ["rev-list", "--count", `${baselineOid}..${headOid}`, "--"]);
  if (!output) {
    return null;
  }
  const count = Number.parseInt(output, 10);
  return Number.isNaN(count) ? null : count;
}

function detectInProgressOperation(rootDir: string): "merge" | "rebase" | "cherry-pick" | null {
  const gitDir = runGitSafe(rootDir, ["rev-parse", "--git-dir"]);
  if (!gitDir) {
    return null;
  }
  const resolvedGitDir = path.resolve(rootDir, gitDir);
  if (fs.existsSync(path.join(resolvedGitDir, "rebase-merge")) || fs.existsSync(path.join(resolvedGitDir, "rebase-apply"))) {
    return "rebase";
  }
  if (fs.existsSync(path.join(resolvedGitDir, "MERGE_HEAD"))) {
    return "merge";
  }
  if (fs.existsSync(path.join(resolvedGitDir, "CHERRY_PICK_HEAD"))) {
    return "cherry-pick";
  }
  return null;
}

// Reject moving refs and arbitrary ledger revision syntax on reads.
export function isEvidenceRevision(revision: string): boolean {
  return /^[0-9a-f]{4,64}$/i.test(revision);
}

// Read paths need only the working tree and one diff per distinct ledger
// revision. Never fetch missing objects or mistake a failed Git call for [].
export function readEvidencePaths(rootDir: string, revisions: Set<string>, deadline: number) {
  const query = (args: string[]): string | null => {
    const timeout = Math.ceil(deadline - performance.now());
    if (timeout <= 0) return null;
    const result = spawnSync("git", args, {
      cwd: rootDir,
      encoding: "utf8",
      timeout,
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
      stdio: ["ignore", "pipe", "ignore"]
    });
    return result.status === 0 && !result.error ? result.stdout : null;
  };
  const committed = new Map<string, string[]>();
  if (!fs.existsSync(path.join(rootDir, ".git"))) return { dirty: null, committed };
  const status = query(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"]);
  const dirty = status === null ? null : parseGitPorcelainZ(status).map(entry => entry.path);
  // The common case has a single anchor. Resolve HEAD within diff itself.
  const head = revisions.size > 1 ? query(["rev-parse", "--verify", "HEAD"])?.trim() : "HEAD";
  if (head) {
    for (const revision of revisions) {
      if (!isEvidenceRevision(revision)) continue;
      if (revision === head) {
        committed.set(revision, []);
        continue;
      }
      const diff = query(["diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", `${revision}^{commit}..${head}`, "--"]);
      if (diff !== null) committed.set(revision, diff.split("\0").filter(Boolean));
    }
  }
  return { dirty, committed };
}
