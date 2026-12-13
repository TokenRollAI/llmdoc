import { paginate, paginationMetadata } from "../lib/pagination.js";
import { loadWorkspace } from "../lib/workspace.js";
import { CliError } from "../lib/errors.js";
import { OutputOptions, ParsedDocument } from "../types.js";
import { DEFAULT_SHOW_BUDGET } from "../lib/constants.js";
import { formatPaginationSummary } from "../lib/format.js";
import { estimateTokens } from "../lib/markdown.js";
import { formatDocumentPath, isSourceRef, parseSourceDocId } from "../lib/source-id.js";
import { ensureSourcesForRead } from "../lib/sources.js";
import { formatReview, readReviews, type ReadReview } from "../lib/read-review.js";
import { recordTelemetryEvent } from "../lib/telemetry.js";

interface ShowOptions extends OutputOptions {
  cwd: string;
  paths: string[];
}

export function runShow(options: ShowOptions): unknown {
  const workspace = loadWorkspace(options.cwd);
  const requestedSourceAliases = new Set<string>();
  const parsedRequests = options.paths.map((rawPath) => {
    if (isSourceRef(rawPath)) {
      const parsed = parseSourceDocId(rawPath);
      if (!workspace.sourcesByName.has(parsed.alias)) {
        throw new CliError(`Unknown source: @${parsed.alias}`);
      }
      requestedSourceAliases.add(parsed.alias);
      return { kind: "source" as const, rawPath, parsed };
    }
    return { kind: "local" as const, rawPath };
  });

  if (requestedSourceAliases.size > 0) {
    ensureSourcesForRead(workspace, [...requestedSourceAliases]);
  }

  const documents = parsedRequests.map((request) => {
    if (request.kind === "source") {
      const source = workspace.sourcesByName.get(request.parsed.alias);
      if (!source || source.status !== "ready") {
        throw new CliError(
          `Source @${request.parsed.alias} is unavailable: ${source?.error ?? "no local snapshot"}.${source?.remedy ? ` ${source.remedy}` : ""}`
        );
      }
      const document = workspace.sourceDocumentsById.get(request.parsed.canonicalId);
      if (!document) {
        throw new CliError(`Document does not exist in @${request.parsed.alias}: ${request.parsed.canonicalId}`);
      }
      return document;
    }

    const normalized = request.rawPath.startsWith("llmdoc/") ? request.rawPath.slice("llmdoc/".length) : request.rawPath;
    const document = workspace.documentsByLlmdocPath.get(normalized);
    if (!document) {
      throw new CliError(`Document does not exist: ${request.rawPath}`);
    }
    return document;
  });

  const reviews = readReviews(workspace, documents);
  const result = paginate({
    items: documents,
    estimate: (document) => estimateTokens(JSON.stringify(toDocumentPayload(document, reviews.get(document.llmdocPath)))),
    options: {
      ...options,
      budget: options.budget ?? DEFAULT_SHOW_BUDGET
    }
  });

  recordTelemetryEvent(workspace.rootDir, {
    type: "show",
    docs: result.items.filter((document) => !document.sourceName).map((document) => document.llmdocPath)
  });

  if (options.json) {
    return {
      documents: result.items.map(doc => toDocumentPayload(doc, reviews.get(doc.llmdocPath))),
      pagination: paginationMetadata(result)
    };
  }

  const lines: string[] = [];
  for (const document of result.items) {
    lines.push(`=== ${formatDocumentPath(document)} [${document.frontmatter.kind}] ===`);
    const review = reviews.get(document.llmdocPath);
    if (review) lines.push(formatReview(review));
    lines.push(document.body);
    lines.push("");
  }
  lines.push(...formatPaginationSummary(result));
  return lines.join("\n");
}

function toDocumentPayload(document: ParsedDocument, review?: ReadReview): object {
  return {
    path: formatDocumentPath(document),
    kind: document.frontmatter.kind,
    description: document.frontmatter.description,
    body: document.body,
    ...(review ? { review } : {}),
    ...(document.sourceName ? { source: document.sourceName } : {})
  };
}
