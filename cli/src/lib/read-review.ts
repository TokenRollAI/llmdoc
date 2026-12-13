import { isEvidenceRevision, readEvidencePaths } from "./git.js";
import { getDocumentRequires } from "./routing.js";
import { isSourceRef } from "./source-id.js";
import { documentMatchesPath, isImplementationSurfacePath, loadIgnorePatterns, REVISION_UNAVAILABLE, type DeltaState } from "./state.js";
import type { ParsedDocument, WorkspaceData } from "../types.js";

type Reason = "dirty" | "committed" | "unverified" | "unknown" | "prerequisite";
export interface ReadReview {
  reasons: Reason[];
  paths: string[];
  prerequisites: string[];
}

const labels: Record<Reason, string> = {
  dirty: "uncommitted code",
  committed: "code changed since verification",
  unverified: "no verified revision",
  unknown: "Git evidence unavailable",
  prerequisite: "check prerequisite"
};

export function formatReview(review: ReadReview): string {
  const targets = [...review.paths, ...review.prerequisites].map(p => JSON.stringify(p)).join(", ");
  const hint = review.paths.length === 3 || review.prerequisites.length === 3 ? " (sample, see delta)" : "";
  return `Review before use: ${review.reasons.map(reason => labels[reason]).join(", ")}${targets ? " — " + targets : ""}${hint}`;
}

// Only report evidence of risk. Silence is never a claim of semantic validity.
// SessionStart can reuse its existing delta instead of running Git a second time.
export function readReviews(workspace: WorkspaceData, documents: ParsedDocument[], delta?: DeltaState) {
  const result = new Map<string, ReadReview>();
  const selected = new Set(documents.filter(doc => !doc.sourceName));
  if (!selected.size) return result;
  const relevant = new Set(selected);
  const requires = (doc: ParsedDocument) => getDocumentRequires(doc).filter(id => !isSourceRef(id));
  for (const doc of selected) {
    for (const id of requires(doc)) {
      const dependency = workspace.documentsByLlmdocPath.get(id);
      if (dependency) relevant.add(dependency);
    }
  }
  const revision = (doc: ParsedDocument) => workspace.meta?.documents[doc.llmdocPath]?.validatedRevision;
  const direct = new Map<string, ReadReview>();
  try {
    const deadline = performance.now() + 500;
    const snapshot = delta ? undefined : readEvidencePaths(workspace.rootDir,
      new Set([...relevant].map(revision).filter((id): id is string => !!id)), deadline);
    const ignored = snapshot ? loadIgnorePatterns(workspace.rootDir) : [];
    const sample = (doc: ParsedDocument, files?: string[] | null) => {
      if (!files) return undefined;
      const paths: string[] = [];
      for (const file of files) {
        if (performance.now() >= deadline) return undefined;
        if (isImplementationSurfacePath(file, ignored) && documentMatchesPath(doc, file)) paths.push(file);
        if (paths.length === 3) break;
      }
      return paths;
    };
    const impacts = new Map(delta?.impacts.map(item => [item.document.llmdocPath, item]));
    for (const doc of relevant) {
      const anchor = revision(doc);
      const impact = impacts.get(doc.llmdocPath);
      const dirty = snapshot ? sample(doc, snapshot.dirty) : impact?.dirtyPaths ?? [];
      const changed = snapshot && anchor
        ? sample(doc, snapshot.committed.get(anchor))
        : impact?.changedCommittedPaths ?? [];
      const reasons: Reason[] = [];
      if (dirty?.length) reasons.push("dirty");
      if (changed?.length) reasons.push("committed");
      if (!anchor) reasons.push("unverified");
      const unavailable = delta && (!delta.git.headRevision || delta.git.workingTreeUnavailable ||
        (anchor && (!isEvidenceRevision(anchor) || impact?.needsReviewBecauseOf.includes(REVISION_UNAVAILABLE))));
      if (dirty == null || changed == null || unavailable) reasons.push("unknown");
      if (reasons.length) {
        const paths = [...new Set([...(dirty ?? []), ...(changed ?? [])])].slice(0, 3);
        direct.set(doc.llmdocPath, { reasons, paths, prerequisites: [] });
      }
    }
  } catch {
    for (const doc of selected) result.set(doc.llmdocPath, { reasons: ["unknown"], paths: [], prerequisites: [] });
    return result;
  }

  // One reverse requires hop, just as in delta. Do not propagate recursively
  // or attribute a dependency's code changes to the reader's own mapping.
  for (const doc of selected) {
    const review = direct.get(doc.llmdocPath);
    const prerequisites = requires(doc)
      .filter(id => !workspace.documentsByLlmdocPath.has(id) || direct.has(id))
      .slice(0, 3).map(id => `llmdoc/${id}`);
    if (review || prerequisites.length) {
      const reasons = review?.reasons.slice() ?? [];
      if (prerequisites.length) reasons.push("prerequisite");
      result.set(doc.llmdocPath, { reasons, paths: review?.paths ?? [], prerequisites });
    }
  }
  return result;
}
