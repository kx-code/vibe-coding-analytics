import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { inspectProject } from "../src/project-signals.js";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vca-boundaries-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function file(relative, content = "") {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return { root, file };
}

test("a registered child keeps its own tests, dependencies and workflow", (t) => {
  const { root, file } = fixture(t);
  const child = path.join(root, "apps", "child");
  file("package.json", '{"scripts":{"validate":"node validate.js"}}');
  file("apps/child/package.json", '{"dependencies":{"react-dom":"*","web-vitals":"*"}}');
  file("apps/child/tests/visual.test.js");
  file("apps/child/.github/workflows/check.yml", "- run: npm test");
  const boundaries = [root, child + path.sep];
  const parent = inspectProject(root, undefined, boundaries);
  assert.deepEqual(parent.signals, { validation: "package.json#validate" });
  assert.equal(parent.kind, "unknown");
  assert.equal(parent.partial, false);
  const nested = inspectProject(child, undefined, boundaries);
  assert.equal(nested.kind, "web");
  assert.equal(nested.signals.tests, "tests/visual.test.js");
  assert.equal(nested.signals.performance, "web-vitals");
  assert.equal(nested.signals.ci, ".github/workflows/check.yml");
  assert.equal(inspectProject(root).signals.tests, "apps/child/tests/visual.test.js");
});

test("archived roots are never enumerated and similar prefixes remain visible", (t) => {
  const { root, file } = fixture(t);
  const archived = path.join(root, "apps", "child");
  file("apps/child/package.json", "invalid JSON");
  file("apps/child/tests/a11y.test.js");
  file("apps/child-next/src/index.html");
  file("apps/child-next/tests/ready.test.js");
  const reads = t.mock.method(fs, "readdirSync");
  const boundary = process.platform === "win32" ? archived.toUpperCase() : archived;
  const result = inspectProject(root, undefined, [boundary]);
  assert.ok(!reads.mock.calls.some((call) => call.arguments[0] === archived));
  assert.equal(result.partial, false);
  assert.equal(result.kind, "web");
  assert.deepEqual(result.signals, { tests: "apps/child-next/tests/ready.test.js" });
});

test("a boundary also blocks directories used as direct CI or mobile hints", (t) => {
  const { root, file } = fixture(t);
  file(".github/workflows/check.yml", "- run: npm run validate");
  file("settings.gradle");
  file("app/package.json", "{}");
  const result = inspectProject(root, undefined, [path.join(root, ".github"), path.join(root, "app")]);
  assert.deepEqual(result.signals, {});
  assert.equal(result.kind, "unknown");
});
