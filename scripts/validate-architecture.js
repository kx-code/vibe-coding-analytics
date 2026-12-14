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
for (const dir of ["bin", "src", "scripts", "skills", "templates", ".ai/workflows", ".ai/reviewers", ".codex-plugin"]) {
  assert.ok(pkg.files?.includes(dir), `package.json files must include ${dir}`);
}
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

requireTerms("skills/vibe-coding-analytics/SKILL.md", ["init", "analytics", "evolve", "/loop", "--session", "refresh"]);
requireTerms(".github/workflows/ci.yml", ["npm ci", "npm run ci", "npm pack --dry-run", "GITHUB_SHA", "%T"]);
requireTerms(".github/workflows/release.yml", ["release:", "npm run ci", "npm publish --provenance --access public"]);
requireTerms(".github/workflows/health-check.yml", ["schedule:", "npm view vibe-coding-analytics version", "npx --yes vibe-coding-analytics --version"]);
console.log("architecture validation ok");
