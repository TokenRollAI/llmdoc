---
name: dream
description: >-
  Explicit V3 offline consolidation pass (Harness cron friendly) that audits
  frequently accessed stale docs without git diff, clusters cross-session
  reflections into single owners, repairs search blind spots, trims startup
  preload bloat, and runs routing eval.
argument-hint: "[--window-days <n>] [--stale-days <n>] [summary]"
---

# /llmdoc:dream

Use this command for periodic offline memory consolidation — manually or triggered by an external Harness cron (Claude Code, Antigravity `/schedule`, Paradev automations). llmdoc does not run its own scheduler; Harness cron should gate with `npx -y @tokenroll/llmdoc dream --check --quiet` (exit `0` = quiet, skip LLM work; exit `2` = actionable signals, run `/llmdoc:dream`; exit `1` = workspace or ledger error, surface diagnostics without treating it as consolidation work).

Load the `llmdoc` skill before broad exploration. CLI commands below run as `npx -y @tokenroll/llmdoc <cmd>`.

## Authorization

An explicit `/llmdoc:dream` invocation authorizes this run to:

- read local telemetry, repository state, existing `llmdoc/` docs, and `.llmdoc-tmp/reflections/pending/`
- write verified updates to `llmdoc/`, `llmdoc/meta.json`, and `llmdoc.config.json` (when adjusting `startup.preload`)
- resolve consumed reflection candidates under `.llmdoc-tmp/reflections/`
- write scratch reports under `.llmdoc-tmp/investigations/`

This command does not authorize source-code edits. In unattended Harness cron runs where direct branch commits are not authorized or mapped source code is dirty, leave tracked files untouched and emit a concise review digest instead.

## Preconditions

- `git status -- llmdoc/` must be clean before the first formal write; when adjusting `startup.preload`, `git status -- llmdoc.config.json` must also be clean.
- Rollback means `git checkout -- llmdoc/` (plus deleting newly created files under `llmdoc/`, and `git checkout -- llmdoc.config.json` or removing a newly created `llmdoc.config.json` if this run edited it); never hand-edit files back.
- If `validate` or `eval` fails after writes and cannot be repaired in-run, roll back the entire write-set (`llmdoc/` and any run-owned `llmdoc.config.json` edits) before reporting failure.

## Workflow

1. Run mechanical consolidation scan:
   - Run `dream --report` (with optional `--window-days`, `--stale-days`, `--hot-threshold`).
   - Actionable strong signals (the same signals that make `dream --check` exit `2`) are hot stale docs, pending reflection clusters, recurring (`>= 2x`) search blind spots or unmapped probes, `startup.preload` exceeding `preloadBudgetTokens`, Borges abstraction risks, and growth exceeding the convergence gate.
   - `promoteCandidates` and within-budget `demoteCandidates` are advisory hints (they do not independently trigger `--check` exit `2`, so declined preload suggestions never spam cron); review them opportunistically during manual runs or active consolidation passes.
   - If `status` is `quiet` and this is an automated/cron run (or no advisory hints need manual action), stop immediately and report `no_change`.

2. Triage signals with `investigator` (for code verification) and `recorder` (for tracked doc edits):
   - **Hot stale docs (zero-diff audit)**: Verify frequently shown or preloaded docs against current source/tests even when `delta` is empty. Only `show` counts as an active read. A returned summary or startup injection does not prove the agent used the knowledge. Fix wrong premises; mark accurate docs verified unchanged.
   - **Cross-session reflection clusters**: Verify factual claims against code/tests, merge related candidates into one canonical owner (avoiding multi-page overwrite loss), and resolve consumed candidates only on success.
   - **Search blind spots & unmapped probes**: Use natural-language eval probes to catch incorrect rankings even when results exist. Improve owner `description` vocabulary or repair missing `code.paths` when real gaps exist; read [Knowledge Topology and Context Floor](../llmdoc/references/knowledge-topology.md) before topology changes.
   - **Preload budget & promotion/demotion**: Read [Startup Configuration](../llmdoc/references/startup-config.md) when `startup.preload` exceeds the soft budget or shows demote/promote candidates. Return low-frequency docs to progressive `description`/`tree` disclosure rather than inventing another preload format (or explicitly justify/adjust `startup.preloadBudgetTokens`).
   - **Borges abstraction risk**: Trim reconstructable source inventory from docs whose token size approaches their mapped source.

3. Gate and finalize:
   - Run `validate`.
   - Run `eval` when `llmdoc.probes.json` exists; repair routing regressions before committing.
   - Finalize tracked knowledge with `commit -m "<message>"` (adding `--verified <path...>` for audited unchanged hot docs, and `--refresh-convergence --convergence-source dream` when scale converged). Because `llmdoc commit` commits only `llmdoc/` and `llmdoc/meta.json`, commit any authorized `llmdoc.config.json` update separately with Git (or report it clearly if config commits are handed off to the user).
   - Dirty mapped source or detached HEAD causes `commit` to fail closed; never fabricate revisions.

## Result Contract

Report concisely:
- `dream --report` signals that triggered work (or `no_change` when quiet)
- hot docs audited (fixed vs verified unchanged)
- reflection clusters disposition (`promoted`, `already_covered`, `dismissed`, or `pending`)
- blind spots, preload adjustments, and Borges trims applied
- `validate`, `eval`, `commit`, and any separate `llmdoc.config.json` outcomes (or why finalization produced a review digest instead)
