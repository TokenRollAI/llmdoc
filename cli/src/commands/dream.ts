import fs from "node:fs";
import path from "node:path";

import {
  BORGES_MIN_DOC_TOKENS,
  BORGES_RATIO_WARNING_THRESHOLD,
  DEFAULT_DREAM_HOT_THRESHOLD,
  DEFAULT_DREAM_MIN_BLIND_SPOT_OCCURRENCES,
  DEFAULT_DREAM_MIN_UNMAPPED_PROBE_OCCURRENCES,
  DEFAULT_DREAM_STALE_DAYS,
  DEFAULT_DREAM_WINDOW_DAYS
} from "../lib/constants.js";
import { computeLocalPreloadBudget } from "../lib/config.js";
import { CliError } from "../lib/errors.js";
import { parseYamlFrontmatter } from "../lib/frontmatter.js";
import { repoPath, resolveInsideRoot } from "../lib/fs.js";
import { isGitRepository, isShallowRepository, listGitTrackedFiles, readCommitTimestampMs } from "../lib/git.js";
import { estimatePreloadTokens, estimateTokens, extractTitle } from "../lib/markdown.js";
import { getDocumentCodePaths } from "../lib/routing.js";
import { matchesCodePathPattern, searchDocuments } from "../lib/search.js";
import { computeGrowthState, isImplementationSurfacePath, loadIgnorePatterns } from "../lib/state.js";
import {
  getTelemetryPersistenceStatus,
  readRegularFileSafely,
  resolveSafeSubdirectory,
  summarizeTelemetry,
  type DocumentTelemetryStats
} from "../lib/telemetry.js";
import { loadWorkspace } from "../lib/workspace.js";
import type { WorkspaceData } from "../types.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_SOURCE_FILE_BYTES_FOR_FULL_READ = 512 * 1024;
const SAMPLE_SOURCE_BYTES_FOR_LARGE_FILE = 64 * 1024;
const BINARY_CHECK_BYTES = 8 * 1024;
const MAX_MATCHED_FILES_PER_DOC = 200;
const MAX_FALLBACK_WALK_FILES = 10_000;
const MAX_REFLECTION_FILE_BYTES = 256 * 1024;

export interface DreamOptions {
  cwd: string;
  json?: boolean;
  report?: boolean;
  check?: boolean;
  quiet?: boolean;
  windowDays?: number;
  staleDays?: number;
  hotThreshold?: number;
  nowMs?: number;
}

export interface DreamCommandResult {
  exitCode: number;
  output: unknown;
}

interface HotStaleDoc {
  path: string;
  activeReads: number;
  preloadCount: number;
  totalTouches: number;
  daysSinceValidated: number | null;
  validatedRevision: string | null;
  reason: string;
}

interface ReflectionCandidateSummary {
  path: string;
  title: string;
  trigger: string;
  confidence: string;
  createdAt: string | null;
}

interface ReflectionCluster {
  key: string;
  targetDoc: string | null;
  scope: string | null;
  count: number;
  candidates: ReflectionCandidateSummary[];
}

interface BorgesRiskDoc {
  path: string;
  docTokens: number;
  mappedSourceTokens: number;
  mappedFileCount: number;
  ratio: number;
}

export function runDream(options: DreamOptions): DreamCommandResult {
  const workspace = loadWorkspace(options.cwd);
  assertDreamInputsHealthy(workspace);

  const windowDays = options.windowDays ?? DEFAULT_DREAM_WINDOW_DAYS;
  const staleDays = options.staleDays ?? DEFAULT_DREAM_STALE_DAYS;
  const hotThreshold = options.hotThreshold ?? DEFAULT_DREAM_HOT_THRESHOLD;
  const nowMs = options.nowMs ?? Date.now();

  const telemetryStatus = getTelemetryPersistenceStatus(workspace.rootDir);
  const telemetry = summarizeTelemetry(workspace.rootDir, { windowDays, nowMs });
  const growth = computeGrowthState(workspace);
  const preloadBudget = computeLocalPreloadBudget(workspace.llmdocConfig, workspace.documentsByLlmdocPath);

  const hotStaleDocs = findHotStaleDocs(workspace, telemetry.byDocument, { staleDays, hotThreshold, nowMs });
  const reflectionClusters = scanReflectionClusters(workspace.rootDir);
  // Re-verify recurring historical blind spots (>= 2x) against current in-memory local documents
  // so one-off typos never wake Harness cron and fixed queries clear immediately.
  const searchBlindSpots = telemetry.searchBlindSpots
    .filter((spot) => {
      if (spot.occurrences < DEFAULT_DREAM_MIN_BLIND_SPOT_OCCURRENCES) {
        return false;
      }
      const probe = searchDocuments(workspace, spot.query, {
        includeSources: false,
        useCache: false
      });
      return probe.results.length === 0 || probe.mode === "cjk-bigram-fallback";
    })
    .slice(0, 20);
  const ignorePatterns = loadIgnorePatterns(workspace.rootDir);
  const unmappedProbes = telemetry.unmappedProbes
    .filter((entry) => {
      if (entry.occurrences < DEFAULT_DREAM_MIN_UNMAPPED_PROBE_OCCURRENCES) {
        return false;
      }
      if (!isImplementationSurfacePath(entry.filePath, ignorePatterns)) {
        return false;
      }
      return !workspace.documents.some((document) =>
        getDocumentCodePaths(document).some((pattern) => matchesCodePathPattern(pattern, entry.filePath))
      );
    })
    .slice(0, 20);
  const preloadRecommendations = computePreloadRecommendations(
    workspace,
    preloadBudget,
    telemetry.byDocument,
    telemetry.eventCount,
    hotThreshold
  );
  const borgesRiskDocs = findBorgesRiskDocs(workspace);

  const reasons: string[] = [];
  if (hotStaleDocs.length > 0) {
    reasons.push(`${hotStaleDocs.length} hot document(s) have not been verified in >= ${staleDays} day(s)`);
  }
  if (reflectionClusters.length > 0) {
    const pendingCount = reflectionClusters.reduce((sum, cluster) => sum + cluster.count, 0);
    reasons.push(`${pendingCount} pending reflection candidate(s) across ${reflectionClusters.length} cluster(s)`);
  }
  if (searchBlindSpots.length > 0) {
    reasons.push(
      `${searchBlindSpots.length} recurring search blind spot(s) (>= ${DEFAULT_DREAM_MIN_BLIND_SPOT_OCCURRENCES}x zero-hit or CJK bigram fallback)`
    );
  }
  if (unmappedProbes.length > 0) {
    reasons.push(
      `${unmappedProbes.length} frequently probed unmapped file(s) (>= ${DEFAULT_DREAM_MIN_UNMAPPED_PROBE_OCCURRENCES}x)`
    );
  }
  if (preloadBudget.exceedsBudget) {
    reasons.push(
      `local startup.preload totals ~${preloadBudget.totalEstimatedTokens} tokens (soft budget ${preloadBudget.budgetTokens})`
    );
  }
  if (borgesRiskDocs.length > 0) {
    reasons.push(`${borgesRiskDocs.length} document(s) show high doc-to-source token ratio`);
  }
  if (growth.exceedsGate) {
    reasons.push("document growth exceeds convergence gate");
  }

  const actionable = reasons.length > 0;
  // In --check mode (for external Harness cron), exit 0 when quiet so the harness skips LLM cost,
  // and exit 2 when actionable consolidation signals exist. Fatal local workspace/meta errors exit 1.
  const exitCode = options.check && actionable ? 2 : 0;

  const payload = {
    status: actionable ? ("actionable" as const) : ("quiet" as const),
    actionable,
    writable: false as const,
    windowDays,
    staleDays,
    hotThreshold,
    telemetryEvents: telemetry.eventCount,
    reasons,
    hotStaleDocs,
    reflectionClusters,
    searchBlindSpots,
    unmappedProbes,
    preload: {
      totalEstimatedTokens: preloadBudget.totalEstimatedTokens,
      budgetTokens: preloadBudget.budgetTokens,
      exceedsBudget: preloadBudget.exceedsBudget,
      configured: preloadBudget.documents.map((item) => `llmdoc/${item.llmdocPath}`),
      promoteCandidates: preloadRecommendations.promoteCandidates,
      demoteCandidates: preloadRecommendations.demoteCandidates
    },
    borgesRiskDocs,
    growth
  };

  if (options.json) {
    return {
      exitCode,
      output: payload
    };
  }

  if (options.check && options.quiet && !actionable) {
    return {
      exitCode: 0,
      output: ""
    };
  }

  const lines: string[] = [
    actionable
      ? `dream: actionable (${reasons.length} signal group(s); window ${windowDays}d, ${telemetry.eventCount} telemetry event(s))`
      : `dream: quiet (no actionable consolidation signals; window ${windowDays}d, ${telemetry.eventCount} telemetry event(s))`
  ];

  if (!telemetryStatus.enabled) {
    const note =
      telemetryStatus.reason === "tracked_by_git"
        ? "note: local telemetry persistence is paused because .llmdoc-tmp/telemetry/access.jsonl is tracked by Git; untrack it and ignore .llmdoc-tmp/ to re-enable."
        : "note: local telemetry persistence is paused because .llmdoc-tmp/telemetry/access.jsonl is not ignored by Git; add .llmdoc-tmp/ to .gitignore or .git/info/exclude to record access telemetry.";
    lines.push("", note);
  }

  if (reasons.length > 0) {
    lines.push("", "signals:");
    for (const reason of reasons) {
      lines.push(`  - ${reason}`);
    }
  }

  lines.push("", "hot documents due for verification:");
  if (hotStaleDocs.length === 0) {
    lines.push("  none");
  } else {
    for (const item of hotStaleDocs) {
      const age = item.daysSinceValidated === null ? "age unknown" : `${item.daysSinceValidated}d since validated`;
      lines.push(
        `  ${item.path} (active reads ${item.activeReads}, preloads ${item.preloadCount}, ${age}) — ${item.reason}`
      );
    }
  }

  lines.push("", "pending reflection clusters:");
  if (reflectionClusters.length === 0) {
    lines.push("  none");
  } else {
    for (const cluster of reflectionClusters) {
      const ownerLabel = cluster.targetDoc ?? `scope:${cluster.scope ?? "general"}`;
      lines.push(`  ${ownerLabel} (${cluster.count} candidate(s)):`);
      for (const candidate of cluster.candidates) {
        lines.push(`    - ${candidate.path} [${candidate.trigger}/${candidate.confidence}] ${candidate.title}`);
      }
    }
  }

  lines.push("", "search blind spots:");
  if (searchBlindSpots.length === 0) {
    lines.push("  none");
  } else {
    for (const spot of searchBlindSpots) {
      lines.push(
        `  "${spot.query}" (${spot.occurrences}x: ${spot.zeroHitCount} zero-hit, ${spot.bigramFallbackCount} bigram fallback)`
      );
    }
  }

  lines.push("", "frequently probed unmapped files:");
  if (unmappedProbes.length === 0) {
    lines.push("  none");
  } else {
    for (const probe of unmappedProbes) {
      lines.push(`  ${probe.filePath} (${probe.occurrences}x)`);
    }
  }

  lines.push(
    "",
    `startup preload budget: ~${preloadBudget.totalEstimatedTokens}/${preloadBudget.budgetTokens} tokens (${preloadBudget.exceedsBudget ? "above budget" : "within budget"})`
  );
  if (preloadRecommendations.promoteCandidates.length > 0) {
    lines.push("  promote candidates (advisory; does not trigger --check alone):");
    for (const item of preloadRecommendations.promoteCandidates) {
      lines.push(`    + ${item.path} (${item.showCount} shows, ~${item.estimatedTokens} tokens) — ${item.reason}`);
    }
  }
  if (preloadRecommendations.demoteCandidates.length > 0) {
    lines.push(
      preloadBudget.exceedsBudget
        ? "  demote candidates (return to progressive description/tree disclosure):"
        : "  demote candidates (advisory; return to progressive description/tree disclosure):"
    );
    for (const item of preloadRecommendations.demoteCandidates) {
      lines.push(
        `    - ${item.path} (~${item.estimatedTokens} tokens, ${item.activeReads} active reads) — ${item.reason}`
      );
    }
  }

  lines.push("", "borges abstraction ratio risks:");
  if (borgesRiskDocs.length === 0) {
    lines.push("  none");
  } else {
    for (const item of borgesRiskDocs) {
      lines.push(
        `  ${item.path} (doc ~${item.docTokens} tokens vs ${item.mappedFileCount} mapped file(s) ~${item.mappedSourceTokens} tokens, ratio ${item.ratio.toFixed(2)})`
      );
    }
  }

  return {
    exitCode,
    output: lines.join("\n")
  };
}

function assertDreamInputsHealthy(workspace: WorkspaceData): void {
  const fatalLocalIssues = [
    ...workspace.preloadIssues.filter((issue) => issue.severity === "error"),
    ...workspace.llmdocConfig.issues.filter((issue) => issue.severity === "error")
  ];
  if (fatalLocalIssues.length > 0) {
    throw new CliError(
      `dream failed due to invalid local workspace state (run \`llmdoc validate\` for details):\n${fatalLocalIssues
        .map((issue) => `  ${issue.code} (${issue.path ?? "llmdoc"}): ${issue.message}`)
        .join("\n")}`,
      1
    );
  }
  if (!workspace.meta) {
    throw new CliError(
      "dream failed because llmdoc/meta.json is missing. Run `llmdoc init-state` and `llmdoc commit --all` first.",
      1
    );
  }
}

function findHotStaleDocs(
  workspace: WorkspaceData,
  byDocument: ReadonlyMap<string, DocumentTelemetryStats>,
  options: { staleDays: number; hotThreshold: number; nowMs: number }
): HotStaleDoc[] {
  const gitAvailable = isGitRepository(workspace.rootDir);
  const shallow = gitAvailable ? isShallowRepository(workspace.rootDir) : false;
  const revisionTimestampCache = new Map<string, number | null>();
  const readRevisionTs = (revision: string): number | null => {
    if (!gitAvailable) {
      return null;
    }
    if (revisionTimestampCache.has(revision)) {
      return revisionTimestampCache.get(revision) ?? null;
    }
    const ts = readCommitTimestampMs(workspace.rootDir, revision);
    revisionTimestampCache.set(revision, ts);
    return ts;
  };

  const results: HotStaleDoc[] = [];
  for (const document of workspace.documents) {
    const stats = byDocument.get(document.llmdocPath);
    if (!stats) {
      continue;
    }
    const effectiveHeat = stats.activeReads + stats.preloadCount;
    if (effectiveHeat < options.hotThreshold) {
      continue;
    }

    const docMeta = workspace.meta?.documents[document.llmdocPath];
    const validatedRevision = docMeta?.validatedRevision ?? null;
    const explicitVerifiedMs = docMeta?.verifiedAt ? Date.parse(docMeta.verifiedAt) : Number.NaN;

    if (!Number.isNaN(explicitVerifiedMs)) {
      const daysSinceValidated = Math.max(0, Math.floor((options.nowMs - explicitVerifiedMs) / DAY_MS));
      if (daysSinceValidated >= options.staleDays) {
        results.push({
          path: `llmdoc/${document.llmdocPath}`,
          activeReads: stats.activeReads,
          preloadCount: stats.preloadCount,
          totalTouches: stats.totalTouches,
          daysSinceValidated,
          validatedRevision,
          reason: "frequently accessed document has not been verified recently even without source diff"
        });
      }
      continue;
    }

    if (!validatedRevision) {
      results.push({
        path: `llmdoc/${document.llmdocPath}`,
        activeReads: stats.activeReads,
        preloadCount: stats.preloadCount,
        totalTouches: stats.totalTouches,
        daysSinceValidated: null,
        validatedRevision: null,
        reason: "frequently accessed document has no validatedRevision anchor"
      });
      continue;
    }

    if (!gitAvailable) {
      results.push({
        path: `llmdoc/${document.llmdocPath}`,
        activeReads: stats.activeReads,
        preloadCount: stats.preloadCount,
        totalTouches: stats.totalTouches,
        daysSinceValidated: null,
        validatedRevision,
        reason: "frequently accessed document cannot compute verification age because Git is unavailable"
      });
      continue;
    }

    const commitMs = readRevisionTs(validatedRevision);
    if (commitMs === null) {
      results.push({
        path: `llmdoc/${document.llmdocPath}`,
        activeReads: stats.activeReads,
        preloadCount: stats.preloadCount,
        totalTouches: stats.totalTouches,
        daysSinceValidated: null,
        validatedRevision,
        reason: shallow
          ? "frequently accessed document points to a commit outside shallow clone history (fetch full history or re-verify with commit --verified)"
          : "frequently accessed document points to an unreachable validatedRevision"
      });
      continue;
    }

    const daysSinceValidated = Math.max(0, Math.floor((options.nowMs - commitMs) / DAY_MS));
    if (daysSinceValidated >= options.staleDays) {
      results.push({
        path: `llmdoc/${document.llmdocPath}`,
        activeReads: stats.activeReads,
        preloadCount: stats.preloadCount,
        totalTouches: stats.totalTouches,
        daysSinceValidated,
        validatedRevision,
        reason: "frequently accessed document has not been verified recently even without source diff"
      });
    }
  }

  return results.sort(
    (left, right) =>
      right.activeReads +
        right.preloadCount -
        (left.activeReads + left.preloadCount) ||
      (right.daysSinceValidated ?? Number.MAX_SAFE_INTEGER) - (left.daysSinceValidated ?? Number.MAX_SAFE_INTEGER) ||
      left.path.localeCompare(right.path)
  );
}

function scanReflectionClusters(rootDir: string): ReflectionCluster[] {
  const pendingDir = resolveSafeSubdirectory(rootDir, [".llmdoc-tmp", "reflections", "pending"], { create: false });
  if (!pendingDir) {
    return [];
  }

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(pendingDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const grouped = new Map<string, ReflectionCluster>();
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) {
      continue;
    }
    const absolutePath = path.join(pendingDir, entry.name);
    const raw = readRegularFileSafely(absolutePath, MAX_REFLECTION_FILE_BYTES);
    if (raw === null) {
      continue;
    }
    const relativePath = `.llmdoc-tmp/reflections/pending/${entry.name}`;

    let data: Record<string, unknown> = {};
    let body = raw;
    try {
      const parsed = parseYamlFrontmatter(raw);
      data = parsed.data;
      body = parsed.content;
    } catch {
      // Unparseable reflection candidate still counts as pending so it is surfaced for manual triage.
    }

    const rawMatch = typeof data.existingDocMatch === "string" ? data.existingDocMatch.trim() : "";
    const targetDoc =
      rawMatch && rawMatch.toLowerCase() !== "none"
        ? rawMatch.startsWith("llmdoc/")
          ? rawMatch
          : `llmdoc/${rawMatch}`
        : null;
    const scope = typeof data.scope === "string" && data.scope.trim() ? data.scope.trim() : null;
    const trigger = typeof data.trigger === "string" && data.trigger.trim() ? data.trigger.trim() : "unknown";
    const confidence = typeof data.confidence === "string" && data.confidence.trim() ? data.confidence.trim() : "unknown";
    const createdAt = typeof data.createdAt === "string" && data.createdAt.trim() ? data.createdAt.trim() : null;
    const extractedTitle = extractTitle(body)?.trim();
    const title = extractedTitle && extractedTitle.length > 0 ? extractedTitle : entry.name;

    const clusterKey = targetDoc ? `doc:${targetDoc}` : `scope:${(scope ?? "general").toLowerCase()}`;
    const existing = grouped.get(clusterKey);
    const summary: ReflectionCandidateSummary = {
      path: relativePath,
      title,
      trigger,
      confidence,
      createdAt
    };
    if (existing) {
      existing.count += 1;
      existing.candidates.push(summary);
    } else {
      grouped.set(clusterKey, {
        key: clusterKey,
        targetDoc,
        scope,
        count: 1,
        candidates: [summary]
      });
    }
  }

  const clusters = [...grouped.values()];
  for (const cluster of clusters) {
    cluster.candidates.sort((left, right) => left.path.localeCompare(right.path));
  }
  return clusters.sort((left, right) => right.count - left.count || left.key.localeCompare(right.key));
}

function computePreloadRecommendations(
  workspace: WorkspaceData,
  preloadBudget: ReturnType<typeof computeLocalPreloadBudget>,
  byDocument: ReadonlyMap<string, DocumentTelemetryStats>,
  telemetryEventCount: number,
  hotThreshold: number
): {
  promoteCandidates: Array<{ path: string; showCount: number; estimatedTokens: number; reason: string }>;
  demoteCandidates: Array<{ path: string; activeReads: number; estimatedTokens: number; reason: string }>;
} {
  const preloaded = new Map(preloadBudget.documents.map((item) => [item.llmdocPath, item.estimatedTokens]));
  const promoteCandidates: Array<{ path: string; showCount: number; estimatedTokens: number; reason: string }> = [];
  const demoteCandidates: Array<{ path: string; activeReads: number; estimatedTokens: number; reason: string }> = [];

  for (const document of workspace.documents) {
    const stats = byDocument.get(document.llmdocPath);
    const size = preloaded.get(document.llmdocPath);
    if (size === undefined) {
      if (!stats || stats.showCount < hotThreshold) continue;
      const estimatedTokens = estimatePreloadTokens(document.body);
      if (preloadBudget.totalEstimatedTokens + estimatedTokens <= preloadBudget.budgetTokens) {
        promoteCandidates.push({
          path: `llmdoc/${document.llmdocPath}`,
          showCount: stats.showCount,
          estimatedTokens,
          reason: "frequently fetched with show and fits within startup.preload budget"
        });
      }
      continue;
    }

    const activeReads = stats?.activeReads ?? 0;
    const summaryHits = (stats?.searchHitCount ?? 0) + (stats?.contextHitCount ?? 0);
    if (preloadBudget.exceedsBudget) {
      demoteCandidates.push({
        path: `llmdoc/${document.llmdocPath}`,
        activeReads,
        estimatedTokens: size,
        reason: "startup.preload exceeds soft budget; consider returning lower-frequency docs to description/tree disclosure"
      });
    } else if (telemetryEventCount >= 5 && activeReads === 0 && summaryHits === 0 && size >= 1200) {
      demoteCandidates.push({
        path: `llmdoc/${document.llmdocPath}`,
        activeReads,
        estimatedTokens: size,
        reason: "large preloaded doc saw no shows or summary hits in window; description/tree disclosure may suffice"
      });
    }
  }

  promoteCandidates.sort((left, right) => right.showCount - left.showCount || left.estimatedTokens - right.estimatedTokens);
  demoteCandidates.sort((left, right) => left.activeReads - right.activeReads || right.estimatedTokens - left.estimatedTokens);

  return {
    promoteCandidates: promoteCandidates.slice(0, 5),
    demoteCandidates: demoteCandidates.slice(0, 5)
  };
}

function findBorgesRiskDocs(workspace: WorkspaceData): BorgesRiskDoc[] {
  const candidateDocs = workspace.documents.filter(
    (document) => document.estimatedTokens >= BORGES_MIN_DOC_TOKENS && getDocumentCodePaths(document).length > 0
  );
  if (candidateDocs.length === 0) {
    return [];
  }

  const fileTokenCache = new Map<string, number>();
  const repoFiles = collectImplementationFiles(workspace.rootDir);
  const risks: BorgesRiskDoc[] = [];

  for (const document of candidateDocs) {
    const patterns = getDocumentCodePaths(document);
    // Because mappedSourceTokens only grows as more matched files are added, once mappedSourceTokens
    // exceeds docTokens / threshold, the ratio is guaranteed strictly below the warning threshold.
    const safeSourceTokenFloor = document.estimatedTokens / BORGES_RATIO_WARNING_THRESHOLD;
    let mappedSourceTokens = 0;
    let matchedFileCount = 0;
    let countedTextFileCount = 0;
    let provenSafe = false;
    let truncated = false;

    for (const relPath of repoFiles) {
      if (!patterns.some((pattern) => matchesCodePathPattern(pattern, relPath))) {
        continue;
      }
      matchedFileCount += 1;
      const fileTokens = readEstimatedSourceTokens(workspace.rootDir, relPath, fileTokenCache);
      if (fileTokens > 0) {
        countedTextFileCount += 1;
        mappedSourceTokens += fileTokens;
        if (mappedSourceTokens > safeSourceTokenFloor) {
          provenSafe = true;
          break;
        }
      }
      if (matchedFileCount >= MAX_MATCHED_FILES_PER_DOC) {
        truncated = true;
        break;
      }
    }

    // Never raise a Borges warning when the denominator was truncated at the file cap.
    if (provenSafe || truncated || countedTextFileCount === 0 || mappedSourceTokens <= 0) {
      continue;
    }

    const rawRatio = document.estimatedTokens / mappedSourceTokens;
    if (rawRatio >= BORGES_RATIO_WARNING_THRESHOLD) {
      risks.push({
        path: `llmdoc/${document.llmdocPath}`,
        docTokens: document.estimatedTokens,
        mappedSourceTokens,
        mappedFileCount: countedTextFileCount,
        ratio: Number(rawRatio.toFixed(2))
      });
    }
  }

  return risks.sort((left, right) => right.ratio - left.ratio || right.docTokens - left.docTokens);
}

function collectImplementationFiles(rootDir: string): string[] {
  const ignorePatterns = loadIgnorePatterns(rootDir);
  const tracked = listGitTrackedFiles(rootDir);
  if (tracked !== null) {
    return tracked.filter((rel) => isImplementationSurfacePath(rel, ignorePatterns));
  }

  // Bounded non-Git fallback.
  const files: string[] = [];
  const stack = [rootDir];

  while (stack.length > 0 && files.length < MAX_FALLBACK_WALK_FILES) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      if (entry.isDirectory()) {
        if ([".git", ".llmdoc-tmp", "node_modules", "llmdoc", "dist", "build", "coverage", ".next", "out"].includes(entry.name)) {
          continue;
        }
        stack.push(path.join(current, entry.name));
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      const absolutePath = path.join(current, entry.name);
      const rel = repoPath(rootDir, absolutePath);
      if (isImplementationSurfacePath(rel, ignorePatterns)) {
        files.push(rel);
        if (files.length >= MAX_FALLBACK_WALK_FILES) {
          break;
        }
      }
    }
  }

  return files.sort();
}

function readEstimatedSourceTokens(rootDir: string, repoRelativePath: string, cache: Map<string, number>): number {
  const cached = cache.get(repoRelativePath);
  if (cached !== undefined) {
    return cached;
  }
  let tokens = 0;
  try {
    const safePath = resolveInsideRoot(rootDir, repoRelativePath);
    const stat = fs.lstatSync(safePath);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size === 0) {
      cache.set(repoRelativePath, 0);
      return 0;
    }

    const noFollow = fs.constants.O_NOFOLLOW ?? 0;
    const fd = fs.openSync(safePath, fs.constants.O_RDONLY | noFollow);
    try {
      const probeLen = Math.min(stat.size, BINARY_CHECK_BYTES);
      const probeBuf = Buffer.alloc(probeLen);
      const probeRead = fs.readSync(fd, probeBuf, 0, probeLen, 0);
      if (probeBuf.subarray(0, probeRead).includes(0)) {
        cache.set(repoRelativePath, 0);
        return 0;
      }

      if (stat.size <= MAX_SOURCE_FILE_BYTES_FOR_FULL_READ) {
        const fullBuf = Buffer.alloc(stat.size);
        let offset = 0;
        while (offset < stat.size) {
          const read = fs.readSync(fd, fullBuf, offset, stat.size - offset, offset);
          if (read <= 0) {
            break;
          }
          offset += read;
        }
        tokens = estimateTokens(fullBuf.subarray(0, offset).toString("utf8"));
      } else {
        // Estimate character length from a UTF-8 sample so CJK and ASCII files stay on one continuous scale across the threshold.
        const sampleLen = Math.min(stat.size, SAMPLE_SOURCE_BYTES_FOR_LARGE_FILE);
        const sampleBuf = Buffer.alloc(sampleLen);
        let offset = 0;
        while (offset < sampleLen) {
          const read = fs.readSync(fd, sampleBuf, offset, sampleLen - offset, offset);
          if (read <= 0) {
            break;
          }
          offset += read;
        }
        const sampleText = sampleBuf.subarray(0, offset).toString("utf8");
        const charsPerByte = offset > 0 ? sampleText.length / offset : 1;
        const estimatedChars = Math.max(1, Math.round(stat.size * charsPerByte));
        tokens = Math.max(1, Math.ceil(estimatedChars / 4));
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    tokens = 0;
  }
  cache.set(repoRelativePath, tokens);
  return tokens;
}
