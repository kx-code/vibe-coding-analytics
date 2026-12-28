import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { mergePortfolios } from "../src/merge-portfolios.js";
import { runPortfolio } from "../src/portfolio.js";

function fixture(device, hour = "18") {
  const usage = {
    sessions: 1, totalTokens: 100, toolCalls: 5, pollingCalls: 1, oversizedCalls: 2, oversizedKB: 12,
    skippedRollouts: 0, breakdownSessions: 1, uncachedInput: 10, cacheReads: 85, outputTokens: 5,
  };
  return { device, report: {
    generatedAt: "2026-12-28T" + hour + ":00:00.100Z",
    telemetry: { days: 7, sources: ["codex"] },
    projects: [{ name: "Shared", kind: "tool", instructionBytes: 15, signals: { tests: "unit.test.js" }, usage }],
    notes: [],
  } };
}

test("device snapshots keep separate project identities and collection times", () => {
  const pc = fixture("PC");
  const mac = fixture("Mac", "19");
  mac.report.telemetry.sources = ["claude"];
  const row = pc.report.projects[0];
  row.signals.scripts = "private";
  row.usage.titles = ["private"];
  row.credentials = "private";
  row.actions = ["private"];
  pc.report.notes = ["private"];
  row.runs = [{ check: "checks", date: "2026-12-28", result: "pass", evidence: "fixture", raw: "private" }];
  row.funnel = { from: "2026-12-01", to: "2026-12-28", source: "example", completion: 1,
    steps: [{ name: "open", users: 20 }, { name: "save", users: 2, raw: "private" }] };
  const r = mergePortfolios([pc, mac]);
  assert.deepEqual(r.telemetry, { days: 7, sources: ["claude", "codex"] });
  assert.deepEqual(r.projects.map((p) => [p.group, p.name, p.collectedAt]), [
    ["PC", "Shared", pc.report.generatedAt], ["Mac", "Shared", mac.report.generatedAt],
  ]);
  assert.equal(r.projects[0].funnel.completion, 0.1);
  assert.doesNotMatch(JSON.stringify(r), /private/);
  assert.equal(row.group, undefined);
});

test("unknown, partial or incompatible coverage never becomes a combined zero", () => {
  const pc = fixture("PC");
  for (const change of [
    (r) => { delete r.telemetry; delete r.projects[0].usage; },
    (r) => { r.telemetry.sources = []; },
    (r) => { delete r.projects[0].usage; },
    (r) => { r.telemetry.days = 30; },
    (r) => { r.generatedAt = "2026-11-01T00:00:00Z"; },
  ]) {
    const mac = fixture("Mac");
    change(mac.report);
    const r = mergePortfolios([pc, mac]);
    assert.equal(r.telemetry, undefined);
    assert.match(r.notes.join(" "), /No combined/);
    assert.equal(r.projects[0].usage.sessions, 1);
    if (!mac.report.telemetry?.sources.length) assert.equal(r.projects[1].usage, undefined);
  }
  delete pc.report.telemetry;
  pc.report.projects = [{ kind: "unknown", name: "Gone", unavailable: true }];
  const r = mergePortfolios([pc]);
  assert.equal(r.telemetry, undefined);
  assert.equal(r.projects[0].unavailable, true);
  assert.equal(r.projects[0].usage, undefined);
});

test("reject duplicate devices, repeated project labels and malformed fields", () => {
  assert.throws(() => mergePortfolios([fixture("PC"), fixture(" pc ")]), /Duplicate device/);
  for (const change of [
    (r) => { r.projects.push(r.projects[0]); },
    (r) => { r.generatedAt = "2026-02-30T12:00:00Z"; },
    (r) => { r.telemetry.days = -1; },
    (r) => { r.projects[0].usage.totalTokens = "100"; },
    (r) => { r.projects[0].usage.uncachedInput = 999; },
    (r) => { r.projects[0].runs = [{ date: "<script>", result: "pass", check: "a", evidence: "b" }]; },
    (r) => { r.projects[0].signals.validation = {}; },
  ]) {
    const input = fixture("PC");
    change(input.report);
    assert.throws(() => mergePortfolios([input]));
  }
});

test("offline CLI merges only allowed rows, escapes labels and recomputes summaries", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vca-merge-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const args = [];
  for (const device of ["PC", "Mac"]) {
    const { report } = fixture(device);
    report.summary = { totalTokens: 999 };
    report.projects[0].goal = "<script>bad()</script>";
    const file = path.join(dir, device + ".json");
    fs.writeFileSync(file, JSON.stringify(report));
    args.push("--report", device + "=" + file);
  }
  const result = JSON.parse(await runPortfolio([...args, "--format", "json"]));
  assert.equal(result.summary.totalTokens, 200);
  assert.equal(result.summary.projects, 2);
  const html = await runPortfolio([...args, "--format", "html"]);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>bad/);
  await assert.rejects(runPortfolio([...args, "--telemetry"]), /offline/);
});
