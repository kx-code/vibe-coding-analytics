import { spawnSync } from "node:child_process";

const status = spawnSync("git", ["status", "--porcelain=v1", "-z", "--no-renames", "-uall"], { encoding: "utf8" });
const changes = status.status === 0 ? status.stdout.split("\0").filter(Boolean) : [];
const docsOnly = !process.env.CI && changes.length > 0 && changes.every(entry =>
  /^(?:[ AM]{2}|\?\?) (?:README|AGENTS|CLAUDE|docs\/.+)\.md$/.test(entry)
);
const npm = process.env.npm_execpath ? [process.execPath, process.env.npm_execpath] : ["npm"];
console.log(docsOnly ? "Documentation checks only" : "Full CI checks");
const result = docsOnly
  ? spawnSync(process.execPath, ["scripts/validate-architecture.js"], { stdio: "inherit" })
  : spawnSync(npm[0], [...npm.slice(1), "run", "ci"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
if (result.error) throw result.error;
if (result.stderr) process.stderr.write(result.stderr);
if (result.status && result.stdout) process.stdout.write(result.stdout);
if (!docsOnly && result.status === 0) console.log("Lint, tests and architecture checks passed.");
process.exitCode = result.status ?? 1;
