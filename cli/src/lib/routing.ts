import { normalizeRepoRelativePath, resolveInsideRoot } from "./fs.js";
import { matchesCodePathPattern } from "./search.js";
import { formatDocumentPath, isSourceRef, parseSourceDocId } from "./source-id.js";
import { sourceDocumentMatchesPath } from "./sources.js";
import type { ParsedDocument, WorkspaceData } from "../types.js";

export interface MissingPrerequisite {
  path: string;
  reason: string;
}

export interface ResolvedContextFile {
  normalized: string;
  absolutePath: string;
}

export interface ResolvedContextResult {
  localDocumentsByFile: Array<{ file: ResolvedContextFile; documents: ParsedDocument[] }>;
  localImpacted: ParsedDocument[];
  sourceImpacted: ParsedDocument[];
  impacted: ParsedDocument[];
  unmappedFiles: string[];
  prerequisites: ParsedDocument[];
  missingPrerequisites: MissingPrerequisite[];
  missingLocalPrerequisites: MissingPrerequisite[];
}

export function getDocumentCodePaths(document: ParsedDocument): string[] {
  const raw = document.frontmatter?.code?.paths;
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

export function getDocumentRequires(document: ParsedDocument): string[] {
  const raw = document.frontmatter?.relations?.requires;
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

export function resolveContextFileInput(rootDir: string, rawFile: string): ResolvedContextFile {
  const normalized = normalizeRepoRelativePath(rawFile);
  // Allow not-yet-created repo-relative paths while still blocking traversal and symlink escapes.
  const absolutePath = resolveInsideRoot(rootDir, normalized, { allowMissing: true });
  return { normalized, absolutePath };
}

export function matchLocalContextFiles(
  workspace: WorkspaceData,
  files: readonly ResolvedContextFile[]
): {
  localDocumentsByFile: Array<{ file: ResolvedContextFile; documents: ParsedDocument[] }>;
  localImpacted: ParsedDocument[];
  unmappedFiles: string[];
} {
  const localDocumentsByFile = files.map((file) => ({
    file,
    documents: workspace.documents.filter((document) =>
      getDocumentCodePaths(document).some((pattern) => matchesCodePathPattern(pattern, file.normalized))
    )
  }));
  const localImpactedPaths = new Set(
    localDocumentsByFile.flatMap(({ documents }) => documents.map((document) => document.llmdocPath))
  );
  const localImpacted = workspace.documents.filter((document) => localImpactedPaths.has(document.llmdocPath));
  // Unmapped files are strictly determined by local owners so external references never hide missing local ownership.
  const unmappedFiles = localDocumentsByFile
    .filter(({ documents }) => documents.length === 0)
    .map(({ file }) => file.normalized);

  return { localDocumentsByFile, localImpacted, unmappedFiles };
}

export function resolveContextFiles(
  workspace: WorkspaceData,
  files: readonly ResolvedContextFile[],
  options?: { includeSources?: boolean; prematchedLocal?: ReturnType<typeof matchLocalContextFiles> }
): ResolvedContextResult {
  const { localDocumentsByFile, localImpacted, unmappedFiles } =
    options?.prematchedLocal ?? matchLocalContextFiles(workspace, files);
  const includeSources = options?.includeSources ?? true;

  const sourceImpactedIds = includeSources
    ? new Set(
        files.flatMap((file) =>
          workspace.sourceDocuments
            .filter((document) => sourceDocumentMatchesPath(document, file.normalized))
            .map((document) => document.llmdocPath)
        )
      )
    : new Set<string>();
  const sourceImpacted = includeSources
    ? workspace.sourceDocuments.filter((document) => sourceImpactedIds.has(document.llmdocPath))
    : [];
  const impacted = [...localImpacted, ...sourceImpacted].sort((left, right) =>
    formatDocumentPath(left).localeCompare(formatDocumentPath(right))
  );

  const { prerequisites, missingPrerequisites, missingLocalPrerequisites } = collectRequiresClosure(workspace, impacted, {
    includeSources
  });

  return {
    localDocumentsByFile,
    localImpacted,
    sourceImpacted,
    impacted,
    unmappedFiles,
    prerequisites,
    missingPrerequisites,
    missingLocalPrerequisites
  };
}

export function collectRequiresClosure(
  workspace: WorkspaceData,
  impacted: readonly ParsedDocument[],
  options?: { includeSources?: boolean }
): {
  prerequisites: ParsedDocument[];
  missingPrerequisites: MissingPrerequisite[];
  missingLocalPrerequisites: MissingPrerequisite[];
} {
  const includeSources = options?.includeSources ?? true;
  const seen = new Set(impacted.map((document) => formatDocumentPath(document)));
  const queue = [...impacted];
  const results: ParsedDocument[] = [];
  const missingByPath = new Map<string, MissingPrerequisite>();
  const missingLocalByPath = new Map<string, MissingPrerequisite>();

  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const requirement of getDocumentRequires(current)) {
      if (isSourceRef(requirement)) {
        if (!includeSources) {
          continue;
        }
        let parsed;
        try {
          parsed = parseSourceDocId(requirement);
        } catch (error) {
          if (!missingByPath.has(requirement)) {
            missingByPath.set(requirement, { path: requirement, reason: (error as Error).message });
          }
          continue;
        }
        // Source documents may only traverse prerequisites within the same source.
        if (current.sourceName && current.sourceName !== parsed.alias) {
          continue;
        }
        if (seen.has(parsed.canonicalId)) {
          continue;
        }
        const source = workspace.sourcesByName.get(parsed.alias);
        if (!source) {
          missingByPath.set(parsed.canonicalId, {
            path: parsed.canonicalId,
            reason: `source @${parsed.alias} is not configured`
          });
          continue;
        }
        if (source.status !== "ready") {
          missingByPath.set(parsed.canonicalId, {
            path: parsed.canonicalId,
            reason: `source @${parsed.alias} is unavailable: ${source.error ?? "no local snapshot"}${source.remedy ? ` (${source.remedy})` : ""}`
          });
          continue;
        }
        const next = workspace.sourceDocumentsById.get(parsed.canonicalId);
        if (!next) {
          missingByPath.set(parsed.canonicalId, {
            path: parsed.canonicalId,
            reason: `not found in @${parsed.alias}${source.revision ? ` (${source.revision.slice(0, 7)})` : ""}`
          });
          continue;
        }
        seen.add(parsed.canonicalId);
        results.push(next);
        queue.push(next);
        continue;
      }

      // External source documents cannot require consumer local documents.
      if (current.sourceName) {
        continue;
      }

      const normalizedLocal = requirement.startsWith("llmdoc/") ? requirement.slice("llmdoc/".length) : requirement;
      const localKey = `llmdoc/${normalizedLocal}`;
      if (seen.has(localKey)) {
        continue;
      }
      const next = workspace.documentsByLlmdocPath.get(normalizedLocal);
      if (!next) {
        if (!missingLocalByPath.has(localKey)) {
          missingLocalByPath.set(localKey, {
            path: localKey,
            reason: `local prerequisite document does not exist: ${localKey}`
          });
        }
        continue;
      }
      seen.add(localKey);
      results.push(next);
      queue.push(next);
    }
  }

  return {
    prerequisites: results.sort((left, right) => formatDocumentPath(left).localeCompare(formatDocumentPath(right))),
    missingPrerequisites: [...missingByPath.values()].sort((left, right) => left.path.localeCompare(right.path)),
    missingLocalPrerequisites: [...missingLocalByPath.values()].sort((left, right) => left.path.localeCompare(right.path))
  };
}
