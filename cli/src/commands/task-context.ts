import { CliError } from "../lib/errors.js";
import { estimatePreloadTokens } from "../lib/markdown.js";
import { getDocumentCodePaths } from "../lib/routing.js";
import { formatReview, readReviews, type ReadReview } from "../lib/read-review.js";
import { tokenizeQuery } from "../lib/search.js";
import { loadWorkspace } from "../lib/workspace.js";
import type { OutputOptions, ParsedDocument } from "../types.js";

const STOP = new Set([
  "or an as in is it of on at be by do to if no we the and that with this from for are not only when",
  "before after should may have has into can how make what why where which use will must any their",
  "all these like without also llmdoc",
  "需要 应该 如何 为什么 哪些 什么 时候 情况 一个 这个 那个 可以 进行 是否 请问 怎么样 现在"
].join(" ").split(" "));

interface Passage {
  path: string;
  heading: string;
  review?: ReadReview;
  text: string;
}

export function formatPassage(item: Passage): string {
  const note = item.review ? formatReview(item.review) + "\n" : "";
  return `[${item.path}${item.heading ? " — " + item.heading : ""}]\n${note}${item.text}`;
}

// Score whole paragraphs. Dropping an oversized rule is preferable to
// presenting a fragment without its qualifications.
function passages(doc: ParsedDocument): Passage[] {
  const rows: Passage[] = [];
  let heading = "";
  let fence = "";
  let paragraph: string[] = [];
  const flush = () => {
    const text = paragraph.join("\n").trim();
    if (text) rows.push({ path: doc.repoPath, heading, text });
    paragraph = [];
  };
  for (const line of doc.body.split(/\r?\n/u)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = "";
      continue;
    }
    const title = /^#{1,6}[ \t]+(.+)/u.exec(line);
    if (marker || title) {
      flush();
      if (marker) fence = marker;
      if (title) heading = title[1].trim();
    } else if (!line.trim()) {
      // Keep a list of conditions with its introductory rule.
      if (/[:：]\s*$/u.test(paragraph.at(-1) ?? "")) paragraph.push("");
      else flush();
    } else {
      if (paragraph.at(-1) === "" && !/^\s*(?:[-+*]|\d+\.) /u.test(line)) flush();
      paragraph.push(line);
    }
  }
  flush();
  return rows;
}

function selectTaskContext(documents: ParsedDocument[], task: string, budget = 600, limit = 3) {
  if (!task.trim() || task.length > 4096) throw new CliError("Use a non-empty task description of at most 4096 characters.");
  const flags = new Set<string>();
  const prose = task.replace(/--[a-z][a-z0-9-]*/gi, flag => {
    flags.add(flag.toLowerCase());
    return " ";
  });
  const terms = [...flags, ...tokenizeQuery(prose).filter(t =>
    t.length >= 2 && !STOP.has(t) && !flags.has("--" + t) && !/^\d+$/u.test(t)
  )].slice(0, 64);
  if (terms.length < 2) return { passages: [], estimatedTokens: 0, budget };
  const candidates = documents.flatMap(doc => {
    const stems = new Set(getDocumentCodePaths(doc).filter(p => !/[*?[\]{}]/u.test(p)).map(p =>
      p.split("/").pop()!.replace(/\.[^.]+$/, "").toLowerCase()));
    return passages(doc).map(item => ({ item, stems }));
  });
  const patterns = terms.map(term => {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (flags.has(term)) return new RegExp(escaped + "\\b", "iu");
    const word = escaped.replace(/^([a-z]{5,})ing$/u, "$1(?:ing)?");
    return /^[a-z0-9_-]+$/u.test(term)
      ? new RegExp(`\\b${word}\\b`, "iu")
      : new RegExp(escaped, "iu");
  });
  const frequencies = terms.map(() => 0);
  // Segmentation can split a compound into common words. Keep the original
  // adjacency as a ranking signal without counting it as a separate hit.
  const compounds = terms.slice(1).map((term, i) => terms[i] + term)
    .filter(pair => /\p{Script=Han}/u.test(pair) && prose.includes(pair));
  const scored = candidates.map(({ item, stems }) => {
    const code = item.text.match(/`[^`\n]+`/gu)?.join(" ") ?? "";
    const emphasis: number[] = [];
    const hits: number[] = [];
    for (const [i, pattern] of patterns.entries()) {
      const title = pattern.test(item.heading);
      if (!title && !pattern.test(item.text)) continue;
      hits.push(i);
      frequencies[i]++;
      // A mapped source name reinforces textual evidence. Never insert
      // content on the strength of filenames alone.
      const anchored = stems.has(terms[i]) || stems.has(terms[i].replace(/ing$/, ""));
      emphasis[i] = (anchored || flags.has(terms[i]) ? 2 : 1)
        * (pattern.test(code) ? 1.5 : 1) * (title ? 2 : 1);
    }
    const phrase = compounds.some(pair => item.text.includes(pair) || item.heading.includes(pair));
    return { item, hits, emphasis, phrase, tokens: estimatePreloadTokens(formatPassage(item) + "\n\n") };
  });
  // Rare terms distinguish topics. Each additional passage must cover
  // something new, with a modest preference for shorter evidence.
  const weights = frequencies.map(n => Math.log(1 + candidates.length / (1 + n)));
  const remaining = scored.filter(row => row.hits.length >= 2);
  const selected: Passage[] = [];
  const covered = new Set<number>();
  let used = 0;
  while (selected.length < limit) {
    let best;
    let bestScore = 0;
    for (const row of remaining) {
      if (used + row.tokens > budget || selected.includes(row.item)) continue;
      if (row.hits.every(i => covered.has(i))) continue;
      const score = row.hits.reduce((sum, i) => sum + weights[i] * row.emphasis[i] * (covered.has(i) ? 0.25 : 1), 0)
        * (row.phrase ? 1.5 : 1) / Math.sqrt(1 + row.tokens / 180)
        * (selected.some(item => item.path === row.item.path) ? 0.9 : 1);
      if (score > bestScore) {
        best = row;
        bestScore = score;
      }
    }
    if (!best) break;
    selected.push(best.item);
    used += best.tokens;
    best.hits.forEach(i => covered.add(i));
  }
  return { passages: selected, estimatedTokens: used, budget };
}

export function runTaskContext(options: OutputOptions & { cwd: string; task: string }) {
  if (options.cursor !== undefined) throw new CliError("Task context is a single selection. Use --budget or --limit instead of --cursor.");
  const workspace = loadWorkspace(options.cwd, { localOnly: true });
  const result = selectTaskContext(workspace.documents, options.task, options.budget, options.limit);
  const selectedPaths = new Set(result.passages.map(item => item.path));
  const reviews = readReviews(workspace, workspace.documents.filter(doc => selectedPaths.has(doc.repoPath)));
  if (reviews.size) {
    // Keep the selection bound even when a passage needs a caution. Never
    // show a passage stripped of a required warning to make it fit.
    result.estimatedTokens = 0;
    result.passages = result.passages.filter(item => {
      const id = item.path.slice("llmdoc/".length);
      const review = reviews.get(id);
      if (review) item.review = review;
      const tokens = estimatePreloadTokens(formatPassage(item) + "\n\n");
      if (result.estimatedTokens + tokens > result.budget) return false;
      reviews.delete(id); // Warn once per returned document.
      result.estimatedTokens += tokens;
      return true;
    });
    if (!result.passages.length) {
      return options.json
        ? { ...result, reviewBudgetExceeded: true }
        : "Selected passages need a review warning. Increase --budget or inspect the document with show.";
    }
  }
  if (options.json) return result;
  if (!result.passages.length) return "No matching local passages within budget. Try search or context --files.";
  return result.passages.map(formatPassage).join("\n\n");
}
