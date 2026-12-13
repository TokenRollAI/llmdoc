// Pin the parent commit and the fixed CLI tree separately. The CLI tree
// remains addressable even if the release branch is squash-merged unchanged.
const release = {
  base: "968a09a2c4bf368cf32f322dada4f6e957b04cd9",
  fixedCli: "5ba90e6c5f23bca1abc44527c677ef13e4f270a0" // e9dc3fa:cli
};
export const preload = ["architecture.mdx", "cli-runtime/state-and-validation.mdx"];
const retrieval = "cli-runtime/retrieval-and-mutation.mdx";
const state = "cli-runtime/state-and-validation.mdx";

export const cases = {
  relations: {
    ...release,
    prompt: "Local requires and related entries with ./ segments or backslashes pass validate but may disappear from index, context, reverse delta review and mv rewrites. Make these aliases behave like canonical paths across those commands. Preserve missing-target validation and external reference semantics.",
    evidence: [[state, "反向扩展"], [retrieval, "移动正文"]],
    expectedFailure: "canonical prerequisite",
    check({ cli, json, git, read, write, check }) {
      const file = "llmdoc/flow.mdx";
      write(file, read(file).replace("core/base.mdx", "./core/./base.mdx"));
      write("llmdoc/map.mdx", read("llmdoc/map.mdx").replace("core/base.mdx", "core\\base.mdx"));
      write("src/base.ts", "export const value = 2;\n");
      git("add", ".");
      git("commit", "-qm", "alias and source change");
      cli("validate");
      const context = json("context", "--files", "src/flow.ts");
      check("canonical prerequisite", context.prerequisites.some(d => d.path === "llmdoc/core/base.mdx"));
      check("reverse review", json("delta").needsReview.includes(file));
      const index = json("index").documents;
      check("canonical related ID", index.find(d => d.path === "llmdoc/map.mdx").relations.related[0] === "core/base.mdx");
      cli("mv", "core/base.mdx", "core/moved.mdx");
      check("rewrite both edges", [file, "llmdoc/map.mdx"].every(f => read(f).includes("core/moved.mdx")));
      cli("validate");
      write(file, read(file).replace("core/moved.mdx", "./absent.mdx"));
      check("reject missing target", cli.refuses("validate"));
    }
  },
  preflight: {
    base: "cb97db85a36c53cd4e88fadf89af043465162d6a",
    fixedCli: "0576a7ab67c888b4e53df6d04d00a8e2a98c015d", // e8e115b:cli
    prompt: "When llmdoc commit --all has documentation edits and a mapped source file is dirty, fingerprinting rejects the operation after a commit has already been created. Reject before staging or committing anything. Preserve unrelated staged work, allow a clean retry, and keep the existing two-commit success path.",
    evidence: [[state, "目标文档关联的实现代码"], [retrieval, "以 pathspec"]],
    expectedFailure: "unchanged HEAD",
    check({ cli, git, read, write, check }) {
      const file = "llmdoc/flow.mdx";
      write(file, read(file) + "\nNew contract.\n");
      write("notes.txt", "unrelated\n");
      git("add", "notes.txt");
      const source = read("src/flow.ts");
      write("src/flow.ts", source + "// dirty\n");
      const head = git("rev-parse", "HEAD");
      const staged = git("write-tree");
      const before = git("diff");
      check("reject dirty commit", cli.refuses("commit", "--all", "-m", "update"));
      check("unchanged HEAD", git("rev-parse", "HEAD") === head);
      check("unchanged index", git("write-tree") === staged);
      check("unchanged worktree", git("diff") === before);
      write("src/flow.ts", source);
      cli("commit", "--all", "-m", "update");
      check("two commits", git("rev-list", "--count", head + "..HEAD") === "2");
      check("unrelated staged file", git("diff", "--cached", "--name-only") === "notes.txt");
      cli("validate");
    }
  },
  summaries: {
    ...release,
    prompt: "Search and context telemetry attributes hits to local documents outside the returned page. Record only displayed local summary IDs, preserve the search hit count, and stop counting context summaries as active body reads in dream. Keep show and preload heat working, including the stale-document audit.",
    evidence: [[retrieval, "检索遥测"], ["workflows/prune-and-upgrade.mdx", "高频久未核验"]],
    expectedFailure: "visible context only",
    check({ cli, json, read, write, check }) {
      const meta = JSON.parse(read("llmdoc/meta.json"));
      for (const item of Object.values(meta.documents)) item.verifiedAt = "2020-01-01T00:00:00Z";
      write("llmdoc/meta.json", JSON.stringify(meta));
      const events = () => read(".llmdoc-tmp/telemetry/access.jsonl").trim().split("\n").map(line => JSON.parse(line));
      const ctx = json("context", "--files", "src/flow.ts", "src/base.ts", "--limit", "1");
      const owner = ctx.impacted[0].path.slice(7);
      const visible = (event, name) => event.docs.length === 1 && event.docs[0] === name;
      check("visible context only", visible(events().at(-1), owner));
      const first = json("search", "contract", "--limit", "1");
      const page = json("search", "contract", "--limit", "1", "--cursor", first.pagination.nextCursor);
      const entry = events().at(-1);
      check("search cursor", visible(entry, page.results[0].path.slice(7)));
      check("candidate count", entry.hitCount === first.pagination.totalItems && entry.hitCount > 1);
      const hot = () => json("dream", "--report", "--hot-threshold", "1").hotStaleDocs;
      check("no false heat", hot().length === 0);
      cli("show", owner);
      check("show heat", hot().some(d => d.path === "llmdoc/" + owner && d.activeReads === 1));
      write("llmdoc.config.json", JSON.stringify({ schema: "llmdoc.config/v1", startup: { preload: ["map.mdx"] } }));
      cli("hook", "session-start");
      check("preload heat", hot().some(d => d.path === "llmdoc/map.mdx" && d.preloadCount === 1));
    }
  }
};
