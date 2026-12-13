---
name: llmdoc
description: >-
  Default V3 operating skill for llmdoc-enabled projects. Route discovery —
  selecting task context, checking evidence, locating contracts, judging blast radius, configuring
  llmdoc.config.json (preload, budget, reminders, external @source/ mounts),
  running llmdoc eval probes, or offline /llmdoc:dream consolidation —
  through the llmdoc CLI instead of broad file crawling.
allowed-tools: 'Read, Glob, Grep, Bash, Write, Edit, WebSearch, WebFetch'
---

# /llmdoc

Use `npx -y @tokenroll/llmdoc <cmd>` to retrieve durable architecture, constraints, and working agreements from V3 `llmdoc/` projects.

## Retrieval Gate

Before broad discovery (and when entering a new subsystem), pick one CLI entry point matching your intent:

| Intent | Entry point |
|---|---|
| Concept, contract, exact filename or stem, or "where is X?" | `search <query>` |
| Optional local excerpts for a specific task | `context --task "<short non-sensitive description>"` |
| Owners and blast radius of source files | `context --files <path...>` |
| Cold start or unclear scope | `tree` |
| Known topic, source, or kind | `index --topic <topic\|@source>` / `--kind <kind>` |
| Bodies of identified docs (local or `@source/`) | `show <path...>` |

Use task context only when excerpts can replace a lookup. Do not add it to routine retrieval. If empty or incomplete, use search or file routing. Check the source before applying a rule. Skip this step when startup already supplied enough evidence.

Once llmdoc narrows the working set, use native tools for live facts (source text, line numbers, tests, git state). Treat `code.paths` snippets as file hints. Check `missingPrerequisites` for gaps before relying on a dependency chain. When startup, `show` or task excerpts flag review, verify the relevant source or prerequisite before relying on the rule. Silence does not prove correctness. Stop retrieving once context is sufficient.

Maintenance commands are not routine retrieval: use `delta` for `/llmdoc:update`, `dream --report` / `dream --check` for `/llmdoc:dream` (and external Harness cron), and `eval` for `llmdoc.probes.json`.

## CLI & Operating Rules

- Never add `@tokenroll/llmdoc` to the project's `package.json`/lockfile, and never call bare `npx llmdoc`. Pin with `@<version>` when reproducibility matters.
- Local scratch notes and fail-open access telemetry live under `.llmdoc-tmp/` (telemetry is only persisted when `.llmdoc-tmp/telemetry/access.jsonl` is gitignored and untracked in Git). Zero-hit and CJK fallback queries can be stored locally for rechecks. Keep sensitive data out of queries.
- Stable `llmdoc/` writes belong to `recorder`; `llmdoc/meta.json` changes go through CLI only (`new`, `adopt`, `mv`, `fingerprint`, `commit`).
- Align with the user before non-trivial edits. If `llmdoc/` is missing, suggest `/llmdoc:init`.
- Finish durable code changes with `/llmdoc:update`; run periodic offline consolidation with `/llmdoc:dream` (or via Harness cron gated by `dream --check --quiet`). Never suggest `/llmdoc:upgrade` unless explicitly requested.
- For topology, routing, or `llmdoc.probes.json`, read [Knowledge Topology](references/knowledge-topology.md).
- For `llmdoc.config.json` (reminders, `startup.preload`, `preloadBudgetTokens`, external `@source/`), read [Startup Configuration](references/startup-config.md). External `@source/` docs are read-only; refresh with `status --refresh`.

## Reflection Gate

Capture a lesson when work exposes reusable insight that prevents future mistakes (durable user correction, verified false assumption, major rework, or missing signal). Skip transient errors, typos, speculation, and one-off preferences.

Pass compact evidence to `reflector` while fresh; it writes a privacy-safe candidate under `.llmdoc-tmp/reflections/pending/` (never transcripts or tracked docs). At task end, name the lesson and offer `/llmdoc:update --reflection <path>` or let `/llmdoc:dream` consolidate it later.

## Continuation & Roles

Preserve concise `LLMDOC_STATE` across compaction (goal, read docs, invariants, decisions, next action, risks, pending candidates) and resume without replaying prior reads.

- `investigator`: scoped current-state evidence under `.llmdoc-tmp/`
- `reflector`: privacy-safe candidates under `.llmdoc-tmp/reflections/pending/`
- `recorder`: sole writer of tracked `llmdoc/` knowledge
