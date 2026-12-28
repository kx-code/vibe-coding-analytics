import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyzeForTest } from "../src/cli.js";

function fixture(t) {
  // A Git hook may start tests with its own index/worktree in the environment.
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"]) {
    const previous = process.env[key];
    if (previous === undefined) continue;
    delete process.env[key];
    t.after(() => { process.env[key] = previous; });
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vca-git-index-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cwd = path.join(tmp, "repo");
  fs.mkdirSync(cwd);
  const git = (...args) => execFileSync("git", args, { cwd, stdio: "pipe" });
  git("init", "-q");
  function write(name, text = "") {
    const file = path.join(cwd, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return { tmp, cwd, git, write };
}

test("index checks stay relative to the scanned subdirectory and skip nested repositories", (t) => {
  const { cwd, git, write } = fixture(t);
  write("app/ui/AGENTS.md");
  write("app/ui/env.d.ts");
  write("outside/tsconfig.json");
  git("add", "-f", "--", "app/ui/AGENTS.md");
  write("app/ui/nested/CLAUDE.md");
  git("-C", "app/ui/nested", "init", "-q");
  write("app/ui/submodule/.git", "gitdir: ../metadata\n");
  write("app/ui/submodule/jsconfig.json");
  assert.deepEqual(analyzeForTest(path.join(cwd, "app")).untrackedHarness, ["ui/env.d.ts"]);
});

test("index checks preserve literal paths, Unicode and whitespace", (t) => {
  const { cwd, git, write } = fixture(t);
  for (const name of ["-leading.d.ts", "dir with spaces/声明.d.ts", "[component]/tsconfig.json", "a.d.ts"]) write(name);
  if (process.platform !== "win32") write("line\nbreak.d.ts");
  git("add", "-f", "--", ".");
  // A glob pathspec could mistake the tracked a.d.ts for this literal name.
  write("[a].d.ts");
  assert.deepEqual(analyzeForTest(cwd).untrackedHarness, ["[a].d.ts"]);
});

test("large scans read the index once and detect anchors across the full list", (t) => {
  const { tmp, cwd, git, write } = fixture(t);
  const names = Array.from({ length: 180 }, (_, i) => String(i).padStart(3, "0") + "-" + "x".repeat(100) + ".d.ts");
  for (const name of names.slice(1, -1)) write(name);
  git("add", "-f", "--", ".");
  write(names[0]);
  write(names.at(-1));
  const trace = path.join(tmp, "trace.jsonl");
  const previous = process.env.GIT_TRACE2_EVENT;
  try {
    process.env.GIT_TRACE2_EVENT = trace;
    const { untrackedHarness } = analyzeForTest(cwd);
    assert.deepEqual(untrackedHarness.sort(), [names[0], names.at(-1)]);
  } finally {
    if (previous === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = previous;
  }
  if (fs.existsSync(trace)) {
    const events = fs.readFileSync(trace, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const queries = events.filter((e) => e.event === "start" && e.argv.includes("ls-files"));
    assert.equal(queries.length, 1, "one index read per scan");
  }
});
