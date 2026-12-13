import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { formatPassage } from "../../cli/dist/commands/task-context.js";
import { preload } from "./cases.mjs";

export const root = fileURLToPath(new URL("../../", import.meta.url));
export const arms = ["off", "ondemand", "preload", "curated"];
// npm run prepends the current checkout's binaries. A trial must not pick up
// today's llmdoc when working on a historical CLI.
export const toolPath = process.env.PATH.split(path.delimiter)
  .filter(entry => path.isAbsolute(entry) && !entry.startsWith(root))
  .join(path.delimiter);

export function temporary() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "llmdoc-eval-")));
}

export function run(cwd, command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd, timeout: 30000, maxBuffer: 16 * 1024 * 1024, encoding: "utf8",
    env: {
      PATH: toolPath, HOME: cwd, TMPDIR: cwd, LANG: "en_US.UTF-8",
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull, GIT_TERMINAL_PROMPT: "0"
    },
    ...options
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args[0]} failed: ${String(result.stderr || result.stdout).slice(0, 500)}`);
  return result.stdout;
}

// Only immutable Git objects are exported. No checkout, parent history, user
// config, local traces, repo plugins, or hidden grading tests enter the task.
export function prepare(dir, revision, { knowledge = false, fixedCli = false } = {}) {
  const files = fixedCli ? ["--prefix=cli/", revision] : [revision, "cli", ...(knowledge ? ["llmdoc"] : [])];
  const archive = run(root, "git", ["archive", ...files], { encoding: null });
  run(dir, "tar", ["-xf", "-"], { input: archive });
  const installed = fs.existsSync(path.join(root, "cli/node_modules/typescript")) ? "cli/node_modules" : "node_modules";
  const deps = path.join(root, installed);
  if (!fs.existsSync(path.join(deps, "typescript/bin/tsc"))) throw new Error("Install development dependencies with npm ci first.");
  fs.cpSync(deps, path.join(dir, "cli/node_modules"), {
    recursive: true, verbatimSymlinks: true,
    filter: src => !["@tokenroll", ".vite", ".cache"].includes(path.basename(src))
      && src !== path.join(deps, ".bin/llmdoc")
  });
}

export function build(dir) {
  run(path.join(dir, "cli"), process.execPath, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json"]);
}

// Use only the task text and the snapshot. The grader's evidence annotations
// and the reference patch are deliberately not inputs to the selector.
export function taskSelection(dir, description) {
  const bin = path.join(root, "cli/dist/bin/llmdoc.js");
  return JSON.parse(run(dir, process.execPath, [bin, "context", "--task", description, "--json"]));
}

export function selectionIdentity(selection) {
  const code = createHash("sha256");
  for (const file of ["commands/task-context", "lib/search", "lib/markdown", "lib/routing", "lib/workspace", "lib/read-review", "lib/git", "lib/state"]) {
    code.update(fs.readFileSync(path.join(root, "cli/dist", file + ".js")));
  }
  return {
    selectorVersion: JSON.parse(fs.readFileSync(path.join(root, "cli/package.json"), "utf8")).version,
    selectorSha256: code.digest("hex"),
    selectionSha256: createHash("sha256").update(JSON.stringify(selection.passages)).digest("hex")
  };
}

export function taskPrompt(dir, task, arm, selection) {
  const instructions = [
    task.prompt,
    "Work only in this historical snapshot. Only edits to cli/src/**/*.ts will be evaluated.",
    "Use local tools only, no package installation, network, external workspaces, commits or delegation.",
    "The CLI has been built. Run npm --prefix cli run build to rebuild. Check your fix before finishing."
  ];
  if (arm !== "off") {
    instructions.push("Historical repository knowledge is available on demand. Before broad exploration use node cli/dist/bin/llmdoc.js with tree, search, context --files, or show. Check claims against this source snapshot.");
    if (arm === "adaptive") {
      for (const item of selection.passages) {
        instructions.push(formatPassage(item));
      }
    } else if (arm !== "ondemand") {
      const ids = arm === "preload" ? preload : task.evidence.map(([id]) => id);
      const docs = JSON.parse(run(dir, process.execPath,
        ["cli/dist/bin/llmdoc.js", "--json", "show", ...ids, "--budget", "50000"])).documents;
      if (docs.length !== ids.length) throw new Error("Incomplete historical context");
      docs.forEach(({ path: id, body }, i) => {
        const text = arm === "preload" ? body : body.split(/\n\s*\n/).find(p => p.includes(task.evidence[i][1]));
        if (!text) throw new Error(`Missing historical evidence in ${id}`);
        instructions.push(`Historical reference (${id})\n${text}`);
      });
    }
  }

  return instructions.join("\n\n");
}
