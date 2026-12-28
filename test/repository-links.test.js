import assert from "node:assert/strict";
import test from "node:test";
import { linkRepositories } from "../src/repository-links.js";

const row = (group, name, repositoryGroup) => ({
  group, name, t3: repositoryGroup === undefined ? {} : { repositoryGroup },
});
const report = (...projects) => ({ summary: { projects: projects.length }, projects });

test("same-name projects without a shared group stay independent", () => {
  const separate = report(row("PC", "demo"), row("Mac", "demo"), { group: "PC", name: "other" });
  assert.equal(linkRepositories(separate), separate);
  assert.deepEqual(separate.repositoryLinks, []);
  assert.deepEqual(separate.summary, { projects: 3, distinctProjects: 3, sharedRepositories: 0 });
  assert.deepEqual(separate.projects.map((p) => p.t3), [{}, {}, undefined]);
});

test("different local names link without merging usage, runs or activity", () => {
  const pc = { ...row("PC", "client", 7), usage: { totalTokens: 100 }, runs: [{ ok: true }] };
  const mac = { ...row("Mac", "renamed", 7), usage: { totalTokens: 50 }, runs: [{ ok: false }] };
  pc.t3.updated = 4;
  mac.t3.updated = 1;
  const paired = report(pc, mac);
  paired.summary.totalTokens = 150;
  const before = structuredClone(paired.projects);
  linkRepositories(paired);
  const left = { device: "PC", name: "client" };
  const right = { device: "Mac", name: "renamed" };
  assert.deepEqual(paired.repositoryLinks, [{ repositoryGroup: 7, members: [right, left] }]);
  before[0].t3.peers = [right];
  before[1].t3.peers = [left];
  assert.deepEqual(paired.projects, before);
  assert.deepEqual(paired.summary, { projects: 2, totalTokens: 150, distinctProjects: 1, sharedRepositories: 1 });
});

test("multiple copies count once and links stay stable when usage reorders rows", () => {
  const copies = [
    row("PC", "web-b", 9), row("PC", "api", 2), row("Mac", "web", 9),
    row("Mac", "api", 2), row("PC", "web-a", 9), row("Mac", "web-b"),
  ];
  const paired = linkRepositories(report(...copies));
  assert.deepEqual(paired.summary, { projects: 6, distinctProjects: 3, sharedRepositories: 2 });
  assert.deepEqual(paired.repositoryLinks.map((link) => link.repositoryGroup), [2, 9]);
  assert.deepEqual(copies[0].t3.peers, [{ device: "Mac", name: "web" }, { device: "PC", name: "web-a" }]);
  assert.equal("peers" in copies[5].t3, false);
  const snapshot = structuredClone(paired);
  assert.deepEqual(linkRepositories(paired), snapshot);
  paired.projects.reverse();
  assert.deepEqual(linkRepositories(paired).repositoryLinks, snapshot.repositoryLinks);
  assert.equal(paired.projects[0], copies[5]);
});

test("removing a confirmed link clears outdated peers and totals on refresh", () => {
  const paired = linkRepositories(report(row("Mac", "a", 1), row("PC", "b", 1)));
  for (const p of paired.projects) delete p.t3.repositoryGroup;
  linkRepositories(paired);
  assert.deepEqual(paired.repositoryLinks, []);
  assert.equal(paired.summary.sharedRepositories, 0);
  assert.equal(paired.summary.distinctProjects, 2);
  assert.ok(paired.projects.every((p) => !("peers" in p.t3)));
});

test("invalid markers or a group confined to one device fail before any mutations", () => {
  for (const id of [null, "1", 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => linkRepositories(report(row("PC", "a", id))), /repository group/);
  }
  const bad = report(row("Mac", "a", 1), row("PC", "a", 1), row("PC", "b", 2), row("PC", "c", 2));
  const before = structuredClone(bad);
  assert.throws(() => linkRepositories(bad), /two devices/);
  assert.deepEqual(bad, before);
  assert.throws(() => linkRepositories(report(row("PC", "solo", 3))), /two devices/);
});
