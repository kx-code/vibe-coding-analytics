#!/usr/bin/env node
import fs from "node:fs";
import assert from "node:assert/strict";

const read = name => fs.readFileSync(name, "utf8");
const pkg = JSON.parse(read("package.json"));
const plugin = JSON.parse(read(".codex-plugin/plugin.json"));
const commands = ["analytics", "init", "evolve", "steer"];
const required = [
  "README.md", "AGENTS.md", "scripts/validate-harness.js", "scripts/verify-fast.js",
  ".ai/reviewers/harness-reviewer.md", "skills/vibe-coding-analytics/agents/openai.yaml",
  ...commands.flatMap(name => [`.ai/workflows/${name}.md`, `templates/claude/commands/${name}.md`]),
];
for (const name of required) assert.ok(fs.existsSync(name), `Missing ${name}`);
for (const name of ["vca", "vibe-coding-analytics"]) {
  assert.ok(pkg.bin?.[name] && fs.existsSync(pkg.bin[name]), `Missing CLI entry for ${name}`);
}
// A directory or glob can silently ship a local catalog or report.
assert.ok(Array.isArray(pkg.files), "List public files explicitly in package.json");
const publication = new Set(pkg.files);
assert.equal(publication.size, pkg.files.length, "Duplicate package file");
for (const file of publication) {
  assert.ok(typeof file === "string" && /^[\w./-]+$/.test(file) &&
    !file.startsWith("/") && !file.split("/").includes("..") &&
    fs.lstatSync(file, { throwIfNoEntry: false })?.isFile(), "Expected a single public file");
}
const shipped = [
  ...required.filter(file => file !== "AGENTS.md"), ...Object.values(pkg.bin),
  "LICENSE", ".codex-plugin/plugin.json", "skills/vibe-coding-analytics/SKILL.md",
  "scripts/check-syntax.js", "scripts/sync-portfolio.js", "scripts/validate-architecture.js",
  "src/audit.js", "src/claude.js", "src/cli.js", "src/context-hygiene.js", "src/hook-commands.js",
  "src/merge-portfolios.js", "src/paired-portfolio.js", "src/portfolio-html.js", "src/portfolio.js",
  "src/project-signals.js", "src/project-telemetry.js", "src/repository-links.js",
  "src/t3-catalog.js", "src/telemetry.js", "src/workspace.js",
];
for (const name of shipped) assert.ok(publication.has(name), `Package must include ${name}`);
assert.equal(publication.size, new Set(shipped).size, "Review new public package files");
assert.equal(plugin.name, pkg.name);
assert.equal(plugin.description, pkg.description);
assert.equal(plugin.skills, "./skills/");
for (const capability of ["Read", "Write"]) {
  assert.ok(plugin.interface?.capabilities?.includes(capability), `Plugin must declare ${capability}`);
}

function requireTerms(name, terms) {
  const content = read(name);
  for (const term of terms) assert.ok(content.includes(term), `${name} must include ${term}`);
}

requireTerms("skills/vibe-coding-analytics/SKILL.md", ["init", "analytics", "evolve", "portfolio", "/loop", "--session", "refresh"]);
requireTerms(".github/workflows/ci.yml", ["npm ci", "npm run ci", "npm pack --dry-run", "GITHUB_SHA", "%T"]);
requireTerms(".github/workflows/release.yml", ["release:", "npm run ci", "npm publish --provenance --access public"]);
requireTerms(".github/workflows/health-check.yml", ["schedule:", "npm view vibe-coding-analytics version", "npx --yes vibe-coding-analytics --version"]);
console.log("architecture validation ok");
