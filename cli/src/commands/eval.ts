import fs from "node:fs";

import { LLMDOC_PROBES_FILENAME } from "../lib/constants.js";
import { CliError } from "../lib/errors.js";
import { normalizeRepoRelativePath, resolveInsideRoot } from "../lib/fs.js";
import { resolveContextFileInput, resolveContextFiles } from "../lib/routing.js";
import { validateProbesConfig } from "../lib/schema.js";
import { searchDocuments } from "../lib/search.js";
import { formatDocumentPath, isSourceRef, parseSourceDocId } from "../lib/source-id.js";
import { loadWorkspace } from "../lib/workspace.js";
import type { ParsedDocument, WorkspaceData } from "../types.js";

export interface EvalOptions {
  cwd: string;
  file?: string;
  json?: boolean;
}

export interface EvalCommandResult {
  exitCode: number;
  output: unknown;
}

interface ConceptProbe {
  query: string;
  expectOwner: string;
  maxRank?: number;
  allowFallback?: boolean;
}

interface FileProbe {
  path: string;
  expectOwner: string;
  expectRequires?: string[];
}

interface NegativeProbe {
  path: string;
  forbidOwner: string;
}

interface ProbesFile {
  $schema?: string;
  schema: "llmdoc.probes/v1";
  concept?: ConceptProbe[];
  file?: FileProbe[];
  negative?: NegativeProbe[];
}

interface ProbeOutcome {
  kind: "concept" | "file" | "negative";
  target: string;
  expected: string;
  passed: boolean;
  actual: string;
  reason?: string;
}

export function runEval(options: EvalOptions): EvalCommandResult {
  const workspace = loadWorkspace(options.cwd);
  const relativeFile = options.file ? normalizeRepoRelativePath(options.file) : LLMDOC_PROBES_FILENAME;
  let safeFilePath: string;
  try {
    safeFilePath = resolveInsideRoot(workspace.rootDir, relativeFile, { allowMissing: true });
  } catch (error) {
    throw new CliError(`Invalid probes file path: ${(error as Error).message}`);
  }

  if (!fs.existsSync(safeFilePath)) {
    if (options.file) {
      throw new CliError(`Probes file does not exist: ${relativeFile}`);
    }
    const payload = {
      status: "no_probes" as const,
      ok: true,
      file: relativeFile,
      total: 0,
      passed: 0,
      failed: 0,
      results: [] as ProbeOutcome[]
    };
    return {
      exitCode: 0,
      output: options.json
        ? payload
        : `eval: no probes file found (${relativeFile}). Add optional declarative concept/file/negative probes to enable automated Context Floor regression checks.`
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(safeFilePath, "utf8"));
  } catch (error) {
    throw new CliError(`Failed to parse ${relativeFile}: ${(error as Error).message}`);
  }

  const schemaErrors = validateProbesConfig(parsed);
  if (schemaErrors.length > 0) {
    throw new CliError(`Invalid probes file ${relativeFile}: ${schemaErrors.join("; ")}`);
  }

  const probes = parsed as ProbesFile;
  const results: ProbeOutcome[] = [];

  for (const probe of probes.concept ?? []) {
    results.push(evaluateConceptProbe(workspace, probe));
  }
  for (const probe of probes.file ?? []) {
    results.push(evaluateFileProbe(workspace, probe));
  }
  for (const probe of probes.negative ?? []) {
    results.push(evaluateNegativeProbe(workspace, probe));
  }

  if (results.length === 0) {
    const payload = {
      status: "no_probes" as const,
      ok: true,
      file: relativeFile,
      total: 0,
      passed: 0,
      failed: 0,
      results: [] as ProbeOutcome[]
    };
    return {
      exitCode: 0,
      output: options.json
        ? payload
        : `eval: no probes defined in ${relativeFile}. Add concept, file, or negative probes before relying on automated routing checks.`
    };
  }

  const passed = results.filter((item) => item.passed).length;
  const failed = results.length - passed;
  const ok = failed === 0;

  const payload = {
    status: ok ? ("pass" as const) : ("fail" as const),
    ok,
    file: relativeFile,
    total: results.length,
    passed,
    failed,
    results
  };

  if (options.json) {
    return {
      exitCode: ok ? 0 : 1,
      output: payload
    };
  }

  const lines: string[] = [`eval: ${ok ? "pass" : "fail"} (${passed}/${results.length} probes passed; ${relativeFile})`];
  for (const item of results) {
    const marker = item.passed ? "PASS" : "FAIL";
    lines.push(`  [${marker}] (${item.kind}) ${item.target} -> expected ${item.expected}; actual ${item.actual}`);
    if (item.reason) {
      lines.push(`         reason: ${item.reason}`);
    }
  }
  return {
    exitCode: ok ? 0 : 1,
    output: lines.join("\n")
  };
}

function evaluateConceptProbe(workspace: WorkspaceData, probe: ConceptProbe): ProbeOutcome {
  const expectedId = normalizeExpectedDocId(probe.expectOwner);
  const maxRank = probe.maxRank ?? 1;
  const allowFallback = probe.allowFallback ?? false;
  const expectsExternal = isSourceRef(expectedId);

  if (expectsExternal) {
    const sourceCheck = checkExternalTargetAvailability(workspace, expectedId);
    if (!sourceCheck.ok) {
      return {
        kind: "concept",
        target: `"${probe.query}"`,
        expected: `${formatExpectedLabel(expectedId)} (rank <= ${maxRank})`,
        passed: false,
        actual: sourceCheck.actual,
        reason: sourceCheck.reason
      };
    }
  }

  // Always run cache-free against current in-memory documents; local concept probes exclude ambient external snapshots.
  const search = searchDocuments(workspace, probe.query, {
    includeSources: expectsExternal,
    useCache: false
  });
  const rankIndex = search.results.findIndex((entry) => entry.document.llmdocPath === expectedId);
  const rank = rankIndex >= 0 ? rankIndex + 1 : null;
  const topActual =
    search.results.length === 0
      ? "no results"
      : `${search.results
          .slice(0, 3)
          .map((entry, idx) => `#${idx + 1} ${formatDocLabel(entry.document)}`)
          .join(", ")} (${search.mode})`;

  if (rank === null) {
    return {
      kind: "concept",
      target: `"${probe.query}"`,
      expected: `${formatExpectedLabel(expectedId)} (rank <= ${maxRank})`,
      passed: false,
      actual: topActual,
      reason: "expected owner did not appear in search results"
    };
  }
  if (!allowFallback && search.mode === "cjk-bigram-fallback") {
    return {
      kind: "concept",
      target: `"${probe.query}"`,
      expected: `${formatExpectedLabel(expectedId)} (rank <= ${maxRank}, lexical)`,
      passed: false,
      actual: `#${rank} ${formatExpectedLabel(expectedId)} (${search.mode})`,
      reason: "search degraded to cjk-bigram-fallback"
    };
  }
  if (rank > maxRank) {
    return {
      kind: "concept",
      target: `"${probe.query}"`,
      expected: `${formatExpectedLabel(expectedId)} (rank <= ${maxRank})`,
      passed: false,
      actual: `#${rank} (${topActual})`,
      reason: `owner ranked #${rank}, exceeding maxRank ${maxRank}`
    };
  }

  return {
    kind: "concept",
    target: `"${probe.query}"`,
    expected: `${formatExpectedLabel(expectedId)} (rank <= ${maxRank})`,
    passed: true,
    actual: `#${rank} ${formatExpectedLabel(expectedId)} (${search.mode})`
  };
}

function evaluateFileProbe(workspace: WorkspaceData, probe: FileProbe): ProbeOutcome {
  let resolvedFile;
  try {
    resolvedFile = resolveContextFileInput(workspace.rootDir, probe.path);
  } catch (error) {
    return {
      kind: "file",
      target: probe.path,
      expected: probe.expectOwner,
      passed: false,
      actual: "invalid path",
      reason: (error as Error).message
    };
  }

  const expectedId = normalizeExpectedDocId(probe.expectOwner);
  const requiredExpectations = (probe.expectRequires ?? []).map(normalizeExpectedDocId);
  const expectsExternalOwner = isSourceRef(expectedId);
  const needsExternal = expectsExternalOwner || requiredExpectations.some(isSourceRef);

  if (expectsExternalOwner) {
    const sourceCheck = checkExternalTargetAvailability(workspace, expectedId);
    if (!sourceCheck.ok) {
      return {
        kind: "file",
        target: resolvedFile.normalized,
        expected: formatExpectedLabel(expectedId),
        passed: false,
        actual: sourceCheck.actual,
        reason: sourceCheck.reason
      };
    }
  }

  const context = resolveContextFiles(workspace, [resolvedFile], { includeSources: needsExternal });
  const matchedOwners = expectsExternalOwner ? context.sourceImpacted : context.localImpacted;
  const ownerIds = new Set(matchedOwners.map((document) => document.llmdocPath));
  const allMatchedSummary =
    context.impacted.length === 0 ? "unmapped" : context.impacted.map(formatDocLabel).join(", ");

  if (!ownerIds.has(expectedId)) {
    return {
      kind: "file",
      target: resolvedFile.normalized,
      expected: formatExpectedLabel(expectedId),
      passed: false,
      actual: allMatchedSummary,
      reason: expectsExternalOwner
        ? "expected external owner did not match file in context"
        : "expected local owner did not match file via code.paths"
    };
  }

  if (requiredExpectations.length > 0) {
    const resolvedPrereqIds = new Set(context.prerequisites.map((document) => document.llmdocPath));
    const impactedIds = new Set(context.impacted.map((document) => document.llmdocPath));
    const missingDetails: string[] = [];
    const missingLabels: string[] = [];

    for (const req of requiredExpectations) {
      if (resolvedPrereqIds.has(req)) {
        continue;
      }
      const reqLabel = formatExpectedLabel(req);
      missingLabels.push(reqLabel);

      if (impactedIds.has(req)) {
        missingDetails.push(`${reqLabel} matched directly as an owner rather than a prerequisite`);
        continue;
      }
      const externalMissing = context.missingPrerequisites.find((entry) => entry.path === reqLabel);
      if (externalMissing) {
        missingDetails.push(`${reqLabel} (${externalMissing.reason})`);
        continue;
      }
      const localMissing = context.missingLocalPrerequisites.find((entry) => entry.path === reqLabel);
      if (localMissing) {
        missingDetails.push(`${reqLabel} (${localMissing.reason})`);
        continue;
      }
      missingDetails.push(`${reqLabel} was not returned in resolved prerequisites`);
    }

    if (missingLabels.length > 0) {
      return {
        kind: "file",
        target: resolvedFile.normalized,
        expected: `${formatExpectedLabel(expectedId)} + requires [${requiredExpectations.map(formatExpectedLabel).join(", ")}]`,
        passed: false,
        actual: `${allMatchedSummary} (missing requires: ${missingLabels.join(", ")})`,
        reason: missingDetails.join("; ")
      };
    }
  }

  return {
    kind: "file",
    target: resolvedFile.normalized,
    expected:
      requiredExpectations.length > 0
        ? `${formatExpectedLabel(expectedId)} + requires [${requiredExpectations.map(formatExpectedLabel).join(", ")}]`
        : formatExpectedLabel(expectedId),
    passed: true,
    actual: allMatchedSummary
  };
}

function evaluateNegativeProbe(workspace: WorkspaceData, probe: NegativeProbe): ProbeOutcome {
  let resolvedFile;
  try {
    resolvedFile = resolveContextFileInput(workspace.rootDir, probe.path);
  } catch (error) {
    return {
      kind: "negative",
      target: probe.path,
      expected: `not ${probe.forbidOwner}`,
      passed: false,
      actual: "invalid path",
      reason: (error as Error).message
    };
  }

  const forbidId = normalizeExpectedDocId(probe.forbidOwner);
  const forbidsExternal = isSourceRef(forbidId);
  if (forbidsExternal) {
    const sourceCheck = checkExternalTargetAvailability(workspace, forbidId);
    if (!sourceCheck.ok) {
      return {
        kind: "negative",
        target: resolvedFile.normalized,
        expected: `not ${formatExpectedLabel(forbidId)}`,
        passed: false,
        actual: sourceCheck.actual,
        reason: sourceCheck.reason
      };
    }
  } else if (!workspace.documentsByLlmdocPath.has(forbidId)) {
    return {
      kind: "negative",
      target: resolvedFile.normalized,
      expected: `not ${formatExpectedLabel(forbidId)}`,
      passed: false,
      actual: "missing document",
      reason: `forbidOwner does not exist: ${formatExpectedLabel(forbidId)}`
    };
  }

  const context = resolveContextFiles(workspace, [resolvedFile], { includeSources: forbidsExternal });
  const candidatePool = forbidsExternal ? context.sourceImpacted : context.localImpacted;
  if (candidatePool.some((doc) => doc.llmdocPath === forbidId)) {
    return {
      kind: "negative",
      target: resolvedFile.normalized,
      expected: `not ${formatExpectedLabel(forbidId)}`,
      passed: false,
      actual: `matched ${formatExpectedLabel(forbidId)}`,
      reason: "unrelated file spuriously matched broad code.paths glob"
    };
  }

  return {
    kind: "negative",
    target: resolvedFile.normalized,
    expected: `not ${formatExpectedLabel(forbidId)}`,
    passed: true,
    actual: "not matched"
  };
}

function checkExternalTargetAvailability(
  workspace: WorkspaceData,
  externalId: string
): { ok: true } | { ok: false; actual: string; reason: string } {
  let parsed;
  try {
    parsed = parseSourceDocId(externalId);
  } catch (error) {
    return { ok: false, actual: "invalid external reference", reason: (error as Error).message };
  }
  const source = workspace.sourcesByName.get(parsed.alias);
  if (!source) {
    return {
      ok: false,
      actual: "unconfigured source",
      reason: `external source @${parsed.alias} is not configured`
    };
  }
  if (source.status !== "ready") {
    return {
      ok: false,
      actual: "source unavailable",
      reason: `external source @${parsed.alias} is unavailable: ${source.error ?? "no local snapshot"}${source.remedy ? ` (${source.remedy})` : ""}`
    };
  }
  if (!workspace.sourceDocumentsById.has(parsed.canonicalId)) {
    return {
      ok: false,
      actual: "missing external document",
      reason: `document not found in @${parsed.alias}${source.revision ? ` (${source.revision.slice(0, 7)})` : ""}: ${parsed.canonicalId}`
    };
  }
  return { ok: true };
}

function normalizeExpectedDocId(raw: string): string {
  const trimmed = raw.trim().replaceAll("\\", "/");
  if (isSourceRef(trimmed)) {
    return trimmed;
  }
  return trimmed.startsWith("llmdoc/") ? trimmed.slice("llmdoc/".length) : trimmed;
}

function formatExpectedLabel(id: string): string {
  return isSourceRef(id) ? id : `llmdoc/${id}`;
}

function formatDocLabel(document: ParsedDocument): string {
  return formatDocumentPath(document);
}
