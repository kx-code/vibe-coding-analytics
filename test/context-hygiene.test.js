import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  analyzeContextHygiene,
  detectImportBoundarySensor,
  detectMultiHostDangerGuard,
} from "../src/context-hygiene.js";
import { analyzeForTest } from "../src/cli.js";

test("analyzeContextHygiene flags >50KB doc without TOC and bloated AGENTS.md, passes once indexed", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vca-hygiene-"));
  try {
    fs.mkdirSync(path.join(dir, "docs"), { recursive: true });
    fs.writeFileSync(path.join(dir, "AGENTS.md"), "line\n".repeat(260));
    fs.writeFileSync(path.join(dir, "docs", "big.md"), "a".repeat(60 * 1024));

    const bad = analyzeContextHygiene(dir, new Set(["AGENTS.md", "docs/big.md"]));
    assert.equal(bad.ok, false);
    assert.equal(bad.bloatedInstructions.length, 1);
    assert.equal(bad.oversizedDocs.length, 1);

    fs.writeFileSync(path.join(dir, "AGENTS.md"), "line\n".repeat(40));
    fs.writeFileSync(path.join(dir, "docs", "TOC.md"), "# TOC\n");
    // Empty TOC.md that does not mention big.md must still fail.
    const unindexed = analyzeContextHygiene(dir, new Set(["AGENTS.md", "docs/big.md", "docs/TOC.md"]));
    assert.equal(unindexed.ok, false);
    assert.equal(unindexed.oversizedDocs.length, 1);

    fs.writeFileSync(path.join(dir, "docs", "TOC.md"), "# TOC\n- [big.md](big.md)\n");
    const good = analyzeContextHygiene(dir, new Set(["AGENTS.md", "docs/big.md", "docs/TOC.md"]));
    assert.equal(good.ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("detectMultiHostDangerGuard checks file content and rejects lint-only pre-push hooks", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vca-guard-"));
  try {
    fs.mkdirSync(path.join(dir, ".husky"), { recursive: true });
    fs.mkdirSync(path.join(dir, ".pi", "extensions"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".husky", "pre-push"), "#!/bin/sh\nnpm test\n");
    const weak = detectMultiHostDangerGuard(dir, new Set([".husky/pre-push"]));
    assert.equal(weak.present, false);

    fs.writeFileSync(path.join(dir, ".pi", "extensions", "harness-gate.js"), "export function block(cmd) { return /git push --force/.test(cmd); }\n");
    const strong = detectMultiHostDangerGuard(dir, new Set([".husky/pre-push", ".pi/extensions/harness-gate.js"]));
    assert.equal(strong.present, true);
    assert.deepEqual(strong.mechanisms, [".pi/extensions/harness-gate.js"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("detectImportBoundarySensor detects no-restricted-imports in eslint config", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vca-eslint-"));
  try {
    fs.writeFileSync(path.join(dir, "eslint.config.mjs"), "export default [];\n");
    const missing = detectImportBoundarySensor(dir, new Set(["eslint.config.mjs"]));
    assert.deepEqual(missing, { hasEslint: true, hasBoundaryRule: false });

    fs.writeFileSync(path.join(dir, "eslint.config.mjs"), "export default [{ rules: { 'no-restricted-imports': 'error' } }];\n");
    const present = detectImportBoundarySensor(dir, new Set(["eslint.config.mjs"]));
    assert.deepEqual(present, { hasEslint: true, hasBoundaryRule: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("analyzeForTest includes Context hygiene check and no-import-boundaries warning", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vca-int-"));
  try {
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "demo" }));
    fs.writeFileSync(path.join(dir, "eslint.config.mjs"), "export default [];\n");
    const report = analyzeForTest(dir);
    const hygiene = report.checks.find((c) => c.area === "Context hygiene");
    assert.ok(hygiene);
    assert.equal(hygiene.ok, true);
    assert.ok(report.warnings.some((w) => w.code === "no-import-boundaries"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
