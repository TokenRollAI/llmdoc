import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  DEFAULT_DREAM_WINDOW_DAYS,
  TELEMETRY_ACCESS_FILE,
  TELEMETRY_DIR,
  TELEMETRY_KEEP_RECORDS,
  TELEMETRY_MAX_BYTES
} from "./constants.js";
import { isWithinRoot } from "./fs.js";
import { isGitFileTracked, isGitPathIgnored, isGitRepository } from "./git.js";
import { isSourceRef } from "./source-id.js";

const TELEMETRY_MAX_RECORD_BYTES = 2048;
const TELEMETRY_TARGET_ROTATED_BYTES = Math.floor(TELEMETRY_MAX_BYTES * 0.75);
const TELEMETRY_MAX_READ_BYTES = TELEMETRY_MAX_BYTES * 4;
const TELEMETRY_LOCK_STALE_MS = 5_000;
const TELEMETRY_LOCK_MAX_ATTEMPTS = 25;
const TELEMETRY_LOCK_WAIT_MS = 8;
const TELEMETRY_FUTURE_TOLERANCE_MS = 5 * 60 * 1000;
const SOURCE_REF_TOKEN_PATTERN = /(?:^|[\s'"`(])@[a-z0-9][a-z0-9._-]{0,63}\/[^\s'"`),]*/gi;
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:/;

function stripControlChars(input: string, replacement: string): string {
  let result = "";
  for (let index = 0; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      result += replacement;
    } else {
      result += input[index]!;
    }
  }
  return result;
}

export type TelemetryEvent =
  | {
      ts: string;
      type: "show";
      docs: string[];
    }
  | {
      ts: string;
      type: "preload";
      docs: string[];
    }
  | {
      ts: string;
      type: "search";
      pageOnly: true;
      query: string;
      mode: "lexical" | "cjk-bigram-fallback";
      hitCount: number;
      docs: string[];
    }
  | {
      ts: string;
      type: "context";
      pageOnly: true;
      docs: string[];
      unmapped: string[];
    };

export type TelemetryEventInput =
  | {
      type: "show";
      docs: string[];
      ts?: string;
    }
  | {
      type: "preload";
      docs: string[];
      ts?: string;
    }
  | {
      type: "search";
      query: string;
      mode: "lexical" | "cjk-bigram-fallback";
      hitCount: number;
      docs: string[];
      ts?: string;
    }
  | {
      type: "context";
      docs: string[];
      unmapped: string[];
      ts?: string;
    };

export interface DocumentTelemetryStats {
  docPath: string;
  showCount: number;
  preloadCount: number;
  contextHitCount: number;
  searchHitCount: number;
  activeReads: number;
  totalTouches: number;
  lastAccessedAt: string | null;
}

export interface SearchBlindSpot {
  query: string;
  occurrences: number;
  zeroHitCount: number;
  bigramFallbackCount: number;
  lastSeenAt: string;
}

export interface UnmappedProbeStat {
  filePath: string;
  occurrences: number;
  lastSeenAt: string;
}

export interface TelemetrySummary {
  windowDays: number;
  eventCount: number;
  byDocument: Map<string, DocumentTelemetryStats>;
  searchBlindSpots: SearchBlindSpot[];
  unmappedProbes: UnmappedProbeStat[];
}

export interface TelemetryPersistenceStatus {
  enabled: boolean;
  reason: "tracked_by_git" | "not_gitignored" | null;
}

export function telemetryFilePath(rootDir: string): string {
  return path.join(rootDir, TELEMETRY_DIR, TELEMETRY_ACCESS_FILE);
}

export function getTelemetryPersistenceStatus(rootDir: string): TelemetryPersistenceStatus {
  if (!isGitRepository(rootDir)) {
    return { enabled: true, reason: null };
  }
  const relPath = `${TELEMETRY_DIR}/${TELEMETRY_ACCESS_FILE}`;
  if (isGitFileTracked(rootDir, relPath)) {
    return { enabled: false, reason: "tracked_by_git" };
  }
  if (!isGitPathIgnored(rootDir, relPath)) {
    return { enabled: false, reason: "not_gitignored" };
  }
  return { enabled: true, reason: null };
}

export function resolveSafeSubdirectory(
  rootDir: string,
  segments: readonly string[],
  options: { create: boolean }
): string | null {
  let rootRealPath: string;
  try {
    rootRealPath = fs.realpathSync(rootDir);
  } catch {
    return null;
  }

  let current = rootRealPath;
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || segment.includes("/") || segment.includes("\\")) {
      return null;
    }
    const candidate = path.join(current, segment);
    let stat: fs.Stats | null = null;
    try {
      stat = fs.lstatSync(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        return null;
      }
      if (!options.create) {
        return null;
      }
      try {
        fs.mkdirSync(candidate, { mode: 0o700 });
        stat = fs.lstatSync(candidate);
      } catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code === "EEXIST") {
          try {
            stat = fs.lstatSync(candidate);
          } catch {
            return null;
          }
        } else {
          return null;
        }
      }
    }

    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
      return null;
    }
    let candidateRealPath: string;
    try {
      candidateRealPath = fs.realpathSync(candidate);
    } catch {
      return null;
    }
    if (!isWithinRoot(rootRealPath, candidateRealPath)) {
      return null;
    }
    current = candidateRealPath;
  }

  return current;
}

export function readRegularFileSafely(filePath: string, maxBytes: number): string | null {
  const opened = openVerifiedRegularFile(filePath, fs.constants.O_RDONLY, false);
  if (!opened) {
    return null;
  }
  try {
    const readSize = Math.min(opened.stat.size, maxBytes);
    if (readSize <= 0) {
      return "";
    }
    const buffer = Buffer.alloc(readSize);
    let totalRead = 0;
    while (totalRead < readSize) {
      const bytes = fs.readSync(opened.fd, buffer, totalRead, readSize - totalRead, totalRead);
      if (bytes <= 0) {
        break;
      }
      totalRead += bytes;
    }
    return buffer.subarray(0, totalRead).toString("utf8");
  } catch {
    return null;
  } finally {
    try {
      fs.closeSync(opened.fd);
    } catch {
      // Ignore close failure on fail-open read.
    }
  }
}

// Fail-open local retrieval telemetry under .llmdoc-tmp/telemetry/access.jsonl.
// Records only local llmdoc document IDs, search modes/hit counts, and unmapped file probes —
// never external @source/ paths, document bodies, source text, or conversation transcripts.
export function recordTelemetryEvent(rootDir: string, input: TelemetryEventInput): void {
  try {
    const normalized = normalizeEvent(input);
    if (!normalized) {
      return;
    }
    const serialized = serializeBoundedEvent(normalized);
    if (!serialized) {
      return;
    }
    if (!getTelemetryPersistenceStatus(rootDir).enabled) {
      return;
    }

    const telemetryDir = resolveSafeSubdirectory(rootDir, TELEMETRY_DIR.split("/"), { create: true });
    if (!telemetryDir) {
      return;
    }
    const filePath = path.join(telemetryDir, TELEMETRY_ACCESS_FILE);
    const lockDir = path.join(telemetryDir, ".access.lock");
    if (!acquireLock(lockDir)) {
      return;
    }
    try {
      appendOrRotateLocked(telemetryDir, filePath, serialized);
    } finally {
      releaseLock(lockDir);
    }
  } catch {
    // Telemetry is strictly fail-open and must never interrupt read commands or hooks.
  }
}

export function readTelemetryEvents(
  rootDir: string,
  options?: { windowDays?: number; nowMs?: number }
): TelemetryEvent[] {
  const telemetryDir = resolveSafeSubdirectory(rootDir, TELEMETRY_DIR.split("/"), { create: false });
  if (!telemetryDir) {
    return [];
  }
  const filePath = path.join(telemetryDir, TELEMETRY_ACCESS_FILE);
  const raw = readRegularFileSafely(filePath, TELEMETRY_MAX_READ_BYTES);
  if (raw === null) {
    return [];
  }

  const windowDays = options?.windowDays ?? DEFAULT_DREAM_WINDOW_DAYS;
  const nowMs = options?.nowMs ?? Date.now();
  const cutoffMs = nowMs - windowDays * 24 * 60 * 60 * 1000;
  const futureLimitMs = nowMs + TELEMETRY_FUTURE_TOLERANCE_MS;

  const events: TelemetryEvent[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    const parsed = parseStoredTelemetryLine(trimmed, cutoffMs, futureLimitMs);
    if (parsed) {
      events.push(parsed);
    }
  }
  return events;
}

export function summarizeTelemetry(
  rootDir: string,
  options?: { windowDays?: number; nowMs?: number }
): TelemetrySummary {
  const windowDays = options?.windowDays ?? DEFAULT_DREAM_WINDOW_DAYS;
  const events = readTelemetryEvents(rootDir, { windowDays, nowMs: options?.nowMs });
  const byDocument = new Map<string, DocumentTelemetryStats>();
  const blindSpotsByQuery = new Map<string, SearchBlindSpot>();
  const unmappedByFile = new Map<string, UnmappedProbeStat>();

  const ensureDoc = (docPath: string): DocumentTelemetryStats => {
    const existing = byDocument.get(docPath);
    if (existing) {
      return existing;
    }
    const created: DocumentTelemetryStats = {
      docPath,
      showCount: 0,
      preloadCount: 0,
      contextHitCount: 0,
      searchHitCount: 0,
      activeReads: 0,
      totalTouches: 0,
      lastAccessedAt: null
    };
    byDocument.set(docPath, created);
    return created;
  };

  const updateLatest = (current: string | null, next: string): string =>
    !current || next > current ? next : current;

  for (const event of events) {
    if (event.type === "show") {
      for (const docPath of event.docs) {
        const stats = ensureDoc(docPath);
        stats.showCount += 1;
        stats.activeReads += 1;
        stats.totalTouches += 1;
        stats.lastAccessedAt = updateLatest(stats.lastAccessedAt, event.ts);
      }
    } else if (event.type === "preload") {
      for (const docPath of event.docs) {
        const stats = ensureDoc(docPath);
        stats.preloadCount += 1;
        stats.totalTouches += 1;
        stats.lastAccessedAt = updateLatest(stats.lastAccessedAt, event.ts);
      }
    } else if (event.type === "context") {
      for (const docPath of event.docs) {
        const stats = ensureDoc(docPath);
        stats.contextHitCount += 1;
        stats.totalTouches += 1;
        stats.lastAccessedAt = updateLatest(stats.lastAccessedAt, event.ts);
      }
      for (const filePath of event.unmapped) {
        const existing = unmappedByFile.get(filePath);
        if (existing) {
          existing.occurrences += 1;
          existing.lastSeenAt = updateLatest(existing.lastSeenAt, event.ts);
        } else {
          unmappedByFile.set(filePath, {
            filePath,
            occurrences: 1,
            lastSeenAt: event.ts
          });
        }
      }
    } else if (event.type === "search") {
      for (const docPath of event.docs) {
        const stats = ensureDoc(docPath);
        stats.searchHitCount += 1;
        stats.totalTouches += 1;
        stats.lastAccessedAt = updateLatest(stats.lastAccessedAt, event.ts);
      }
      const isBlind = event.hitCount === 0 || event.mode === "cjk-bigram-fallback";
      if (isBlind && event.query) {
        const normalizedQuery = event.query.trim();
        const key = normalizedQuery.toLowerCase();
        const existing = blindSpotsByQuery.get(key);
        if (existing) {
          existing.occurrences += 1;
          if (event.hitCount === 0) {
            existing.zeroHitCount += 1;
          }
          if (event.mode === "cjk-bigram-fallback") {
            existing.bigramFallbackCount += 1;
          }
          existing.lastSeenAt = updateLatest(existing.lastSeenAt, event.ts);
        } else {
          blindSpotsByQuery.set(key, {
            query: normalizedQuery,
            occurrences: 1,
            zeroHitCount: event.hitCount === 0 ? 1 : 0,
            bigramFallbackCount: event.mode === "cjk-bigram-fallback" ? 1 : 0,
            lastSeenAt: event.ts
          });
        }
      }
    }
  }

  const searchBlindSpots = [...blindSpotsByQuery.values()].sort(
    (left, right) => right.occurrences - left.occurrences || right.lastSeenAt.localeCompare(left.lastSeenAt)
  );
  const unmappedProbes = [...unmappedByFile.values()].sort(
    (left, right) => right.occurrences - left.occurrences || left.filePath.localeCompare(right.filePath)
  );

  return {
    windowDays,
    eventCount: events.length,
    byDocument,
    searchBlindSpots,
    unmappedProbes
  };
}

function parseStoredTelemetryLine(line: string, cutoffMs: number, futureLimitMs: number): TelemetryEvent | null {
  let parsed: Partial<TelemetryEvent>;
  try {
    parsed = JSON.parse(line) as Partial<TelemetryEvent>;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || typeof parsed.ts !== "string" || typeof parsed.type !== "string") {
    return null;
  }
  const eventMs = Date.parse(parsed.ts);
  if (Number.isNaN(eventMs) || eventMs < cutoffMs || eventMs > futureLimitMs) {
    return null;
  }
  if (parsed.type === "show" || parsed.type === "preload") {
    if (!Array.isArray(parsed.docs)) {
      return null;
    }
    const docs = sanitizeLocalDocs(parsed.docs);
    if (docs.length === 0) {
      return null;
    }
    return {
      ts: parsed.ts,
      type: parsed.type,
      docs
    };
  }
  if (parsed.type === "search") {
    if (
      typeof parsed.query !== "string" ||
      (parsed.mode !== "lexical" && parsed.mode !== "cjk-bigram-fallback") ||
      typeof parsed.hitCount !== "number" ||
      !Number.isFinite(parsed.hitCount)
    ) {
      return null;
    }
    const query = parsed.mode === "lexical" && parsed.hitCount > 0 ? "" : sanitizeQuery(parsed.query);
    if (query === null) {
      return null;
    }
    return {
      ts: parsed.ts,
      type: "search",
      pageOnly: true,
      query,
      mode: parsed.mode,
      hitCount: Math.max(0, Math.floor(parsed.hitCount)),
      // Legacy IDs came from unpaginated candidates, not the displayed page.
      docs: parsed.pageOnly === true && Array.isArray(parsed.docs) ? sanitizeLocalDocs(parsed.docs) : []
    };
  }
  if (parsed.type === "context") {
    const docs = parsed.pageOnly === true && Array.isArray(parsed.docs) ? sanitizeLocalDocs(parsed.docs) : [];
    const unmapped = Array.isArray(parsed.unmapped) ? sanitizeLocalUnmapped(parsed.unmapped) : [];
    if (docs.length === 0 && unmapped.length === 0) {
      return null;
    }
    return {
      ts: parsed.ts,
      type: "context",
      pageOnly: true,
      docs,
      unmapped
    };
  }
  return null;
}

function normalizeEvent(input: TelemetryEventInput): TelemetryEvent | null {
  const ts = input.ts ?? new Date().toISOString();
  if (Number.isNaN(Date.parse(ts))) {
    return null;
  }
  if (input.type === "show" || input.type === "preload") {
    const docs = sanitizeLocalDocs(input.docs);
    if (docs.length === 0) {
      return null;
    }
    return { ts, type: input.type, docs };
  }
  if (input.type === "search") {
    const query = sanitizeQuery(input.query);
    if (!query) {
      return null;
    }
    return {
      ts,
      type: "search",
      pageOnly: true,
      query: input.hitCount === 0 || input.mode === "cjk-bigram-fallback" ? query : "",
      mode: input.mode,
      hitCount: Math.max(0, Math.floor(input.hitCount)),
      docs: sanitizeLocalDocs(input.docs)
    };
  }
  const docs = sanitizeLocalDocs(input.docs);
  const unmapped = sanitizeLocalUnmapped(input.unmapped);
  if (docs.length === 0 && unmapped.length === 0) {
    return null;
  }
  return { ts, type: "context", pageOnly: true, docs, unmapped };
}

function serializeBoundedEvent(event: TelemetryEvent): string | null {
  let candidate: TelemetryEvent = event;
  let line = `${JSON.stringify(candidate)}\n`;
  if (Buffer.byteLength(line, "utf8") <= TELEMETRY_MAX_RECORD_BYTES) {
    return line;
  }

  if (candidate.type === "show" || candidate.type === "preload") {
    const docs = candidate.docs.slice();
    while (docs.length > 0) {
      docs.pop();
      candidate = { ...candidate, docs };
      line = `${JSON.stringify(candidate)}\n`;
      if (Buffer.byteLength(line, "utf8") <= TELEMETRY_MAX_RECORD_BYTES) {
        return docs.length > 0 ? line : null;
      }
    }
    return null;
  }

  if (candidate.type === "search") {
    const docs = candidate.docs.slice();
    let query = candidate.query;
    while (Buffer.byteLength(line, "utf8") > TELEMETRY_MAX_RECORD_BYTES) {
      if (docs.length > 0) {
        docs.pop();
      } else if (query.length > 16) {
        query = query.slice(0, Math.floor(query.length / 2)).trim();
      } else {
        return null;
      }
      candidate = { ...candidate, query, docs };
      line = `${JSON.stringify(candidate)}\n`;
    }
    return line;
  }

  const docs = candidate.docs.slice();
  const unmapped = candidate.unmapped.slice();
  while (Buffer.byteLength(line, "utf8") > TELEMETRY_MAX_RECORD_BYTES) {
    if (unmapped.length > 0) {
      unmapped.pop();
    } else if (docs.length > 0) {
      docs.pop();
    } else {
      return null;
    }
    candidate = { ...candidate, docs, unmapped };
    line = `${JSON.stringify(candidate)}\n`;
  }
  return docs.length > 0 || unmapped.length > 0 ? line : null;
}

function sanitizeQuery(raw: string): string | null {
  const cleaned = stripControlChars(raw, " ")
    .replace(SOURCE_REF_TOKEN_PATTERN, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^['"`]+|['"`]+$/g, "")
    .trim();
  if (!cleaned || isSourceRef(cleaned)) {
    return null;
  }
  return cleaned.slice(0, 120);
}

function sanitizeLocalDocs(docs: readonly unknown[]): string[] {
  const result = new Set<string>();
  for (const item of docs) {
    if (typeof item !== "string") {
      continue;
    }
    const trimmed = stripControlChars(item, "").trim().replaceAll("\\", "/");
    if (!trimmed || isSourceRef(trimmed) || trimmed.startsWith("/") || WINDOWS_DRIVE_PATTERN.test(trimmed)) {
      continue;
    }
    const normalized = trimmed.startsWith("llmdoc/") ? trimmed.slice("llmdoc/".length) : trimmed;
    const segments = normalized.split("/");
    if (segments.some((seg) => !seg || seg === "." || seg === "..")) {
      continue;
    }
    if (normalized.endsWith(".mdx") && normalized.length <= 240) {
      result.add(normalized);
      if (result.size >= 20) {
        break;
      }
    }
  }
  return [...result].sort();
}

function sanitizeLocalUnmapped(items: readonly unknown[]): string[] {
  const result = new Set<string>();
  for (const item of items) {
    if (typeof item !== "string") {
      continue;
    }
    const trimmed = stripControlChars(item, "").trim().replaceAll("\\", "/");
    if (
      !trimmed ||
      trimmed.length > 240 ||
      isSourceRef(trimmed) ||
      trimmed.startsWith("/") ||
      WINDOWS_DRIVE_PATTERN.test(trimmed)
    ) {
      continue;
    }
    const segments = trimmed.split("/");
    if (segments.some((seg) => !seg || seg === "." || seg === "..")) {
      continue;
    }
    result.add(trimmed);
    if (result.size >= 20) {
      break;
    }
  }
  return [...result];
}

function openVerifiedRegularFile(
  filePath: string,
  baseFlags: number,
  create: boolean
): { fd: number; stat: fs.Stats } | null {
  let preStat: fs.Stats | null = null;
  try {
    preStat = fs.lstatSync(filePath);
    if (preStat.isSymbolicLink() || !preStat.isFile()) {
      return null;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !create) {
      return null;
    }
  }

  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  const nonBlock = fs.constants.O_NONBLOCK ?? 0;
  const flags = baseFlags | noFollow | nonBlock;

  let fd: number;
  try {
    fd = create ? fs.openSync(filePath, flags, 0o600) : fs.openSync(filePath, flags);
  } catch {
    return null;
  }

  try {
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) {
      fs.closeSync(fd);
      return null;
    }
    const postStat = fs.lstatSync(filePath);
    if (postStat.isSymbolicLink() || !postStat.isFile() || postStat.ino !== fstat.ino || postStat.dev !== fstat.dev) {
      fs.closeSync(fd);
      return null;
    }
    return { fd, stat: fstat };
  } catch {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close failure.
    }
    return null;
  }
}

function appendOrRotateLocked(telemetryDir: string, filePath: string, newLine: string): void {
  const newLineBytes = Buffer.byteLength(newLine, "utf8");
  const opened = openVerifiedRegularFile(filePath, fs.constants.O_RDWR | fs.constants.O_CREAT, true);
  if (!opened) {
    return;
  }

  const currentSize = opened.stat.size;
  if (currentSize + newLineBytes + 1 > TELEMETRY_MAX_BYTES) {
    let existingRaw = "";
    try {
      const readSize = Math.min(currentSize, TELEMETRY_MAX_READ_BYTES);
      if (readSize > 0) {
        const buffer = Buffer.alloc(readSize);
        let total = 0;
        while (total < readSize) {
          const bytes = fs.readSync(opened.fd, buffer, total, readSize - total, total);
          if (bytes <= 0) {
            break;
          }
          total += bytes;
        }
        existingRaw = buffer.subarray(0, total).toString("utf8");
      }
    } finally {
      fs.closeSync(opened.fd);
    }

    const rotatedContent = buildRotatedContent(existingRaw, newLine, newLineBytes);
    atomicWriteTelemetryFile(telemetryDir, filePath, rotatedContent);
    return;
  }

  try {
    let needsLeadingNewline = false;
    if (currentSize > 0) {
      const lastByte = Buffer.alloc(1);
      const read = fs.readSync(opened.fd, lastByte, 0, 1, currentSize - 1);
      if (read === 1 && lastByte[0] !== 0x0a) {
        needsLeadingNewline = true;
      }
    }
    const payload = Buffer.from(needsLeadingNewline ? `\n${newLine}` : newLine, "utf8");
    fs.writeSync(opened.fd, payload, 0, payload.length, currentSize);
  } finally {
    fs.closeSync(opened.fd);
  }
}

function buildRotatedContent(existingRaw: string, newLine: string, newLineBytes: number): string {
  const rawLines = existingRaw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const retainedReversed: string[] = [];
  let retainedBytes = newLineBytes;
  const maxPriorLines = Math.max(0, TELEMETRY_KEEP_RECORDS - 1);

  for (let idx = rawLines.length - 1; idx >= 0 && retainedReversed.length < maxPriorLines; idx -= 1) {
    const candidate = rawLines[idx]!;
    try {
      const parsed = JSON.parse(candidate) as { ts?: unknown; type?: unknown };
      if (!parsed || typeof parsed !== "object" || typeof parsed.ts !== "string" || typeof parsed.type !== "string") {
        continue;
      }
    } catch {
      continue;
    }
    const lineBytes = Buffer.byteLength(candidate, "utf8") + 1;
    if (retainedBytes + lineBytes > TELEMETRY_TARGET_ROTATED_BYTES) {
      break;
    }
    retainedReversed.push(candidate);
    retainedBytes += lineBytes;
  }

  retainedReversed.reverse();
  return `${retainedReversed.length > 0 ? `${retainedReversed.join("\n")}\n` : ""}${newLine}`;
}

function atomicWriteTelemetryFile(telemetryDir: string, targetPath: string, content: string): void {
  const tempName = `.access.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const tempPath = path.join(telemetryDir, tempName);
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  const fd = fs.openSync(tempPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow, 0o600);
  try {
    fs.writeSync(fd, content, undefined, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  try {
    // Re-verify target is absent or a regular non-symlink file before replacing.
    try {
      const stat = fs.lstatSync(targetPath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        fs.unlinkSync(tempPath);
        return;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        fs.unlinkSync(tempPath);
        return;
      }
    }
    fs.renameSync(tempPath, targetPath);
  } catch {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Ignore cleanup failure.
    }
  }
}

function acquireLock(lockDir: string): boolean {
  const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; attempt < TELEMETRY_LOCK_MAX_ATTEMPTS; attempt += 1) {
    try {
      fs.mkdirSync(lockDir, { mode: 0o700 });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        return false;
      }
      try {
        const stat = fs.lstatSync(lockDir);
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          return false;
        }
        if (Date.now() - stat.mtimeMs > TELEMETRY_LOCK_STALE_MS) {
          try {
            fs.rmdirSync(lockDir);
            continue;
          } catch {
            // Another process beat us to reclaim or recreated it.
          }
        }
      } catch {
        continue;
      }
      Atomics.wait(sleepBuffer, 0, 0, TELEMETRY_LOCK_WAIT_MS);
    }
  }
  return false;
}

function releaseLock(lockDir: string): void {
  try {
    const stat = fs.lstatSync(lockDir);
    if (!stat.isSymbolicLink() && stat.isDirectory()) {
      fs.rmdirSync(lockDir);
    }
  } catch {
    // Ignore lock cleanup errors.
  }
}
