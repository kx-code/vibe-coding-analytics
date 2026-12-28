import assert from "node:assert/strict";
import test from "node:test";
import { reconcileCatalog } from "../src/t3-catalog.js";

const home = "/Users/test";
const wt = (title) => home + "/.t3/worktrees/" + title;
const app = (id, name, path, title = name) => ({ id, name, path, title });
const reconcile = (active, previous = [], inactive = []) =>
  reconcileCatalog({ device: "Mac", home, active, previous, inactive });
const metadata = {
  goal: "First export", goals: ["Preview"], kind: "web", custom: { color: "blue" },
  runs: [{ check: "smoke", result: "pass", date: "2026-12-01", evidence: "build 3" }],
  funnel: { source: "ordered", from: "2026-12-01", to: "2026-12-01", steps: [
    { name: "Start", users: 3 }, { name: "Done", users: 2 },
  ] },
};

function shared(ids, path = "/code/site", name = "New") {
  return { ...app(ids[0], name, path), ids };
}

test("adding a smaller root registration keeps the active owner and survives a later split", () => {
  const original = { ...metadata, name: "Site", t3Id: "z", path: "/code/site", aliases: [wt("Site")] };
  const group = Object.freeze(shared(Object.freeze(["a", "z"])));
  const joined = reconcile([group], [original]);
  assert.equal(joined.projects[0].name, "New");
  assert.equal(joined.projects[0].t3Id, "z");
  assert.deepEqual(joined.projects[0].goals, original.goals);
  assert.deepEqual(joined.projects[0].runs, original.runs);
  assert.deepEqual(joined.projects[0].funnel, original.funnel);
  assert.deepEqual(joined.inactive, []);
  assert.deepEqual(reconcile([group], joined.projects, joined.inactive), joined);

  const split = reconcile([app("a", "New", "/other"), app("z", "Site", "/code/site")], joined.projects);
  assert.equal(split.projects[0].goal, undefined);
  assert.deepEqual(split.projects[0].aliases, [wt("New")]);
  assert.deepEqual(split.projects[1].aliases, [wt("Site")]);
  assert.equal(split.projects[1].goal, metadata.goal);
});

test("an active owner beats an archived primary and each recovers only its own data", () => {
  const live = { ...metadata, t3Id: "z", name: "Live", path: "/old", aliases: [wt("Live")] };
  const prior = { t3Id: "a", name: "New", path: "/code/site", goal: "Second", aliases: [wt("New")] };
  const group = shared(["a", "z"]);
  const held = reconcile([group], [live], [prior]);
  assert.equal(held.projects[0].t3Id, "z");
  assert.equal(held.projects[0].goal, metadata.goal);
  assert.deepEqual(held.inactive, [prior]);
  assert.deepEqual(reconcile([group], held.projects, held.inactive), held);

  // The display label came from "a". Once "z" leaves the group, its saved
  // display name must not prevent "a" from reclaiming its own worktrees.
  const single = reconcile([app("a", "New", "/code/site")], held.projects, held.inactive);
  assert.equal(single.projects[0].goal, prior.goal);
  assert.deepEqual(single.projects[0].aliases, [wt("New")]);
  assert.deepEqual(single.inactive, held.projects);

  const separated = [app("z", "Live", "/live"), app("a", "New", "/code/site")];
  const split = reconcile(separated, held.projects, held.inactive);
  assert.deepEqual(split.projects.map((p) => p.goal), [metadata.goal, "Second"]);
  assert.deepEqual(split.projects[0].runs, metadata.runs);
  assert.equal(split.projects[1].runs, undefined);
  assert.equal(split.projects[1].funnel, undefined);
  assert.deepEqual(split.inactive, []);
  assert.deepEqual(reconcile(separated, split.projects), split);
});

test("multiple saved registrations are selected deterministically without merging their data", () => {
  const a = { t3Id: "b", path: "/before", goal: "Before", kind: "tool" };
  const b = { t3Id: "z", path: "/code/site", goal: "Here", kind: "service" };
  const entries = [shared(["a", "b", "z"])];
  const match = reconcile(entries, [a, b]);
  assert.equal(match.projects[0].t3Id, "z");
  assert.equal(match.projects[0].kind, "service");
  assert.deepEqual(match.inactive, [a]);
  assert.deepEqual(reconcile(entries, [b, a]), match);
  const moved = reconcile([shared(["a", "b", "z"], "/new")], [b, a]);
  assert.equal(moved.projects[0].t3Id, "b");
  assert.deepEqual(moved.inactive, [b]);
  const restored = reconcile(entries, [], [b]);
  assert.equal(restored.projects[0].t3Id, "z");
  assert.equal(restored.projects[0].goal, "Here");
  const unrelated = reconcile([shared(["a", "c"])], [b]);
  assert.equal(unrelated.projects[0].goal, undefined);
  assert.deepEqual(unrelated.inactive, [b]);
});

test("a second registration's title cannot silently claim another root's worktrees", () => {
  const site = app("z", "Site", "/code/site");
  const other = app("b", "Twin", "/code/other");
  const start = reconcile([site, other]);
  for (const ids of [["a", "z"], ["z", "zz"]]) {
    const titles = ids.map(id => id === "z" ? "Site" : "Twin");
    const group = { ...shared(ids, site.path, titles[0]), titles };
    const joined = reconcile([group, { ...other, name: "Twin · 2" }], start.projects);
    assert.equal(joined.projects[0].t3Id, "z");
    assert.deepEqual(joined.projects.map(p => p.aliases), [[wt("Site")], []]);
    assert.deepEqual(joined.projects.map(p => p.t3AliasHistory), [[wt("Twin")], [wt("Twin")]]);
    const removed = reconcile([site, other], joined.projects);
    assert.deepEqual(removed.projects.map(p => p.aliases), [[wt("Site")], []]);
    assert.deepEqual(reconcile([other], removed.projects).projects[0].aliases, []);
  }
});

test("non-primary title collisions are isolated without attaching unrelated worktrees", () => {
  const one = { ...shared(["a", "b", "c"], "/one", "One"), titles: ["One", "Twin", "Unique"] };
  const two = { ...shared(["d", "e"], "/two", "Two"), titles: ["Two", "Twin"] };
  const output = reconcile([one, two]);
  assert.deepEqual(output.projects.map(p => p.aliases), [[wt("One")], [wt("Two")]]);
  assert.deepEqual(output.projects.map(p => p.t3AliasHistory), [[wt("Twin")], [wt("Twin")]]);
  assert.deepEqual(reconcile([one, two], output.projects), output);
});

test("group membership must be unambiguous within and across roots", () => {
  const group = shared(["a", "b"]);
  for (const ids of [null, [], "a", ["x"], ["a", "a"], ["a", ""], ["a", 1]]) {
    assert.throws(() => reconcile([{ ...group, ids }]), /ID/);
  }
  assert.throws(() => reconcile([group, app("b", "Conflicting", "/other")]), /ID/);
  assert.throws(() => reconcile([group, shared(["0", "b"], "/other", "Other")]), /ID/);
});

test("a worktree path may be longer than its project label limit", () => {
  const longHome = "/Users/" + "x".repeat(180);
  const row = app("site", "Long title", "/repo");
  const result = reconcileCatalog({ device: "Mac", active: [row], home: longHome });
  assert.deepEqual(result.projects[0].aliases, [longHome + "/.t3/worktrees/Long title"]);
});

test("a rename and move keep local fields and old attribution only, without mutating inputs", () => {
  const old = Object.freeze({ ...metadata, name: "Original", path: "/code/original", group: "Old group",
    aliases: Object.freeze([wt("Original"), "/other", "/other/"]), t3Id: "one" });
  const incoming = Object.freeze({ ...app("one", "New (2)", "/code/current", "New"), kind: "mobile", extra: "ignore" });
  const first = reconcile([incoming], [old]);
  assert.deepEqual(first, { projects: [{
    ...metadata, name: "New (2)", group: "Mac", path: "/code/current", t3Id: "one",
    aliases: [wt("Original"), "/other", "/code/original", wt("New")],
  }], inactive: [] });
  assert.deepEqual(reconcile([incoming], first.projects), first);
  const back = reconcile([app("one", "Original", "/code/original")], first.projects);
  assert.deepEqual(back.projects[0].aliases, [wt("Original"), "/other", wt("New"), "/code/current"]);
});

test("never adopt a different ID by path, name or alias, including after archive and reactivation", () => {
  const saved = { ...metadata, name: "Site", path: "/code/site", aliases: [wt("Site"), "/old/site"], t3Id: "owner" };
  const gone = reconcile([], [saved]);
  assert.deepEqual(gone, { projects: [], inactive: [saved] });
  const replacement = app("new", "Site", "/code/site");
  const other = app("other", "Other", "/old/site");
  const replaced = reconcile([replacement, other], [], gone.inactive);
  assert.deepEqual(replaced.inactive, [saved]);
  assert.deepEqual(replaced.projects[0], { name: "Site", path: "/code/site", t3Id: "new", group: "Mac",
    aliases: [], t3AliasHistory: [wt("Site")] });
  assert.equal(replaced.projects[1].goal, undefined);
  assert.equal("kind" in replaced.projects[1], false);
  const restored = reconcile([app("owner", "Restored", "/fresh")], replaced.projects, replaced.inactive);
  assert.deepEqual(restored.inactive, replaced.projects);
  assert.deepEqual(restored.projects[0].funnel, metadata.funnel);
  assert.deepEqual(restored.projects[0].aliases, [wt("Restored")]);
});

test("legacy adoption needs a single matching path across both lists, never a label", () => {
  assert.deepEqual(reconcile([], ["/legacy"]).inactive, ["/legacy"]);
  assert.deepEqual(reconcile([app("a", "First", "/legacy")], [], ["/legacy"]).inactive, []);
  const legacy = { path: "/projects/App/", name: "Site", goal: "Keep" };
  const different = app("a", "Site", "/projects/app");
  const match = app("b", "Renamed", "/projects/App");
  const joined = reconcile([different, match], [legacy]);
  assert.equal(joined.projects[0].goal, undefined);
  assert.equal(joined.projects[1].goal, "Keep");
  assert.equal(joined.projects[1].t3Id, "b");
  assert.deepEqual(joined.inactive, []);
  const archived = { ...legacy, name: "Earlier", goal: "Other" };
  const ambiguous = reconcile([match], [legacy], [archived]);
  assert.equal(ambiguous.projects[0].goal, undefined);
  assert.deepEqual(ambiguous.inactive, [legacy, archived]);
  assert.equal(reconcile([match], [legacy], [{ ...archived, t3Id: "b" }]).projects[0].goal, "Other");
});

test("Windows drives and UNC paths match case-insensitively and preserve display spelling", () => {
  const result = reconcileCatalog({
    device: "PC", home: "C:\\Users\\test",
    active: [app("x", "Main", "D:\\Code\\Main"), app("y", "Lib", "\\\\SERVER\\share\\lib")],
    previous: [
      { path: "\\\\?\\d:\\CODE\\main\\", aliases: ["D:/Code/MAIN", "F:/aux-path", "f:\\aux-path\\"], goal: "A" },
      { path: "\\\\?\\UNC\\server\\Share\\Lib", goal: "B" },
    ],
  });
  assert.deepEqual(result.projects.map((p) => p.goal), ["A", "B"]);
  assert.equal(result.projects[0].path, "D:\\Code\\Main");
  assert.deepEqual(result.projects[0].aliases, ["F:/aux-path", "C:\\Users\\test\\.t3\\worktrees\\Main"]);
  assert.deepEqual(result.inactive, []);
});

test("shared aliases, current roots and ambiguous worktree titles never win by input order", () => {
  const active = [
    app("a", "Twin 1", "/now", "Twin"), app("b", "Twin 2", "/then", "Twin"), app("c", "New", "/elsewhere"),
  ];
  const previous = [
    { t3Id: "a", path: "/then", aliases: ["/shared", wt("New"), "/only"] },
    { t3Id: "b", path: "/b", aliases: ["/shared/"] },
  ];
  const first = reconcile(active, previous);
  assert.deepEqual(first.projects.map((p) => p.aliases), [["/only"], ["/b"], []]);
  assert.deepEqual(first.projects[0].t3AliasHistory, ["/shared", wt("New"), "/then", wt("Twin")]);
  assert.deepEqual(reconcile(active, first.projects), first);
  assert.deepEqual(reconcile([...active].reverse(), previous).projects.reverse(), first.projects);
});

test("a disputed inferred title stays unassigned after another owner renames or archives", () => {
  const twin = app("a", "Twin 1", "/now", "Twin");
  const other = app("b", "Twin 2", "/then", "Twin");
  const first = reconcile([twin, other]);
  const renamed = [twin, app("b", "Other", "/then", "Other")];
  const changed = reconcile(renamed, first.projects);
  assert.deepEqual(changed.projects.map((p) => p.aliases), [[], [wt("Other")]]);
  for (const snapshot of [first, changed]) {
    assert.deepEqual(snapshot.projects.map((p) => p.t3AliasHistory), [[wt("Twin")], [wt("Twin")]]);
    const archived = reconcile([twin], snapshot.projects);
    assert.deepEqual(archived.projects[0].aliases, []);
    assert.deepEqual(archived.projects[0].t3AliasHistory, [wt("Twin")]);
    assert.deepEqual(archived.inactive[0].t3AliasHistory, [wt("Twin")]);
    assert.deepEqual(reconcile([twin], archived.projects, archived.inactive), archived);
    assert.deepEqual(reconcile(renamed, archived.projects, archived.inactive), changed);
  }
});

test("unsafe titles never escape the worktrees directory or create a device name", () => {
  for (const title of ["", ".", "..", "../path", "..\\outside", "D:root", "name/child", "nul.txt",
    "LPT1", "trailing.", " ", "control\u0000name", "other\nname", "dir\\child", "/tmp"]) {
    const { projects } = reconcile([app("a", "Safe display", "/root/app", title)]);
    assert.deepEqual(projects[0].aliases, [], JSON.stringify(title));
  }
  assert.deepEqual(reconcile([app("b", "Other", "/ok", "文 档")]).projects[0].aliases, [wt("文 档")]);
});

test("reject duplicate IDs, duplicate current roots or labels, and ambiguous or root directories", () => {
  const row = app("id", "App", "/projects/app");
  assert.throws(() => reconcile([row, app("id", "Two", "/other")]), /ID/);
  assert.throws(() => reconcile([row, app("2", row.name, "/other")]), /name/);
  assert.throws(() => reconcile([row, app("2", "Two", "/projects/other/../app/")]), /root/);
  assert.throws(() => reconcile([app("1", "One", "D:/Code"), app("2", "Two", "d:\\code")]), /root/);
  assert.throws(() => reconcile([], [{ path: "/a", t3Id: "x" }], [{ path: "/b", t3Id: "x" }]), /ID/);
  for (const invalid of ["", "relative", "..", "/", "/code/..", "C:", "C:/", "C:/a/..", "\\rooted",
    "\\\\host\\share", "\\\\?\\C:\\", "\\\\.\\pipe\\abc", "/code/\u0000bad"]) {
    assert.throws(() => reconcile([{ ...row, path: invalid }]), /directory/);
    assert.throws(() => reconcile([], [{ path: "/a", aliases: [invalid] }]), /directory/);
  }
  assert.throws(() => reconcileCatalog({ active: [row], device: "pc", home: "relative" }), /directory/);
});
