import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { run } from "./workspace.mjs";

// Drive the built CLI as a consumer. Git setup failures are infrastructure
// errors. A candidate that fails a contract gets the name of its first failure.
class Violation extends Error {}

export function grade(dir, task) {
  const fixture = fs.mkdtempSync(path.join(dir, "consumer-"));
  const git = (...args) => run(fixture, "git", args).trim();
  const read = file => fs.readFileSync(path.join(fixture, file), "utf8");
  const write = (file, text) => {
    const target = path.join(fixture, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  };
  const check = (name, ok) => { if (!ok) throw new Violation(name); };
  const invoke = args => {
    const result = spawnSync(process.execPath, [path.join(dir, "cli/dist/bin/llmdoc.js"), ...args], {
      cwd: fixture, encoding: "utf8", timeout: 15000, input: "",
      env: { PATH: process.env.PATH, HOME: fixture, TMPDIR: fixture, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }
    });
    if (result.error) throw result.error;
    return result;
  };
  const cli = (...args) => {
    const result = invoke(args);
    check("CLI " + args.join(" "), result.status === 0);
    return result.stdout;
  };
  cli.refuses = (...args) => invoke(args).status > 0;
  const json = (...args) => JSON.parse(cli("--json", ...args));
  git("init", "-q");
  git("config", "user.name", "Evaluation");
  git("config", "user.email", "evaluation@example.invalid");
  write(".gitignore", ".llmdoc-tmp/\n");
  for (const name of ["base", "flow"]) write(`src/${name}.ts`, "export const value = 1;\n");
  const doc = (name, edge = "") =>
    `---\ndescription: ${name} contract\nkind: guide\n${edge}code:\n  paths:\n    - src/${name}.ts\n---\n\n# ${name} contract\n`;
  write("llmdoc/core/base.mdx", doc("base"));
  write("llmdoc/flow.mdx", doc("flow", "relations:\n  requires: [core/base.mdx]\n"));
  write("llmdoc/map.mdx", "---\ndescription: Map contract\nkind: reference\nrelations:\n  related: [core/base.mdx]\n---\n# Map\n");
  git("add", ".");
  git("commit", "-qm", "initial");
  try {
    cli("init-state");
    cli("fingerprint", "--all");
    git("add", "llmdoc/meta.json");
    git("commit", "-qm", "ledger");
    cli("validate");
    task.check({ cli, json, git, write, read, check });
    return { passed: true };
  } catch (error) {
    if (error instanceof Violation) return { passed: false, failure: error.message };
    if (error instanceof SyntaxError) return { passed: false, failure: "invalid CLI JSON" };
    throw error;
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
}
