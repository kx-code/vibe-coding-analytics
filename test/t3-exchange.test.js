import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const script = fileURLToPath(new URL("../scripts/sync-portfolio.js", import.meta.url));
const catalog = "projects.local.json";
const inactive = "projects.inactive.local.json";
const privateData = /vca-exchange-|private-(id|path|session)|"((t3|project)?id|path|aliases|localProjects|catalog)"\s*:/i;
const read = (host, file) => JSON.parse(fs.readFileSync(path.join(host.dir, file), "utf8"));
const contents = (host) => Object.fromEntries(fs.readdirSync(host.dir).map((file) =>
  [file, fs.readFileSync(path.join(host.dir, file), "utf8")]));

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vca-exchange-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function device(local, peer) {
    const home = path.join(root, local);
    const dir = path.join(home, "reports");
    const claude = path.join(home, ".claude", "projects");
    fs.mkdirSync(claude, { recursive: true });
    fs.mkdirSync(dir);
    return { local, peer, home, dir, claude };
  }
  const pc = device("PC", "Mac");
  const mac = device("Mac", "PC");
  return { pc, mac, app: project(pc, "desktop"), other: project(pc, "notes"), remote: project(mac, "mobile") };
}

function project(host, name, id = "private-id-" + name) {
  const root = path.join(host.home, "private-path-" + name);
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "package.json"), "{}");
  return { name, title: name, id, path: root };
}

function session(host, entry, tokens) {
  const dir = path.join(host.claude, entry.path.replace(/[^a-z0-9]/gi, "-"));
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "private-session.jsonl"), JSON.stringify({
    cwd: entry.path, usage: { input_tokens: tokens },
  }));
}

function startInput(localProjects, remote) {
  const projects = [...localProjects, remote].map(({ name }, i) => ({
    device: i === localProjects.length ? "Mac" : "PC", name,
    projectThreads: 0, activeWithin7d: 0, latest: null,
    ...(localProjects.length && (i === 0 || i === localProjects.length) ? { repositoryGroup: 1 } : {}),
  }));
  return { activity: { capturedAt: new Date().toISOString(), days: 7, projects }, localProjects };
}

function run(host, mode, input, { write = true, reject = false } = {}) {
  const { home, dir, local, peer } = host;
  const result = spawnSync(process.execPath, [script, mode, "--discover", "--dir", dir,
    "--projects", path.join(dir, catalog), "--local", local, "--peer", peer, ...(write ? ["--write"] : [])], {
    input: JSON.stringify(input), encoding: "utf8", cwd: home,
    env: { HOME: home, USERPROFILE: home, TEMP: home, TMP: home, TMPDIR: home,
      ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}) },
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  if (reject) {
    assert.notEqual(result.status, 0, mode + " accepted incomplete discovery data");
    return;
  }
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, privateData);
  const wire = JSON.parse(result.stdout);
  if (mode === "start") {
    assert.equal(wire.version, 2);
    const body = gunzipSync(Buffer.from(wire.payload, "base64")).toString("utf8");
    assert.doesNotMatch(body, privateData);
    assert.deepEqual(JSON.parse(body).activity, input.activity);
  }
  return wire;
}

function exchange({ pc, mac, remote }, localProjects) {
  const request = run(pc, "start", startInput(localProjects, remote));
  const receipt = run(mac, "reply", { request, localProjects: [remote] });
  run(pc, "finish", receipt);
  const report = read(pc, "portfolio.json");
  assert.deepEqual(report, read(mac, "portfolio.json"));
  return report;
}

test("discovery upgrades a path-only match and counts one shared repository with two usage rows", (t) => {
  const hosts = fixture(t);
  const { pc, mac, app, other, remote } = hosts;
  fs.writeFileSync(path.join(pc.dir, catalog), JSON.stringify([
    { name: "legacy", path: app.path, goal: "Keep this goal" },
  ]));
  session(pc, app, 13);
  session(mac, remote, 41);
  const report = exchange(hosts, [app, other]);
  const local = read(pc, catalog);
  assert.equal(local.length, 2);
  assert.equal(local.find((p) => p.t3Id === app.id).goal, "Keep this goal");
  assert.equal(local.find((p) => p.t3Id === other.id).name, other.name);
  assert.deepEqual(read(mac, catalog).map((p) => p.t3Id), [remote.id]);
  assert.equal(report.summary.sharedRepositories, 1);
  assert.equal(report.summary.distinctProjects, 2);
  assert.equal(report.summary.totalTokens, 54);
  assert.equal(report.projects.length, 3);
  assert.deepEqual(report.projects.find((p) => p.name === app.name).t3.peers, [{ device: "Mac", name: remote.name }]);
  assert.deepEqual(report.projects.find((p) => p.name === remote.name).t3.peers, [{ device: "PC", name: app.name }]);
  assert.deepEqual(Object.fromEntries(report.projects.map((p) => [p.group + "/" + p.name, p.usage.totalTokens])),
    { "PC/desktop": 13, "Mac/mobile": 41, "PC/notes": 0 });
  for (const host of [pc, mac]) {
    for (const file of ["portfolio.json", "portfolio.html", "t3-active.json", "PC.json", "Mac.json"]) {
      assert.doesNotMatch(fs.readFileSync(path.join(host.dir, file), "utf8"), /vca-exchange-|private-(id|path|session)/);
    }
  }
});

test("stable IDs preserve evidence through a move, archive and reactivation", (t) => {
  const hosts = fixture(t);
  const { pc, app, other } = hosts;
  const runs = [{ date: "2026-01-01", check: "unit", result: "pass", evidence: "fixture" }];
  fs.writeFileSync(path.join(pc.dir, catalog), JSON.stringify([
    { name: app.name, path: app.path, t3Id: app.id, goal: "Keep across move" },
    { name: other.name, path: other.path, t3Id: other.id, runs },
  ]));
  const moved = project(pc, "renamed", app.id);
  const archived = exchange(hosts, [moved]);
  assert.equal(archived.projects.some((p) => p.name === other.name), false);
  const rows = read(pc, catalog);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, moved.name);
  assert.equal(rows[0].t3Id, moved.id);
  assert.equal(path.resolve(pc.dir, rows[0].path), moved.path);
  assert.equal(rows[0].goal, "Keep across move");
  assert.ok(rows[0].aliases.includes(app.path));
  assert.deepEqual(read(pc, inactive).map((p) => p.t3Id), [other.id]);

  const restored = exchange(hosts, [moved, other]);
  assert.deepEqual(restored.projects.find((p) => p.name === other.name).runs, runs);
  assert.deepEqual(read(pc, catalog).filter((p) => p.t3Id === other.id).map((p) => p.runs), [runs]);
  if (fs.existsSync(path.join(pc.dir, inactive))) assert.deepEqual(read(pc, inactive), []);
});

test("all exchange previews leave the private catalogs and dashboards untouched", (t) => {
  const { pc, mac, app, remote } = fixture(t);
  const data = startInput([app], remote);
  const preview = run(pc, "start", data, { write: false });
  run(mac, "reply", { request: preview, localProjects: [remote] }, { write: false });
  assert.deepEqual(contents(pc), {});
  assert.deepEqual(contents(mac), {});
  const request = run(pc, "start", data);
  const receipt = run(mac, "reply", { request, localProjects: [remote] });
  const pending = contents(pc);
  run(pc, "finish", receipt, { write: false });
  assert.deepEqual(contents(pc), pending);
});

test("missing local matches on either side cannot overwrite the last successful exchange", (t) => {
  const hosts = fixture(t);
  const { pc, mac, app, other, remote } = hosts;
  exchange(hosts, [app]);
  const beforePC = contents(pc);
  const beforeMac = contents(mac);
  const data = startInput([app, other], remote);
  run(pc, "start", { ...data, localProjects: [app] }, { reject: true });
  assert.deepEqual(contents(pc), beforePC);
  const request = run(pc, "start", data);
  run(mac, "reply", { request, localProjects: [] }, { reject: true });
  assert.deepEqual(contents(mac), beforeMac);
  const pending = contents(pc);
  run(pc, "finish", { written: false }, { reject: true });
  assert.deepEqual(contents(pc), pending);
  for (const [name, bytes] of Object.entries(beforePC)) assert.equal(pending[name], bytes, name);
});

test("an explicitly empty workspace can archive its last project, a missing inventory cannot", (t) => {
  const { pc, mac, app, remote } = fixture(t);
  fs.writeFileSync(path.join(pc.dir, catalog), JSON.stringify([
    { name: app.name, path: app.path, t3Id: app.id },
  ]));
  const before = contents(pc);
  const data = startInput([], remote);
  run(pc, "start", data, { reject: true });
  assert.deepEqual(contents(pc), before);
  data.activity.deviceCounts = [0, 1];
  const request = run(pc, "start", data);
  const receipt = run(mac, "reply", { request, localProjects: [remote] });
  run(pc, "finish", receipt);
  assert.deepEqual(read(pc, catalog), []);
  assert.deepEqual(read(pc, inactive).map((p) => p.t3Id), [app.id]);
  assert.deepEqual(read(pc, "portfolio.json").projects.map((p) => p.name), [remote.name]);
});

test("finish preserves local edits made after the discovery request was staged", (t) => {
  const { pc, mac, app, remote } = fixture(t);
  const request = run(pc, "start", startInput([app], remote));
  const receipt = run(mac, "reply", { request, localProjects: [remote] });
  fs.writeFileSync(path.join(pc.dir, catalog), JSON.stringify([
    { name: app.name, path: app.path, goal: "Concurrent edit" },
  ]));
  const edited = contents(pc);
  run(pc, "finish", receipt, { reject: true });
  assert.deepEqual(contents(pc), edited);
});

test("peer reassignment with identical project names cannot publish stale thread or repository links", (t) => {
  const { pc, mac, app, remote } = fixture(t);
  const input = startInput([app], remote);
  const registered = { ...remote, ids: [remote.id], repo: "example.org/team/mobile" };
  input.peerInventory = [registered];
  const request = run(pc, "start", input);
  const plain = gunzipSync(Buffer.from(request.payload, "base64")).toString("utf8");
  assert.doesNotMatch(plain, /example\.org/);
  for (const delta of [{ id: "other", ids: ["other"] }, { ids: [remote.id, "twin"] },
    { repo: "example.org/team/other" }]) {
    run(mac, "reply", { request, localProjects: [{ ...registered, ...delta }] }, { reject: true });
    assert.deepEqual(contents(mac), {});
  }
  const receipt = run(mac, "reply", { request, localProjects: [registered] });
  run(pc, "finish", receipt);
  assert.equal(read(pc, "portfolio.json").summary.sharedRepositories, 1);
});

test("an older start and a competing writer cannot evict the current pending exchange", (t) => {
  const { pc, mac, app, remote } = fixture(t);
  const input = startInput([app], remote);
  const request = run(pc, "start", input);
  const pending = contents(pc);
  const older = { ...input, activity: { ...input.activity, capturedAt: new Date(Date.now() - 60000).toISOString() } };
  run(pc, "start", older, { reject: true });
  assert.deepEqual(contents(pc), pending);
  const lock = path.join(pc.dir, ".portfolio-write.lock");
  fs.writeFileSync(lock, "busy");
  run(pc, "start", startInput([app], remote), { reject: true });
  fs.unlinkSync(lock);
  assert.deepEqual(contents(pc), pending);
  const receipt = run(mac, "reply", { request, localProjects: [remote] });
  run(pc, "finish", receipt);
});

test("an invalid write acknowledgement cannot clear the pending state", (t) => {
  const { pc, mac, app, remote } = fixture(t);
  const request = run(pc, "start", startInput([app], remote));
  const receipt = run(mac, "reply", { request, localProjects: [remote] });
  const pending = contents(pc);
  run(pc, "finish", { ...receipt, written: "false" }, { reject: true });
  assert.deepEqual(contents(pc), pending);
  run(pc, "finish", receipt);
});

test("archived nested project sessions and markers do not roll up to an active parent", (t) => {
  const hosts = fixture(t);
  const { pc, app } = hosts;
  const child = { name: "nested", path: path.join(app.path, "apps", "sub"), t3Id: "gone" };
  fs.mkdirSync(child.path, { recursive: true });
  fs.writeFileSync(path.join(child.path, "child.test.js"), "");
  fs.writeFileSync(path.join(pc.dir, catalog), JSON.stringify([child]));
  session(pc, app, 23);
  session(pc, child, 103);
  const report = exchange(hosts, [app]);
  const parent = report.projects.find((p) => p.name === app.name);
  assert.equal(parent.usage.totalTokens, 23);
  assert.equal(parent.signals.tests, undefined);
});
