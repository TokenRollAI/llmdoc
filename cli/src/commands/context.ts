import { loadWorkspace } from "../lib/workspace.js";
import { CliError } from "../lib/errors.js";
import { OutputOptions, ParsedDocument, WorkspaceData } from "../types.js";
import { formatPaginationSummary } from "../lib/format.js";
import { paginate, paginationMetadata } from "../lib/pagination.js";
import { estimateTokens } from "../lib/markdown.js";
import {
  getDocumentRequires,
  matchLocalContextFiles,
  resolveContextFileInput,
  resolveContextFiles
} from "../lib/routing.js";
import { formatDocumentPath, isSourceRef, parseSourceDocId } from "../lib/source-id.js";
import { ensureSourcesForRead } from "../lib/sources.js";
import { recordTelemetryEvent } from "../lib/telemetry.js";

interface ContextOptions extends OutputOptions {
  cwd: string;
  files: string[];
}

export function runContext(options: ContextOptions): unknown {
  if (options.files.length === 0) {
    throw new CliError("context requires at least one --files input.");
  }

  const workspace = loadWorkspace(options.cwd);
  const normalizedFiles = options.files.map((file) => resolveContextFileInput(workspace.rootDir, file));
  const prematchedLocal = matchLocalContextFiles(workspace, normalizedFiles);
  const { localImpacted, unmappedFiles } = prematchedLocal;

  const warnings: string[] = [];
  const warnedAliases = new Set<string>();
  const relevantGitAliases = collectRelevantGitAliases(workspace, localImpacted);
  if (relevantGitAliases.length > 0) {
    const cold = ensureSourcesForRead(workspace, relevantGitAliases);
    warnings.push(...cold.warnings);
    for (const alias of relevantGitAliases) {
      const source = workspace.sourcesByName.get(alias);
      if (source && source.status !== "ready") {
        warnedAliases.add(alias);
      }
    }
  }
  for (const source of workspace.sources) {
    if (source.kind === "git" && source.status !== "ready" && !warnedAliases.has(source.name)) {
      warnedAliases.add(source.name);
      warnings.push(
        `Source @${source.name} was not searched because it is unavailable: ${source.error ?? "no local snapshot"}.${source.remedy ? ` ${source.remedy}` : ""}`
      );
    }
  }

  const resolved = resolveContextFiles(workspace, normalizedFiles, {
    includeSources: true,
    prematchedLocal
  });
  const { sourceImpacted, impacted, prerequisites } = resolved;
  const missingPrerequisites = [...resolved.missingPrerequisites, ...resolved.missingLocalPrerequisites];
  const rows = [
    ...impacted.map((document) => ({ role: "impacted" as const, document })),
    ...prerequisites.map((document) => ({ role: "requires" as const, document }))
  ];
  const result = paginate({
    items: rows,
    estimate: (row) => estimateTokens(JSON.stringify({ role: row.role, ...toPayload(row.document) })),
    options
  });

  recordTelemetryEvent(workspace.rootDir, {
    type: "context",
    docs: result.items.filter(({ document }) => !document.sourceName).map(({ document }) => document.llmdocPath),
    unmapped: unmappedFiles
  });

  if (options.json) {
    return {
      impacted: result.items.filter((row) => row.role === "impacted").map((row) => toPayload(row.document)),
      prerequisites: result.items.filter((row) => row.role === "requires").map((row) => toPayload(row.document)),
      ...(missingPrerequisites.length > 0 ? { missingPrerequisites } : {}),
      unmappedFiles,
      ...(warnings.length > 0 ? { warnings } : {}),
      pagination: paginationMetadata(result)
    };
  }

  const impactedWord = impacted.length === 1 ? "document" : "documents";
  const prereqWord = prerequisites.length === 1 ? "prerequisite" : "prerequisites";
  const lines: string[] = [`${impacted.length} ${impactedWord} impacted, ${prerequisites.length} recommended ${prereqWord}:`];
  if (result.items.length > 0) {
    lines.push("");
    for (const row of result.items) {
      const prefix = row.role === "requires" ? "  requires -> " : "  ";
      const document = row.document;
      lines.push(`${prefix}${formatDocumentPath(document)}  [${document.frontmatter.kind}]`);
      lines.push(`    ${document.frontmatter.description}`);
    }
  }
  if (missingPrerequisites.length > 0) {
    lines.push("", `missing prerequisites: ${missingPrerequisites.length}`);
    for (const missing of missingPrerequisites) {
      lines.push(`  missing -> ${missing.path} (${missing.reason})`);
    }
  }
  if (warnings.length > 0) {
    lines.push("");
    for (const warning of warnings) {
      lines.push(`warning: ${warning}`);
    }
  }
  const hasExternalHitsWithUnmapped = sourceImpacted.length > 0 && unmappedFiles.length > 0;
  lines.push(
    "",
    hasExternalHitsWithUnmapped
      ? `unmapped files: ${unmappedFiles.length} (no local llmdoc owner)`
      : `unmapped files: ${unmappedFiles.length}`
  );
  for (const file of unmappedFiles) {
    lines.push(`  unmapped -> ${file}`);
  }
  lines.push("", ...formatPaginationSummary(result));
  return lines.join("\n");
}

function collectRelevantGitAliases(workspace: WorkspaceData, localImpacted: readonly ParsedDocument[]): string[] {
  const aliases = new Set<string>();
  for (const source of workspace.sources) {
    if (source.kind === "git" && source.status === "missing") {
      aliases.add(source.name);
    }
  }
  for (const document of localImpacted) {
    for (const req of getDocumentRequires(document)) {
      if (!isSourceRef(req)) {
        continue;
      }
      try {
        const parsed = parseSourceDocId(req);
        if (workspace.sourcesByName.get(parsed.alias)?.kind === "git") {
          aliases.add(parsed.alias);
        }
      } catch {
        continue;
      }
    }
  }
  return [...aliases];
}

function toPayload(document: ParsedDocument): object {
  return {
    path: formatDocumentPath(document),
    kind: document.frontmatter.kind,
    description: document.frontmatter.description,
    ...(document.sourceName ? { source: document.sourceName } : {})
  };
}
