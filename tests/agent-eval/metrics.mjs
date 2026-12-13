import { arms } from "./workspace.mjs";

// Keep aggregate usage only. Never persist the command text, responses or patches.
export function eventCounter(observer) {
  const metrics = { commands: 0, retrievalCommands: 0, input: null, cached: null, output: null };
  let complete = false;
  let failed = false;
  return {
    add(line) {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (!event || typeof event !== "object") return;
      if (event.type === "turn.completed") {
        complete = true;
        const usage = event.usage ?? {};
        for (const [key, field] of [["input", "input_tokens"], ["cached", "cached_input_tokens"], ["output", "output_tokens"]]) {
          if (Number.isSafeInteger(usage[field]) && usage[field] >= 0) metrics[key] = usage[field];
        }
      }
      if (event.type === "turn.failed") failed = true;
      if (event.type === "item.completed" && event.item?.type === "command_execution") {
        observer?.observe(event.item);
        metrics.commands++;
        if (/llmdoc\.js\b.*\b(tree|index|search|context|show)\b/.test(event.item.command ?? "")) metrics.retrievalCommands++;
      }
    },
    finish(code, timeout) {
      return { ...metrics, ...observer?.result(), status: timeout ? "timeout" : code === 0 && complete && !failed ? "completed" : "agent_error" };
    }
  };
}

export function summary(rows, groups = arms) {
  const outcomes = new Set(["pass", "fail"]);
  const median = (group, key) => {
    const values = group.map(row => row[key]).filter(Number.isFinite).sort((a, b) => a - b);
    if (values.length !== group.length || !values.length) return null;
    const mid = Math.floor(values.length / 2);
    return (values[mid] + values[values.length - 1 - mid]) / 2;
  };
  const scored = rows.filter(row => outcomes.has(row.status)).map(row => ({
    ...row,
    totalMs: Number.isFinite(row.ms) && Number.isFinite(row.preparationMs) ? row.ms + row.preparationMs : null,
    uncached: Number.isFinite(row.input) && Number.isFinite(row.cached) && row.input >= row.cached
      ? row.input - row.cached : null
  }));
  const baseline = scored.filter(row => row.arm === groups[0]);
  return groups.map(arm => {
    const group = rows.filter(row => row.arm === arm);
    const valid = scored.filter(row => row.arm === arm);
    const pairs = [];
    let wins = 0, losses = 0;
    for (const row of valid) {
      const other = baseline.find(b => b.task === row.task && b.repeat === row.repeat);
      if (!other) continue;
      const delta = {};
      for (const key of ["ms", "preparationMs", "totalMs", "input", "cached", "uncached", "output", "commands"]) {
        delta[key] = Number.isFinite(row[key]) && Number.isFinite(other[key]) ? row[key] - other[key] : null;
      }
      pairs.push(delta);
      if (row.status !== other.status) {
        if (row.status === "pass") wins++;
        else losses++;
      }
    }
    return {
      arm, attempts: group.length, scored: valid.length, passed: valid.filter(row => row.status === "pass").length,
      ...(valid.some(row => Object.hasOwn(row, "originalPassed")) ? {
        originalPassed: valid.filter(row => row.originalPassed).length,
        unmappedScored: valid.filter(row => typeof row.unmappedPassed === "boolean").length,
        unmappedPassed: valid.filter(row => row.unmappedPassed).length,
        originalOnly: valid.filter(row => row.originalPassed && row.unmappedPassed === false).length
      } : {}),
      errors: group.length - valid.length, pairs: pairs.length, unpaired: valid.length - pairs.length, wins, losses,
      deltaPreparationMs: median(pairs, "preparationMs"), deltaTotalMs: median(pairs, "totalMs"),
      deltaMs: median(pairs, "ms"), deltaInput: median(pairs, "input"), deltaCached: median(pairs, "cached"),
      deltaUncached: median(pairs, "uncached"), deltaOutput: median(pairs, "output"), deltaCommands: median(pairs, "commands")
    };
  });
}
