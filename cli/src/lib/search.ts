import fs from "node:fs";
import { Minimatch } from "minimatch";

import { CACHE_DIR, SEARCH_CACHE_FILE } from "./constants.js";
import { ensureDirectory, resolveInsideRoot } from "./fs.js";
import { formatDocumentPath, matchesDocumentTopic } from "./source-id.js";
import { ParsedDocument, WorkspaceData } from "../types.js";

interface SearchCacheEntry {
  llmdocPath: string;
  absolutePath?: string;
  mtimeMs: number;
  searchableText: string;
  wordCount: number;
}

interface SearchCacheFile {
  version: 3;
  entries: Record<string, SearchCacheEntry>;
}

export interface SearchResult {
  document: ParsedDocument;
  score: number;
  snippet: string;
}

export type SearchMode = "lexical" | "cjk-bigram-fallback";

export interface SearchResponse {
  results: SearchResult[];
  mode: SearchMode;
}

interface SearchToken {
  value: string;
  weight: number;
}

const WORD_SEGMENTER = new Intl.Segmenter("zh-CN", { granularity: "word" });
const CJK_CHARACTER = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]$/u;
const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{2,}/gu;
const QUERY_STOP_WORDS = new Set([
  "的",
  "了",
  "呢",
  "吗",
  "啊",
  "吧",
  "是",
  "在",
  "与",
  "和",
  "或",
  "及",
  "把",
  "被",
  "从",
  "到",
  "为",
  "怎么",
  "如何",
  "什么",
  "为何"
]);

export function searchDocuments(
  workspace: WorkspaceData,
  query: string,
  filters?: { topic?: string; kind?: string; includeSources?: boolean; useCache?: boolean }
): SearchResponse {
  const normalizedQuery = query.trim().toLowerCase();
  const lexicalTokens = tokenizeQuery(query).map((value) => ({ value, weight: 1 }));
  const includeSources = filters?.includeSources ?? true;
  const useCache = filters?.useCache ?? true;
  const allDocuments = includeSources ? [...workspace.documents, ...workspace.sourceDocuments] : [...workspace.documents];
  // Persist only local workspace documents to the repository search cache so external private
  // source bodies and ~/.llmdoc paths are never copied into the consumer repository.
  const cache: SearchCacheFile = useCache ? loadSearchCache(workspace, workspace.documents) : { version: 3, entries: {} };
  const filteredDocs = allDocuments.filter((document) => {
    if (filters?.topic && !matchesDocumentTopic(document, filters.topic)) {
      return false;
    }
    if (filters?.kind && document.frontmatter.kind !== filters.kind) {
      return false;
    }
    return true;
  });

  const lexicalResults = scoreDocuments(filteredDocs, cache, lexicalTokens, {
    minimumMatchedTokens: 1,
    normalizedQuery
  });
  if (lexicalResults.length > 0) {
    return {
      results: lexicalResults,
      mode: "lexical"
    };
  }

  const pathMatches = exactFileMatches(filteredDocs, normalizedQuery);
  if (pathMatches.length > 0) return { results: pathMatches, mode: "lexical" };

  const bigrams = cjkBigrams(query);
  if (bigrams.length === 0) return { results: [], mode: "lexical" };
  const minimumMatchedTokens = bigrams.length >= 4 ? Math.max(2, Math.ceil(bigrams.length * 0.25)) : 1;
  return {
    results: scoreDocuments(
      filteredDocs,
      cache,
      bigrams.map((value) => ({ value, weight: 0.55 })),
      { minimumMatchedTokens, normalizedQuery }
    ),
    mode: "cjk-bigram-fallback"
  };
}

// Match a complete name after a text miss. A word in a general question
// should never boost a document just because it occurs in a mapped path.
function exactFileMatches(documents: ParsedDocument[], query: string): SearchResult[] {
  if (!/^[\p{L}\p{N}_][\p{L}\p{N}._-]*$/u.test(query)) return [];
  const results: SearchResult[] = [];
  for (const document of documents) {
    const paths = document.frontmatter.code?.paths;
    if (!Array.isArray(paths)) continue;
    const match = paths.find((entry) => {
      if (typeof entry !== "string" || /[*?[\]{}]/u.test(entry)) return false;
      const file = entry.replaceAll("\\", "/").split("/").pop()!.toLowerCase();
      return file === query || file.replace(/\.[^.]+$/u, "") === query;
    });
    if (match) results.push({ document, score: 1, snippet: `code.paths: ${match}` });
  }
  return results;
}

function scoreDocuments(
  documents: ParsedDocument[],
  cache: SearchCacheFile,
  tokens: SearchToken[],
  options: { minimumMatchedTokens: number; normalizedQuery: string }
): SearchResult[] {
  if (tokens.length === 0) {
    return [];
  }

  const corpus = documents.map((document) => {
    const cached = cache.entries[formatDocumentPath(document)];
    return { document, text: cached?.searchableText ?? buildSearchableText(document), wordCount: cached?.wordCount };
  });
  const weighted = tokens.map(({ value, weight }) => {
    const df = corpus.filter(({ text }) => text.includes(value)).length;
    return { value, weight: weight * Math.log(1 + (documents.length - df + 0.5) / (df + 0.5)) };
  });

  return corpus
    .map(({ document, text: searchableText, wordCount: cachedCount }) => {
      let wordCount = cachedCount;
      let score = 0;
      let matchedTokenCount = 0;

      for (const token of weighted) {
        const frequency = countSubstring(searchableText, token.value);
        if (frequency === 0) {
          continue;
        }
        matchedTokenCount += 1;
        wordCount ??= countWords(searchableText);
        score +=
          token.weight *
          ((frequency * 2.2) / (frequency + 1.2 * (1 - 0.75 + 0.75 * (wordCount / 200))));
      }

      if (options.normalizedQuery.length > 1) {
        const phraseFrequency = countSubstring(searchableText, options.normalizedQuery);
        score += phraseFrequency * (tokens.length + 1) * 2;
      }

      return {
        document,
        score,
        matchedTokenCount
      };
    })
    .filter((entry) => entry.score > 0 && entry.matchedTokenCount >= options.minimumMatchedTokens)
    .sort((left, right) => right.score - left.score || left.document.llmdocPath.localeCompare(right.document.llmdocPath))
    .map(({ document, score }) => ({
      document, score, snippet: buildSnippet(document.body, weighted, options.normalizedQuery)
    }));
}

export function matchesCodePathPattern(pattern: string, repoRelativePath: string): boolean {
  const normalizedPattern = normalizeCodePathPattern(pattern);
  if (normalizedPattern === repoRelativePath) {
    return true;
  }
  if (!/[*?[\]{}]/.test(normalizedPattern)) {
    return false;
  }
  return new Minimatch(normalizedPattern, { dot: true, nocase: false }).match(repoRelativePath);
}

function normalizeCodePathPattern(pattern: string): string {
  let normalized = pattern.replaceAll("\\", "/");
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  return normalized.replace(/\/+$/, "");
}

function loadSearchCache(workspace: WorkspaceData, documents: readonly ParsedDocument[]): SearchCacheFile {
  const next: SearchCacheFile = {
    version: 3,
    entries: {}
  };
  const cachePath = resolveCachePath(workspace);
  const existing = cachePath ? readCache(cachePath) : null;

  for (const document of documents) {
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(document.absolutePath).mtimeMs;
    } catch {
      continue;
    }
    const cacheKey = formatDocumentPath(document);
    const cachedEntry = existing?.entries[cacheKey];
    if (
      existing?.version === 3 &&
      cachedEntry &&
      cachedEntry.mtimeMs === mtimeMs &&
      cachedEntry.absolutePath === document.absolutePath
    ) {
      next.entries[cacheKey] = cachedEntry;
      continue;
    }
    const searchableText = buildSearchableText(document);
    next.entries[cacheKey] = {
      llmdocPath: cacheKey,
      absolutePath: document.absolutePath,
      mtimeMs,
      searchableText,
      wordCount: countWords(searchableText)
    };
  }

  if (cachePath) {
    try {
      ensureDirectory(cachePath);
      fs.writeFileSync(cachePath, JSON.stringify(next, null, 2));
    } catch {
      return next;
    }
  }
  return next;
}

function readCache(cachePath: string): SearchCacheFile | null {
  if (!fs.existsSync(cachePath)) {
    return null;
  }
  try {
    return JSON.parse(fs.readFileSync(cachePath, "utf8")) as SearchCacheFile;
  } catch {
    return null;
  }
}

function resolveCachePath(workspace: WorkspaceData): string | null {
  try {
    return resolveInsideRoot(workspace.rootDir, `${CACHE_DIR}/${SEARCH_CACHE_FILE}`, { allowMissing: true });
  } catch {
    return null;
  }
}

function buildSearchableText(document: ParsedDocument): string {
  return [
    document.frontmatter.description,
    document.title ?? "",
    document.body
  ]
    .join("\n")
    .toLowerCase();
}

export function tokenizeQuery(input: string): string[] {
  const tokens: string[] = [];
  let singleCjkBuffer: string[] = [];
  const flushSingleCjkBuffer = (): void => {
    if (singleCjkBuffer.length > 0) {
      tokens.push(singleCjkBuffer.join(""));
      singleCjkBuffer = [];
    }
  };

  for (const part of WORD_SEGMENTER.segment(input.toLowerCase())) {
    const value = part.segment.trim();
    if (!part.isWordLike || !value) {
      flushSingleCjkBuffer();
      continue;
    }
    if (QUERY_STOP_WORDS.has(value)) {
      flushSingleCjkBuffer();
      continue;
    }
    if (CJK_CHARACTER.test(value)) {
      singleCjkBuffer.push(value);
      continue;
    }
    flushSingleCjkBuffer();
    tokens.push(value);
  }
  flushSingleCjkBuffer();
  return unique(tokens);
}

function cjkBigrams(input: string): string[] {
  const bigrams: string[] = [];
  for (const match of input.toLowerCase().matchAll(CJK_RUN)) {
    const characters = [...match[0]];
    for (let index = 0; index < characters.length - 1; index += 1) {
      bigrams.push(`${characters[index]}${characters[index + 1]}`);
    }
  }
  return unique(bigrams);
}

function countWords(input: string): number {
  let count = 0;
  for (const part of WORD_SEGMENTER.segment(input)) {
    if (part.isWordLike && part.segment.trim()) {
      count += 1;
    }
  }
  return count || 1;
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function buildSnippet(body: string, tokens: SearchToken[], query: string): string {
  const limit = 180;
  let best = "";
  let bestScore = -1;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const lower = line.toLowerCase();
    const exact = lower.indexOf(query);
    if (exact >= 0) {
      const margin = Math.max(0, Math.floor((limit - query.length) / 2));
      const start = Math.max(0, Math.min(exact - margin, line.length - limit));
      return line.slice(start, start + limit);
    }
    // Score overlapping windows so a late match stays visible even on long lines.
    for (let start = 0; start < line.length; start += limit / 2) {
      const window = lower.slice(start, start + limit);
      let score = 0;
      for (const token of tokens) {
        if (window.includes(token.value)) score += token.weight * (token.value.length === 1 ? 0.25 : 1);
      }
      if (score > bestScore) {
        bestScore = score;
        best = line.slice(start, start + limit);
      }
      if (start + limit >= line.length) break;
    }
  }
  return best;
}

function countSubstring(haystack: string, needle: string): number {
  if (!needle) {
    return 0;
  }
  let count = 0;
  let offset = 0;
  while (offset < haystack.length) {
    const index = haystack.indexOf(needle, offset);
    if (index === -1) {
      break;
    }
    count += 1;
    offset = index + needle.length;
  }
  return count;
}
