import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { baseline, checkActivity, packSnapshot, preparePair, publishPair, snapshot, unpackSnapshot }
  from "../src/paired-portfolio.js";
import { collectPortfolio } from "../src/portfolio.js";

const devices = ["PC", "Mac"];
const stamp = "2026-06-20T10:15:00.000Z";
const now = Date.parse(stamp);
const activity = { capturedAt: stamp, days: 7, projects: devices.map((device) => ({
  device, name: "app", projectThreads: 3, activeWithin7d: 1, latest: stamp, threadId: "PRIVATE",
})) };
function sample() {
  return { generatedAt: stamp, telemetry: { days: 7, sources: ["codex"] }, notes: ["PRIVATE"],
    projects: [{ name: "app", kind: "web", path: "PRIVATE", actions: ["PRIVATE"], instructionBytes: 5,
      signals: { tests: "test.js", other: "PRIVATE" }, usage: { sessions: 1, totalTokens: 100, toolCalls: 2,
        pollingCalls: 0, oversizedCalls: 0, oversizedKB: 0, skippedRollouts: 0, breakdownSessions: 1,
        uncachedInput: 60, cacheReads: 30, outputTokens: 10, other: "PRIVATE" } }] };
}
const pair = (reports = [sample(), sample()], expected) => preparePair(devices, activity, reports, expected, now);
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vca-pair-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("paired reports retain separate device scopes and discard private properties", () => {
  const result = pair();
  assert.equal(result.report.summary.totalTokens, 200);
  assert.equal(result.report.projects[1].t3.updated, 1);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  assert.match(result.html, /近七天/);
});

test("stale, missing, invalid, duplicate and unsafe scopes stop before collection", () => {
  assert.throws(() => checkActivity(activity, devices, now + 1800001), /Stale/);
  assert.throws(() => checkActivity(activity, devices, now - 60001), /Stale/);
  for (const list of [["PC", "pc"], ["../escape", "Mac"], ["portfolio", "PC"], [null, "Mac"]]) {
    assert.throws(() => checkActivity(activity, list, now), /devices/);
  }
  const [row] = activity.projects;
  for (const projects of [[row], [row, row], [{ ...row, activeWithin7d: 4 }, activity.projects[1]]]) {
    assert.throws(() => checkActivity({ ...activity, projects }, devices, now));
  }
});

test("snapshots cannot omit a project, mix dates, or silently publish unavailable data", () => {
  for (const change of [{ name: "outside" }, { unavailable: true }, { partial: true }, { usage: undefined }]) {
    const bad = sample();
    Object.assign(bad.projects[0], change);
    assert.throws(() => pair([sample(), bad]));
  }
  assert.throws(() => pair([sample(), { ...sample(), generatedAt: "2026-06-19T10:15:00.000Z" }]));
  assert.throws(() => pair([sample(), { ...sample(), telemetry: undefined }]));
  assert.throws(() => pair([sample(), { ...sample(), telemetry: { days: 2, sources: ["codex"] } }]));
  assert.throws(() => pair([sample()]));
});

test("delta receipt round trips, sends changed metadata, detects wrong baseline and corrupt counters", () => {
  const clean = snapshot("Mac", sample(), activity);
  const full = packSnapshot("Mac", clean);
  const delta = packSnapshot("Mac", clean, baseline("Mac", sample()));
  assert.equal(full.rows.length, 1);
  assert.equal(delta.rows, undefined);
  for (const wire of [delta, full]) {
    const parsed = unpackSnapshot("Mac", JSON.parse(JSON.stringify(wire)), sample(), activity);
    assert.equal(pair([sample(), parsed], pair().checksum).checksum, pair().checksum);
  }
  const changed = sample();
  changed.projects[0].goal = "updated";
  const other = unpackSnapshot("Mac", delta, changed, activity);
  assert.throws(() => pair([sample(), other], pair().checksum), /checksum/);
  assert.throws(() => unpackSnapshot("Mac", delta, null, activity));
  delta.stats[0][0] = -1;
  assert.throws(() => unpackSnapshot("Mac", delta, sample(), activity));
});

test("publish keeps prior dashboard on an interrupted stage, a busy writer or a stale replay", (t) => {
  const dir = temp(t);
  const html = path.join(dir, "portfolio.html");
  fs.writeFileSync(html, "previous");
  fs.mkdirSync(path.join(dir, "Mac.json"));
  assert.throws(() => publishPair(dir, pair()));
  assert.equal(fs.readFileSync(html, "utf8"), "previous");
  assert.equal(fs.readdirSync(dir).length, 2);
  fs.rmdirSync(path.join(dir, "Mac.json"));
  const lock = path.join(dir, ".portfolio-write.lock");
  fs.writeFileSync(lock, "");
  assert.throws(() => publishPair(dir, pair()), /EEXIST/);
  fs.unlinkSync(lock);
  publishPair(dir, pair());
  assert.equal(fs.readFileSync(html, "utf8"), pair().html);
  fs.writeFileSync(path.join(dir, "t3-active.json"), JSON.stringify({ capturedAt: new Date(now + 1).toISOString() }));
  assert.throws(() => publishPair(dir, pair()), /newer/);
  assert.equal(fs.readFileSync(html, "utf8"), pair().html);
});

test("local catalog stays private and excludes archived projects before inspection", async (t) => {
  const dir = temp(t);
  const projects = path.join(dir, "projects.json");
  fs.writeFileSync(projects, JSON.stringify([{ path: dir, name: "a" }, { path: "./missing", name: "b" }]));
  const result = await collectPortfolio({ projects, includeNames: ["a"] });
  assert.equal(result.projects.length, 1);
  assert.equal(result.summary.unavailable, 0);
  await assert.rejects(collectPortfolio({ projects, includeNames: ["c"] }), /approved/);
});

test("finish is read-only by default and publishes only a matching written receipt", (t) => {
  const dir = temp(t);
  const date = new Date().toISOString();
  const live = { ...activity, capturedAt: date };
  const local = { ...sample(), generatedAt: date };
  const pending = path.join(dir, "sync-pending.json");
  fs.writeFileSync(pending, JSON.stringify({ activity: live, report: local }));
  const script = fileURLToPath(new URL("../scripts/sync-portfolio.js", import.meta.url));
  const run = (data, ...flags) => spawnSync(process.execPath, [script, "finish", "--dir", dir,
    "--local", "PC", "--peer", "Mac", ...flags], { input: JSON.stringify(data), encoding: "utf8" });
  const receipt = { written: true, capturedAt: date, packet: packSnapshot("Mac", local),
    checksum: preparePair(devices, live, [local, local]).checksum };
  assert.notEqual(run({ ...receipt, written: false }, "--write").status, 0);
  assert.notEqual(run({ ...receipt, checksum: "a".repeat(64) }, "--write").status, 0);
  const preview = run(receipt);
  assert.equal(preview.status, 0, preview.stderr);
  assert.deepEqual(fs.readdirSync(dir), ["sync-pending.json"]);
  const write = run(receipt, "--write");
  assert.equal(write.status, 0, write.stderr);
  assert.equal(fs.existsSync(pending), false);
  assert.equal(fs.existsSync(path.join(dir, "portfolio.html")), true);
  assert.notEqual(run(receipt, "--write").status, 0);
});

test("an old finish cannot publish or unlink a new pending request", (t) => {
  const dir = temp(t);
  const current = { activity, requestId: "current" };
  const pending = path.join(dir, "sync-pending.json");
  fs.writeFileSync(pending, JSON.stringify(current));
  assert.throws(() => publishPair(dir, pair(), undefined, { activity, requestId: "old" }), /newer request/);
  assert.deepEqual(JSON.parse(fs.readFileSync(pending, "utf8")), current);
  assert.deepEqual(fs.readdirSync(dir), ["sync-pending.json"]);
  publishPair(dir, pair(), undefined, current);
  assert.equal(fs.existsSync(pending), false);
});

test("a mid-publication rename failure restores all previous bytes and leaves its receipt available", (t) => {
  const dir = temp(t);
  const files = ["PC.json", "Mac.json", "portfolio.json", "portfolio.html"];
  for (const name of files) fs.writeFileSync(path.join(dir, name), "previous " + name);
  const pending = path.join(dir, "sync-pending.json");
  const request = { activity };
  fs.writeFileSync(pending, JSON.stringify(request));
  const original = fs.renameSync;
  let failed = false;
  try {
    fs.renameSync = (from, to) => {
      if (path.basename(to) === "portfolio.html" && !failed) {
        failed = true;
        throw new Error("synthetic write failure");
      }
      return original(from, to);
    };
    assert.throws(() => publishPair(dir, pair(), undefined, request), /synthetic write failure/);
  } finally {
    fs.renameSync = original;
  }
  for (const name of files) assert.equal(fs.readFileSync(path.join(dir, name), "utf8"), "previous " + name);
  assert.deepEqual(fs.readdirSync(dir).sort(), [...files, "sync-pending.json"].sort());
  assert.deepEqual(JSON.parse(fs.readFileSync(pending, "utf8")), request);
});
