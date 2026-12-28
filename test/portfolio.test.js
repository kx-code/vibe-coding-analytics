import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { collectPortfolio, runPortfolio, summarizeFunnel } from "../src/portfolio.js";
import { renderPortfolio } from "../src/portfolio-html.js";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vca-portfolio-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  function file(rel, value = "") {
    const absolute = path.join(dir, rel);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, typeof value === "string" ? value : JSON.stringify(value));
    return absolute;
  }
  return { dir, file };
}

const funnel = {
  source: "Product counts", from: "2026-11-30", to: "2026-12-27",
  steps: [{ name: "Start", users: 50 }, { name: "Activate", users: 10 }, { name: "Return", users: 2 }],
};

test("portfolio keeps one row per root, ignores copies and only reports static evidence", async (t) => {
  const { dir, file } = fixture(t);
  file("team/site/package.json", {
    scripts: { ci: "node never-run-this.js", "verify:fast": "tsc" },
    dependencies: { "react-dom": "*", "web-vitals": "*", "@axe-core/playwright": "*" },
  });
  file("team/site/apps/admin/package.json", { scripts: { deploy: "private command" } });
  file("team/site/AGENTS.md", "任务");
  file("team/site/.env", "private content");
  file("team/site/.github/workflows/release.yml", "private contents\n# npm test\n- run: npm ci\n- run: npm run deploy");
  file("team/api/.github/workflows/check.yml", "- run: go test ./...");
  file("team/site/tests/home.test.ts");
  file("team/site/dist/tests/visual.test.ts");
  file("team/site/node_modules/demo/design.md");
  file("team/site/.worktrees/temp/DESIGN.md");
  file("team/api/go.mod");
  file("team/api/Makefile", "check:\n\tgo test ./...\n");
  file("team/api/tests/__init__.py");
  file("elsewhere/.git", "gitdir: ../not-a-primary-checkout");
  file("elsewhere/package.json", {});
  file("node_modules/third-party/package.json", {});
  file("archives/past/package.json", {});
  const report = await collectPortfolio({ cwd: dir });
  assert.deepEqual(report.projects.map((p) => p.name), ["team/api", "team/site"]);
  const [api, site] = report.projects;
  assert.equal(api.signals.validation, "Makefile#check");
  assert.equal(api.signals.tests, undefined);
  assert.equal(site.kind, "web");
  assert.equal(site.signals.performance, "web-vitals");
  assert.equal(site.signals.accessibility, "@axe-core/playwright");
  assert.equal(site.signals.validation, "package.json#ci");
  assert.equal(site.signals.fast, "verify:fast");
  assert.equal(site.signals.design, undefined);
  assert.equal(site.signals.visual, undefined);
  assert.equal(site.instructionBytes, 6);
  assert.equal(report.summary.withFunnel, 0);
  assert.equal(report.summary.withTests, 1);
  assert.equal(report.summary.withWorkflow, 2);
  assert.equal(site.signals.ci, undefined);
  assert.equal(api.signals.ci, ".github/workflows/check.yml");
  assert.equal(report.summary.withCI, 1);
  assert.equal(report.telemetry, undefined);
  assert.equal(site.usage, undefined);
  assert.doesNotMatch(JSON.stringify(report), /private|never-run|vca-portfolio-|\.env/);
  await assert.rejects(collectPortfolio({ cwd: dir, depth: 1 }), /No project roots/);
});

test("explicit project list is relative to its file, isolates malformed or missing roots, rejects aliases shared by two projects", async (t) => {
  const { file } = fixture(t);
  file("bad/package.json", "malformed");
  file("mobile/settings.gradle.kts");
  file("mobile/app/src/main/AndroidManifest.xml");
  file("mobile/scripts/validate.py");
  file("mobile/apps/a/package.json", { scripts: { ci: "check something" } });
  const projects = file("meta/list.json", ["../bad", "../missing", {
    path: "../mobile", goal: "Confirm activation", funnel, aliases: ["../alt"],
  }]);
  const r = await collectPortfolio({ projects });
  assert.equal(r.summary.partial, 1);
  assert.equal(r.summary.unavailable, 1);
  assert.equal(r.summary.withFunnel, 1);
  const mobile = r.projects[0];
  assert.equal(mobile.name, "mobile");
  assert.equal(mobile.kind, "mobile");
  assert.equal(mobile.signals.validation, "scripts/validate.py");
  assert.match(mobile.actions[0], /40 fewer/);
  assert.doesNotMatch(await runPortfolio(["--projects", projects]), /undefined|meta\/list/);
  const bad = file("dup.json", [{ path: "app", aliases: ["copy"] }, "./copy"]);
  await assert.rejects(collectPortfolio({ projects: bad }), /Duplicate/);
});

test("catalog boundaries isolate nested markers and excluded usage, including telemetry aliases", async (t) => {
  const { dir, file } = fixture(t);
  t.mock.method(os, "homedir", () => dir);
  const parent = path.join(dir, "suite");
  const alias = path.join(dir, "previous");
  const active = path.join(parent, "apps", "live");
  const archived = path.join(parent, "apps", "old");
  file("suite/apps/live/design.md");
  file("suite/apps/old/hidden.test.js");
  for (const [cwd, tokens] of [[parent, 1], [alias, 2], [active, 4], [archived, 8], [path.join(alias, "old"), 16]]) {
    file(".claude/projects/" + cwd.replace(/[^a-z0-9]/gi, "-") + "/sample.jsonl", { cwd, usage: { input_tokens: tokens } });
  }
  const report = await collectPortfolio({
    projects: [{ path: parent, aliases: [alias] }, { path: active }],
    excludedRoots: [archived, path.join(alias, "old")], telemetry: true, source: "claude",
  });
  const suite = report.projects.find((p) => p.name === "suite");
  const live = report.projects.find((p) => p.name === "live");
  assert.equal(suite.usage.totalTokens, 3);
  assert.equal(live.usage.totalTokens, 4);
  assert.equal(report.summary.totalTokens, 7);
  assert.equal(suite.signals.tests, undefined);
  assert.equal(suite.signals.design, undefined);
  assert.equal(live.signals.design, "design.md");
});

test("ordered user counts use step denominators and preserve unknown vs zero", () => {
  const result = summarizeFunnel(funnel);
  assert.deepEqual(result.steps.map((s) => s.rate), [null, 0.2, 0.2]);
  assert.equal(result.completion, 0.04);
  assert.deepEqual(result.largestDrop, { from: "Start", to: "Activate", lost: 40 });
  const counts = (nums) => summarizeFunnel({ ...funnel, steps: nums.map((users, i) => ({ name: String(i), users })) });
  assert.equal(counts([9, 0, 0]).completion, 0);
  assert.equal(counts([0, 0]).completion, null);
  assert.equal(counts([2, 2]).largestDrop, null);
  for (const nums of [[3, 4], [4, -1], [2], [2, 1.5], [5, "1"]]) assert.throws(() => counts(nums));
  assert.throws(() => summarizeFunnel({ ...funnel, from: "2026-02-30" }));
  assert.throws(() => summarizeFunnel({ ...funnel, from: "2026-12-29" }));
});

test("historical runs are opt-in data and cannot turn a static marker into a verified result", async (t) => {
  const { file } = fixture(t);
  file("site/package.json", { scripts: { validate: "node check.js" } });
  const run = { date: "2026-12-01", check: "type check", result: "fail", evidence: "<revision>", extra: "private" };
  const projects = file("checks.json", [{ path: "site", runs: [run] }]);
  const report = await collectPortfolio({ projects });
  assert.equal(report.summary.withRuns, 1);
  assert.equal(report.projects[0].runs[0].result, "fail");
  assert.doesNotMatch(JSON.stringify(report), /private/);
  assert.match(renderPortfolio(report), /&lt;revision&gt;/);
  file("checks.json", [{ path: "site", runs: [{ ...run, evidence: "" }] }]);
  await assert.rejects(collectPortfolio({ projects }), /evidence/);
});

test("HTML escapes public labels and imported data, has no external resources", async (t) => {
  const { file } = fixture(t);
  const name = '</summary><img src="https://invalid.test"><script>bad()</script>';
  const projects = file("projects.json", [{ path: "gone", name, goal: name, group: name, funnel: { ...funnel, source: name } }]);
  const report = await collectPortfolio({ projects });
  const html = renderPortfolio(report);
  assert.match(html, /&lt;img/);
  assert.match(html, /default-src 'none'/);
  assert.doesNotMatch(html, /<img|<script[^>]*src=|<link|<script>bad/);
  assert.equal(html.match(/<script>/g).length, 1);
  assert.match(html, /<progress/);
});

test("brief and full CLI reports agree, portfolio rejects writes and invalid modes", async (t) => {
  const { dir, file } = fixture(t);
  file("package.json", { scripts: { validate: "echo placeholder" } });
  const cli = fileURLToPath(new URL("../bin/vibe-coding-analytics.js", import.meta.url));
  const invoke = (command, format) => JSON.parse(execFileSync(process.execPath,
    [cli, command, "--cwd", dir, "--format", format], { encoding: "utf8" }));
  const full = invoke("scan", "json");
  const brief = invoke("scan", "brief");
  assert.deepEqual(brief.missing, full.checks.filter((c) => !c.ok && !c.na).map((c) => c.area));
  assert.deepEqual(brief.warnings, full.warnings.map((w) => w.code));
  assert.equal(brief.score, full.score);
  assert.ok(!("files" in brief));
  const p = invoke("portfolio", "brief");
  assert.equal(p.summary.withValidation, 0);
  assert.deepEqual(p.focus, []);
  assert.deepEqual(fs.readdirSync(dir), ["package.json"]);
  for (const args of [["--write"], ["--days", "7"], ["--depth", "9"], ["--format", "xml"], ["--telemetry", "--days", "-1"],
    ["--projects", "file", "--cwd", "dir"]]) await assert.rejects(runPortfolio(args));
});
