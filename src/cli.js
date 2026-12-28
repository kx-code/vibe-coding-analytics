import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { execSync, spawnSync } from "node:child_process";
import { analyzeProject } from "./audit.js";
import { detectPackageManager } from "./workspace.js";
import { isClaudeCodeProject, claudeHooksSettings, claudePermissionsLocal, mergeHooksSettings, mergePermissionsLocal } from "./claude.js";
export { allowEntryDangerFamily, allowedDangerousWithoutDeny, defaultDenyList, denyGuardIsComplete, denyEntryFamily } from "./claude.js";

export async function runCli(argv) {
  if (argv.includes("--version") || argv.includes("-V")) {
    console.log(cliVersion());
    return;
  }

  const command = argv[0] === "scan" ? "analytics" : argv[0];
  if (argv.includes("--help")) return printHelp();
  if (command === "portfolio") {
    const { runPortfolio } = await import("./portfolio.js");
    console.log(await runPortfolio(argv.slice(1)));
    return;
  }
  const options = parseOptions(argv.slice(1));
  if (!["analytics", "init", "evolve", "telemetry"].includes(command)) return printHelp();
  const cwd = path.resolve(options.cwd || process.cwd());
  if (options.session) {
    if (command !== "analytics" || options.area || options.format !== "text" || options.write || options.ciFailures) {
      throw new Error("Use scan --session with only an optional --cwd path");
    }
    return querySession(cwd);
  }
  if (command === "telemetry") {
    const { collectTelemetry, formatTelemetryReport } = await import("./telemetry.js");
    const cwdFilter = options.all ? "" : (options.cwd || path.basename(process.cwd()));
    const report = await collectTelemetry({
      source: options.source,
      days: options.days,
      cwdFilter,
      top: options.top,
      includeSubagents: options.includeSubagents,
      ...(options.db ? { dbPath: options.db } : {}),
      ...(options.claudeDir ? { claudeDir: options.claudeDir } : {}),
    });
    if (options.format === "json") console.log(JSON.stringify(report, null, 2));
    else console.log(formatTelemetryReport(report));
    return;
  }

  const { report, claude } = analyzeProject(cwd);

  if (command === "analytics") {
    if (options.area) {
      const check = findCheck(report, options.area);
      if (!check) throw new Error(`Unknown area. Choose from ${report.checks.map(item => item.area).join(", ")}`);
      console.log(JSON.stringify(check));
    } else if (options.format === "json") {
      console.log(JSON.stringify({ ...report, files: [...report.files] }, null, 2));
    } else if (options.format === "brief") {
      const { score, gaps: missing, warnings } = summary(report);
      console.log(JSON.stringify({ score, missing, warnings }));
    } else if (options.format === "summary") {
      console.log(JSON.stringify(summary(report)));
    } else {
      printReport(report);
    }
    return;
  }

  if (command === "init") {
    printReport(report);
    const tools = resolveTools(report, options.tools);
    const files = buildInitFiles(report, tools);
    if (tools.claude) files.push(...claudeFiles(report, claude));
    writeOrPreview(cwd, files, options.write);
    return;
  }

  if (command === "evolve") {
    const plan = buildEvolutionPlan(report, options);
    const files = buildEvolutionFiles(report, plan);
    if (claude.isClaude) files.push(...claudeFiles(report, claude));
    printEvolution(report, plan);
    writeOrPreview(cwd, files, options.write);
  }
}

function summary(report) {
  return {
    score: report.score,
    gaps: report.checks.filter(item => !item.ok && !item.na).map(item => item.area),
    warnings: report.warnings.map(item => item.code),
  };
}

function findCheck(report, area) {
  return report.checks.find(item => item.area.toLowerCase() === area.toLowerCase());
}

async function querySession(cwd) {
  const { createInterface } = await import("node:readline");
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
  let report;
  for await (const line of input) {
    const query = line.trim();
    if (!report || query === "refresh") report = analyzeProject(cwd).report;
    const result = query === "summary" || query === "refresh"
      ? summary(report)
      : findCheck(report, query) ?? { error: "Unknown area", areas: report.checks.map(item => item.area) };
    if (!process.stdout.write(JSON.stringify(result) + "\n")) {
      await new Promise(resolve => process.stdout.once("drain", resolve));
    }
  }
}

/** Read the package version from the cli.js-adjacent package.json (ESM-safe). */
function cliVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    return pkg.version || "0.0.0-unknown";
  } catch {
    return "0.0.0-unknown";
  }
}

export function analyzeForTest(cwd) {
  return analyzeProject(path.resolve(cwd)).report;
}

export function parseOptions(args) {
  const options = {
    write: false, cwd: null, format: "text", ciFailures: false, tools: null,
    days: 7, source: "auto", top: 5, db: null, claudeDir: null, includeSubagents: false, all: false,
  };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--write") options.write = true;
    if (arg === "--session") options.session = true;
    if (["--tools", "--area", "--cwd", "--format", "--days", "--source", "--top", "--db", "--claude-dir"].includes(arg)) {
      const value = args[++index];
      if (!value?.trim() || value.startsWith("--")) throw new Error(`${arg} requires a value`);
      if (arg === "--days" || arg === "--top") {
        if (!Number.isSafeInteger(Number(value)) || Number(value) < 1) throw new Error(`${arg} requires a positive integer`);
        options[arg.slice(2)] = Number(value);
      } else {
        const key = arg === "--claude-dir" ? "claudeDir" : arg.slice(2);
        options[key] = arg === "--area" ? value.trim() : value;
      }
    }
    if (arg === "--ci-failures") options.ciFailures = true;
    if (arg === "--include-subagents") options.includeSubagents = true;
    if (arg === "--all") options.all = true;
  }
  return options;
}

function printHelp() {
  console.log(`vibe-coding-analytics

Usage:
  npx vibe-coding-analytics scan [--cwd path]
  npx vibe-coding-analytics init [--cwd path] [--tools a,b,c|all] [--write]
  npx vibe-coding-analytics evolve [--cwd path] [--write] [--ci-failures]
  npx vibe-coding-analytics portfolio [--cwd path | --projects list.json] [--telemetry --days 7] [--format text|brief|json|html]
  npx vibe-coding-analytics portfolio --report device=file.json [--report other=file.json]
  npx vibe-coding-analytics telemetry [--days 7] [--cwd filter|--all] [--source auto|codex|claude] [--format json]

Commands:
  scan       Audit the current project harness and print gaps (alias: analytics).
  init       Propose or write baseline AI coding harness files.
  evolve     Propose or write self-evolution loop files.
  telemetry  Analyze local Codex / Claude Code session logs for token usage, polling waste, and >4KB tool outputs.

Flags:
  --write         Create missing harness files instead of previewing them.
  --cwd path      Operate on a different directory (or substring filter for telemetry).
  --format json   (analytics/telemetry) Emit the report as JSON.
  --format brief  (scan) Emit score, missing area names and warning codes as JSON.
  --format summary (scan) Emit score, gap names and warning codes as JSON.
  --area "Tests"  (scan) Emit one check with its recommended action as JSON.
  --session       (scan) Read summary, area names or refresh from stdin, one per line.
  --ci-failures   (evolve) Mine recent CI failures via \`gh\` and list the worst offenders.
  --days n        (telemetry) Lookback window in days (default: 7).
  --source name   (telemetry) Session source: auto, codex, or claude (default: auto).
  --all           (telemetry) Include all repositories instead of filtering to the current folder name.
  --tools list    (init) Comma-separated AI tools to adapt for
                  (claude,cursor,kiro,copilot) or \`all\`. Default: only tools
                  already detected in the project.

By default commands are read-only.`);
}

export function printReport(report) {
  console.log(`Vibe Coding Analytics: ${report.cwd}`);
  console.log(`Project shape: ${report.shape}`);
  console.log(`Harness score: ${report.score}/100\n`);
  for (const item of report.checks) {
    const grade = item.grade ? ` · ${item.grade}` : "";
    const label = item.na ? "N/A" : item.ok ? "PASS" : "MISS";
    console.log(`${label}  ${item.area}${item.depth ? `  (${item.depth})` : ""}${grade}`);
    if (!item.ok && !item.na) console.log(`      ${item.action}`);
  }
  if (report.warnings && report.warnings.length) {
    console.log("\nWarnings:");
    for (const w of report.warnings) console.log(`! ${w.message}`);
  }
  const missing = report.checks.filter((c) => !c.ok && !c.na);
  if (missing.length) {
    console.log(
      `\n→ ${missing.length} missing area(s). Run \`vca evolve --write\` to backfill hooks, deny list, commands, and sensors — or \`vca init --write\` for the full baseline harness.`,
    );
  }
  if (report.shape !== "single project") {
    console.log(
      `\nScanned ${report.roots.length} project root(s): ${report.shape} aware (root + git submodules).`,
    );
  }
}

export function printEvolution(report, plan) {
  const safePlan = plan || buildEvolutionPlan(report);
  console.log(`Vibe Coding Evolution: ${report.cwd}`);
  console.log(`Project shape: ${report.shape}`);
  console.log("Adds a recurring improvement loop for extracting repeated work into rules, tests, commands, and skills.\n");
  if (safePlan.recommendations.length) {
    console.log("Promote these current gaps into durable sensors:");
    for (const r of safePlan.recommendations) console.log(`- ${r.area} -> ${r.promoteTo}`);
    console.log();
  } else {
    console.log("No missing harness areas detected. Focus on promoting repeated work from recent activity.\n");
  }
  if (safePlan.fixPatterns.hotFiles.length) {
    console.log(`Recent fix hotspots (${safePlan.fixPatterns.fixCommits} fix commits):`);
    for (const h of safePlan.fixPatterns.hotFiles) console.log(`- ${h.file} (${h.count}x)`);
    console.log();
  }
  if (safePlan.ciFailures && !safePlan.ciFailures.available) {
    console.log(`CI failure mining skipped (${safePlan.ciFailures.reason}): install and authenticate \`gh\` to enable --ci-failures.`);
    console.log();
  } else if (safePlan.ciFailures && safePlan.ciFailures.available && safePlan.ciFailures.failures.length) {
    console.log("Recent CI failures:");
    for (const f of safePlan.ciFailures.failures) console.log(`- ${f.workflow} (${f.count}x)`);
    console.log();
  } else if (safePlan.ciFailures && safePlan.ciFailures.available) {
    console.log("No recent CI failures.");
    console.log();
  }
}

/** Which AI tools a project actually uses, from existing tool-native config.
 *  Tool adapters (.cursor/, .kiro/, copilot-instructions, .claude/) are only
 *  scaffolded for tools in use (or forced via --tools) so a single-tool project
 *  is not littered with dead directories no tool reads. */
function usesCursor(allFiles) {
  // .cursorrules is Cursor's legacy root config (pre .cursor/rules/); still common.
  return allFiles.some((f) => f === ".cursor" || f.startsWith(".cursor/") || f.includes("/.cursor/") || f === ".cursorrules" || f.endsWith("/.cursorrules"));
}

function usesKiro(allFiles) {
  return allFiles.some((f) => f === ".kiro" || f.startsWith(".kiro/") || f.includes("/.kiro/"));
}

function usesCopilot(allFiles) {
  return allFiles.some((f) => f === ".github/copilot-instructions.md" || f.endsWith("/.github/copilot-instructions.md"));
}

/** Resolve the tool selection for init: `--tools all` or `--tools claude,cursor`
 *  forces tools; otherwise detect from the project's existing config files. */
function resolveTools(report, toolsFlag) {
  if (toolsFlag && /(^|,)all(,|$)/.test(toolsFlag)) {
    return { claude: true, cursor: true, kiro: true, copilot: true };
  }
  const files = report.files ? [...report.files] : [];
  const explicit = toolsFlag ? new Set(toolsFlag.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)) : null;
  const pick = (name, detected) => (explicit ? explicit.has(name) : detected);
  return {
    claude: pick("claude", isClaudeCodeProject(files)),
    cursor: pick("cursor", usesCursor(files)),
    kiro: pick("kiro", usesKiro(files)),
    copilot: pick("copilot", usesCopilot(files)),
  };
}

function buildInitFiles(report, tools = resolveTools(report)) {
  const name = report.packageJson?.name || path.basename(report.cwd);
  const commandPrefix = detectPackageManager(report.cwd, report.packageJson);
  // Multi-tool projects keep .ai/ as the shared portable source; single-tool
  // projects keep only the tool-native home so content is not duplicated.
  // (.ai/ also stays when Claude is absent: AGENTS.md points codex/other CLIs
  // at .ai/workflows as their only workflow home.)
  const toolCount = [tools.claude, tools.cursor, tools.kiro, tools.copilot].filter(Boolean).length;
  // Keep .ai/ enabled once the shared layer already exists on disk (e.g. a
  // tool-less project adopted Claude later): switching to the Claude-only
  // layout would orphan the still-present .ai/ files, strip their pointer
  // from AGENTS.md, and stop validating them. (Codex P2 #4062149881)
  const hasAiLayer = [...(report.files || [])].some((f) => f === ".ai" || f.startsWith(".ai/") || f.includes("/.ai/"));
  const writeAi = !tools.claude || toolCount >= 2 || hasAiLayer;
  const agentsArgs = [name, report.packageJson?.scripts, Boolean(report.packageJson), commandPrefix];
  const files = [
    file("AGENTS.md", agentInstructions(...agentsArgs, writeAi), refreshPointer(agentInstructions(...agentsArgs, !writeAi), writeAi ? "" : AGENT_SHARED_SECTION, writeAi ? AGENT_SHARED_SECTION : "")),
    file("docs/project-state.md", projectStateDoc()),
    file("docs/knowledge-base/patterns.md", "# Patterns\n\nDocument project-specific code patterns that agents should reuse.\n"),
    file("docs/knowledge-base/constraints.md", "# Constraints\n\nDocument rules that must not be violated. Promote repeated rules into tests or validators.\n"),
    file("docs/knowledge-base/known-issues.md", "# Known Issues\n\nTrack recurring failures, root causes, and the sensor added to prevent recurrence.\n"),
    file("docs/decisions/0001-harness-baseline.md", harnessDecision(name, tools, writeAi)),
    file("scripts/validate-harness.js", harnessValidatorScript(tools, writeAi), refreshHarnessValidator),
    file(".github/workflows/ci.yml", githubCiWorkflow(report)),
  ];
  if (writeAi) {
    files.push(
      ...["analytics", "init", "evolve", "steer"].map(name => asset(`.ai/workflows/${name}.md`)),
      file(".ai/workflows/ralph-loop.md", workflowRalphLoopDoc()),
      asset(".ai/reviewers/harness-reviewer.md"),
    );
  }
  if (tools.claude) {
    files.push(
      file("CLAUDE.md", claudeInstructions(name, writeAi), refreshPointer(claudeInstructions(name, !writeAi), writeAi ? CLAUDE_NATIVE_SOURCE : CLAUDE_AI_SOURCE, writeAi ? CLAUDE_AI_SOURCE : CLAUDE_NATIVE_SOURCE)),
      ...["analytics", "init", "evolve", "steer"].map(slashCommand),
      file(".claude/agents/harness-reviewer.md", harnessReviewerAgent(asset(".ai/reviewers/harness-reviewer.md").content)),
    );
  }
  if (tools.cursor) files.push(file(".cursor/rules/vibe-coding-analytics.mdc", cursorRule(name)));
  if (tools.kiro) files.push(file(".kiro/steering/vibe-coding-analytics.md", kiroSteering(name)));
  if (tools.copilot) files.push(file(".github/copilot-instructions.md", copilotInstructions(name)));
  return files;
}

function claudeFiles(report, claude) {
  const files = [];
  if (!claude.permissionsDeny) {
    files.push(file(".claude/settings.local.json", claudePermissionsLocal(claude.database), mergePermissionsLocal));
  }
  const hooks = claudeHooksSettings(report, claude);
  if (hooks) files.push(file(".claude/settings.json", hooks, (existing, incoming) =>
    mergeHooksSettings(existing, incoming, report.scripts, report.workspaceScripts, report.dirScripts)));
  return files;
}

const EVOLVE_PROMOTIONS = {
  "Context hygiene": { promoteTo: "TOC.md + .rgignore + monthly docs/archive/", action: "Keep AGENTS.md/CLAUDE.md <=250 lines, index >50KB docs with TOC.md, and archive old dated docs behind .rgignore." },
  "Project facts": { promoteTo: "README / CLAUDE.md", action: "Add a README or CLAUDE.md with architecture, setup, and validation commands." },
  "Agent instructions": { promoteTo: "AGENTS.md / CLAUDE.md rule", action: "Add AGENTS.md or CLAUDE.md so agents inherit stable project rules." },
  "Single validation command": { promoteTo: "package script / Makefile target", action: "Add an npm run ci/validate script (or a Makefile ci/validate target) that agents run before completion." },
  "Typecheck": { promoteTo: "typecheck script", action: "Add a typecheck/lint script appropriate to the stack." },
  "Tests": { promoteTo: "regression test", action: "Add a failing test for the most recent bug, then make it pass." },
  "CI": { promoteTo: "CI workflow", action: "Add CI that runs the same local validation command on every push." },
  "Project memory": { promoteTo: "docs/knowledge-base entry", action: "Add docs/knowledge-base patterns/constraints/known-issues." },
  "Reusable skills": { promoteTo: "project skill", action: "Create a skill for a repeated workflow (validate, deploy, migrate, debug)." },
  "Specialist reviewers": { promoteTo: "reviewer agent", action: "Add a reviewer agent for the highest-risk domain." },
  "Architecture sensors": { promoteTo: "architecture validator", action: "Add a scripts/validate validator for rules that should not rely on memory." },
  "Agent hooks": { promoteTo: ".claude/settings.json PostToolUse hooks", action: "Add PostToolUse(Edit|Write) hooks running eslint + prettier so every edit is lint+format checked at edit time." },
  "Dangerous-command guard": { promoteTo: ".claude/settings.local.json deny list", action: "Add permissions.deny for irreversible commands (rm -rf, git push -f, git reset --hard, mkfs, dd, DROP TABLE)." },
  "Deploy hooks": { promoteTo: "deploy script / CI workflow", action: "Add a deploy/release script or .github/workflows/*.yml so deployments are repeatable and auditable." },
  "Rule sensors": { promoteTo: "test / validator / lint rule", action: "Back prose rules with a computational sensor (test, lint rule, or scripts/validator) so violations are caught, not just documented." },
  "Rules traceability": { promoteTo: "named test / validator per rule", action: "For each numbered rule no sensor references, add a test or validator whose name/path mentions the rule keyword." },
  "Steering loop": { promoteTo: "lessons and regression evidence", action: "Link recurring issues in docs/knowledge-base/known-issues.md to regression tests or task reports." },
  "Failure observability": { promoteTo: "monitor / alert / health-check", action: "Add a monitor, alert, or health-check (script or CI cron) so critical-path failures surface instead of failing silently." },
  "Cross-session memory": { promoteTo: "ADR / decisions log", action: "Add docs/decisions/ ADRs or a .claude/memory log so decisions survive across sessions." },
  "Harness files committed": { promoteTo: "git-tracked harness files", action: "git add harness files that are gitignored or untracked so the next agent inherits them." },
};

/** Map each missing analytics check to a concrete promotion target (the "evolve" half of analytics). */
function evolutionRecommendations(report) {
  const recs = [];
  for (const item of report.checks) {
    if (item.ok) continue;
    const promotion = EVOLVE_PROMOTIONS[item.area];
    if (!promotion) continue;
    recs.push({ area: item.area, promoteTo: promotion.promoteTo, action: promotion.action });
  }
  return recs;
}

/** Read recent git history for fix commits + repeatedly-changed files. Degrades to empty when cwd is not a git repo. */
function recentFixPatterns(cwd, limit = 40) {
  let log = "";
  try {
    log = execSync(`git log --no-merges --pretty=format:%s --name-only -n ${limit} -- .`, {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
      timeout: 4000,
    });
  } catch {
    return { fixCommits: 0, hotFiles: [] };
  }
  let fixCommits = 0;
  const counts = new Map();
  let expectSubject = true;
  let inFixCommit = false;
  for (const raw of log.split("\n")) {
    const line = raw.trim();
    if (!line) { expectSubject = true; continue; }
    if (expectSubject) {
      inFixCommit = /\b(fix|bug|patch|hotfix)\b/i.test(line);
      if (inFixCommit) fixCommits += 1;
      expectSubject = false;
    } else if (inFixCommit) {
      counts.set(line, (counts.get(line) || 0) + 1);
    }
  }
  const hotFiles = [...counts.entries()]
    .filter(([, n]) => n >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([file, count]) => ({ file, count }));
  return { fixCommits, hotFiles };
}

/** Build a concrete evolution plan from analytics gaps + recent fix history.
 *  options.ciFailures opts into attaching a ciFailures block to the plan. */
export function buildEvolutionPlan(report, options = {}) {
  const plan = {
    recommendations: evolutionRecommendations(report),
    fixPatterns: recentFixPatterns(report.cwd),
  };
  if (options.ciFailures) {
    const gh = options.ghRunner || ((args, opts) => spawnSync("gh", args, opts));
    const probe = gh(["--version"], {});
    if (probe && probe.status === 0) {
      const run = gh(
        ["run", "list", "--status", "failure", "--limit", "10", "--json", "workflowName", "-q", ".[].workflowName"],
        { cwd: report.cwd, encoding: "utf8" },
      );
      const counts = new Map();
      for (const wf of (run && run.status === 0 ? run.stdout : "").split("\n").map((s) => s.trim()).filter(Boolean)) {
        counts.set(wf, (counts.get(wf) || 0) + 1);
      }
      const failures = [...counts.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([workflow, count]) => ({ workflow, count }));
      plan.ciFailures = { available: true, failures };
    } else {
      plan.ciFailures = { available: false, reason: "gh-not-found", failures: [] };
    }
  }
  return plan;
}

function buildEvolutionFiles(report, plan) {
  const name = report.packageJson?.name || path.basename(report.cwd);
  const safePlan = plan || buildEvolutionPlan(report);
  const files = [
    file("docs/knowledge-base/agent-evolution.md", evolutionDoc(name, safePlan)),
    ...["evolve", "steer"].map(slashCommand),
    file(".claude/skills/project-evolution/SKILL.md", projectEvolutionSkill(name)),
  ];
  return files;
}

function file(relativePath, content, merge) {
  return { relativePath, content, merge };
}

/** Wrap a merge strategy so an unparseable/partially-existing target file never
 *  crashes the run; skip with a warning instead and let the user merge manually. */
function safeMerge(mergeFn, existing, incoming, relativePath) {
  try {
    return mergeFn(existing, incoming);
  } catch (err) {
    console.warn(`  ! Skipped merge for ${relativePath}: existing file is not valid JSON or merge failed (${err.message}). Edit manually.`);
    return null;
  }
}

function writeOrPreview(cwd, files, write) {
  const create = [];
  const merge = [];
  for (const item of files) {
    const target = path.join(cwd, item.relativePath);
    if (write) {
      let current = cwd;
      for (const component of item.relativePath.split("/")) {
        current = path.join(current, component);
        const stat = fs.lstatSync(current, { throwIfNoEntry: false });
        if (!stat) break;
        if (stat.isSymbolicLink()) throw new Error(`Refusing to write through symbolic link: ${current}`);
      }
    }
    if (!fs.existsSync(target)) {
      create.push(item);
    } else if (typeof item.merge === "function") {
      // File exists but may be missing the keys we backfill; merge instead of skip.
      merge.push(item);
    }
    // else: exists and not mergeable -> intentionally leave the user's file alone.
  }
  if (!create.length && !merge.length) {
    console.log("\nNo missing harness files from this template set.");
    return;
  }

  if (create.length) {
    console.log(`\n${write ? "Writing" : "Would write"} ${create.length} file(s):`);
    for (const item of create) {
      console.log(`- ${item.relativePath}`);
      if (write) {
        const target = path.join(cwd, item.relativePath);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, item.content, { flag: "wx" });
      }
    }
  }
  if (merge.length) {
    console.log(`\n${write ? "Merging" : "Would merge"} into ${merge.length} existing file(s):`);
    for (const item of merge) {
      console.log(`- ${item.relativePath}`);
      if (write) {
        const target = path.join(cwd, item.relativePath);
        const existing = fs.readFileSync(target, "utf8");
        const merged = safeMerge(item.merge, existing, item.content, item.relativePath);
        if (merged !== null && merged !== existing) fs.writeFileSync(target, merged);
      }
    }
  }

  if (!write) console.log("\nRun again with --write to apply these changes.");
}

/** The .ai shared-source section appended to generated AGENTS.md. Deliberately
 *  input-independent (no name/scripts/pm) so refreshPointer can swap it even
 *  when other template inputs drifted between init runs. (Codex P2 #4062149885) */
const AGENT_SHARED_SECTION = `
## Shared Workflow Source

Use .ai/workflows/ for reusable workflow prompts and .ai/reviewers/ for
shared review criteria. Tool-native files are thin adapters that point back
to this file and .ai/; do not duplicate long-lived rules elsewhere.
`;

function agentInstructions(name, scripts, hasPackageJson = false, pm = "npm", hasAi = false) {
  // Emit `npm run <script>` rather than the raw body: locally installed binaries
  //  (vite, tsc, eslint) are only on PATH when run through npm scripts.
  const cmd = (...keys) => {
    for (const k of keys) if (scripts && scripts[k]) return `${pm} run ${k}`;
    return "";
  };
  const dev = cmd("dev", "start");
  const validate = cmd("verify", "validate", "ci");
  const build = cmd("build");
  const testCmd = cmd("test");
  const line = (label, value) => `- ${label}: ${value || ""}`;
  return `# ${name} Agent Instructions

## Project Facts

- Fill in architecture, runtime, deployment, and data model facts.
- Keep stable facts here. Put temporary notes in issues or plans.

## Commands

${line("Install", hasPackageJson ? `${pm} install` : "")}
${line("Dev", dev)}
${line("Validate", validate)}
${line("Build", build)}
${line("Test", testCmd)}

## Agent Rules

- Read project context before editing.
- Prefer existing patterns over new abstractions.
- Do not touch production services, secrets, or databases without explicit approval.
- Convert repeated failures into tests, validators, commands, or skills.
- End every working round by naming any rework or repeated fix; the second occurrence of the same fix must be promoted into a test, validator, rule, command, skill, or reviewer.

## Authorization

- Owner fills in: what is currently authorized (e.g. docs and harness scaffolding only; no business implementation, no production access).
- Silence is not approval: suggestions stay suggestions until the owner confirms.
${hasAi ? AGENT_SHARED_SECTION : ""}`;
}

/** The two layout variants of the CLAUDE.md guidance paragraph. Constant,
 *  input-independent text so refreshPointer can swap them under input drift.
 *  (Codex P2 #4062149885) */
const CLAUDE_AI_SOURCE = `Use .ai/workflows/ as the portable workflow source and .ai/reviewers/ as shared
review criteria. The .claude/commands/ files are Claude Code adapters; do not
duplicate long-lived rules here unless they are Claude-specific.`;
const CLAUDE_NATIVE_SOURCE = `Use .claude/commands/ as the workflow home and .claude/agents/ for reviewer
specs; do not duplicate long-lived rules here unless they are Claude-specific.
Run \`vca init --tools all --write\` if more AI tools are adopted later.`;

function copilotInstructions(name) {
  return `# ${name} Copilot Instructions

Canonical project guidance lives in AGENTS.md.

Use .ai/workflows/ for reusable workflow prompts and .ai/reviewers/ for review
criteria. Keep durable rules in AGENTS.md so other AI tools share the same
source of truth.
`;
}

function claudeInstructions(name, hasAi = true) {
  const source = hasAi ? CLAUDE_AI_SOURCE : CLAUDE_NATIVE_SOURCE;
  return `# ${name} Claude Code Instructions

Canonical project guidance lives in AGENTS.md.

${source}
`;
}

function cursorRule(name) {
  return `---
description: ${name} AI coding harness
alwaysApply: true
---

# ${name} Cursor Rule

Canonical project guidance lives in AGENTS.md.

Use .ai/workflows/ for portable workflow prompts and .ai/reviewers/ for review
criteria. Keep durable rules in AGENTS.md; add Cursor-specific details here only
when they cannot be expressed in the shared source.
`;
}

function kiroSteering(name) {
  return `---
inclusion: always
---

# ${name} Kiro Steering

Canonical project guidance lives in AGENTS.md.

Use .ai/workflows/ for portable workflow prompts and .ai/reviewers/ for review
criteria. Keep durable rules in AGENTS.md; add Kiro-specific steering here only
when it cannot be expressed in the shared source.
`;
}

function slashCommand(name) {
  const relativePath = `.claude/commands/${name}.md`;
  const template = new URL(`../templates/claude/commands/${name}.md`, import.meta.url);
  return file(relativePath, fs.readFileSync(template, "utf8"));
}

function asset(relativePath) {
  return file(relativePath, fs.readFileSync(new URL(`../${relativePath}`, import.meta.url), "utf8"));
}

function githubCiWorkflow(report) {
  const scripts = report.packageJson?.scripts || {};
  const run =
    scripts.ci ? "npm run ci" :
    scripts.validate ? "npm run validate" :
    scripts.verify ? "npm run verify" :
    scripts.test ? "npm test" :
    "npx --yes vibe-coding-analytics scan";
  return `name: CI

# Free-tier PRIVATE repos get ~2000 Actions minutes/month; the push trigger
# below re-runs the full suite on every commit and can exhaust them fast.
# Delete the push: block to run CI on pull requests only.

on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read

jobs:
  validate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "22"${report.files.has("package-lock.json") ? '\n          cache: "npm"' : ""}
      - name: Install dependencies
        if: hashFiles('package-lock.json') != ''
        run: npm ci
      - run: node scripts/validate-harness.js
      - name: Validate
        run: ${run}
`;
}

/** Provenance marker distinguishing vca-generated validators from custom
 *  scripts that happen to declare their own `const required` list. */
const VALIDATOR_LINK_CHECK = [
  "// Harness doc link integrity: every inline markdown link in the harness docs",
  "// must resolve (target file exists, heading anchor exists); absolute local",
  "// paths and targets outside the repository are rejected. External URLs are",
  "// ignored. Ported from real-project harness usage.",
  "const root = process.cwd();",
  "const docFiles = [\"AGENTS.md\", \"CLAUDE.md\", \"README.md\", \".github/copilot-instructions.md\"];",
  "const docRoots = [\"docs\", \".ai\"];",
  "function collectDocs(dir) {",
  "  const out = [];",
  "  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {",
  "    const p = path.join(dir, entry.name);",
  "    if (entry.isDirectory()) out.push(...collectDocs(p));",
  "    else if (entry.name.endsWith(\".md\")) out.push(p);",
  "  }",
  "  return out;",
  "}",
  "function prose(content) {",
  "  const kept = [];",
  "  let fence = \"\";",
  "  for (const line of content.split(/\\r?\\n/)) {",
  "    const m = line.match(/^\\s{0,3}(`{3,}|~{3,})(.*)$/);",
  "    if (m) {",
  "      if (!fence) fence = m[1];",
  "      // CommonMark: a closing fence may be followed only by whitespace, so",
  "      // a line like ```not-a-close inside a fence is fenced content, not a close.",
  "      else if (m[1][0] === fence[0] && m[1].length >= fence.length && !m[2].trim()) fence = \"\";",
  "      continue;",
  "    }",
  "    if (!fence) kept.push(line);",
  "  }",
  "  return kept.join(\"\\n\");",
  "}",
  "function anchors(content) {",
  "  const ids = new Set();",
  "  const add = (text) => {",
  "    const base = text.toLowerCase().replace(/[^\\p{L}\\p{M}\\p{N}_\\-\\s]/gu, \"\").replace(/\\s/g, \"-\");",
  "    let id = base;",
  "    for (let s = 1; ids.has(id); s += 1) id = base + \"-\" + s;",
  "    ids.add(id);",
  "  };",
  "  // ATX headings (# Title) and Setext headings (Title over === / ---) both get",
  "  // GitHub anchors; include both so links to Setext sections do not false-fail.",
  "  const lines = prose(content).split(/\\r?\\n/);",
  "  for (let i = 0; i < lines.length; i += 1) {",
  "    const atx = lines[i].match(/^#{1,6}\\s+(.+?)\\s*#*\\s*$/);",
  "    if (atx) { add(atx[1]); continue; }",
  "    if (lines[i].trim() && lines[i + 1] && /^ {0,3}(=+|-+)\\s*$/.test(lines[i + 1])) add(lines[i].trim());",
  "  }",
  "  return ids;",
  "}",
  "const docs = [",
  "  ...docFiles.filter((f) => fs.existsSync(f)),",
  "  ...docRoots.filter((d) => fs.existsSync(d)).flatMap((d) => collectDocs(d)),",
  "];",
  "const linkErrors = [];",
  "for (const file of docs) {",
  "  const content = prose(fs.readFileSync(file, \"utf8\"));",
  "  for (const m of content.matchAll(/\\]\\(([^)]+)\\)/g)) {",
  "    let target;",
  "    try {",
  "      // Strip an optional inline-link title (dest \"t\" / 't' / (t)); CommonMark",
  "      // requires whitespace between destination and title, so destinations",
  "      // containing quotes or parens without a preceding space are untouched.",
  "      const raw = m[1].replace(/^<|>$/g, \"\").replace(/\\s+(\"(?:[^\"\\\\]|\\\\.)*\"|'[^']*'|\\([^)]*\\))$/, \"\");",
  "      target = decodeURIComponent(raw);",
  "    } catch {",
  "      linkErrors.push(\"Invalid link encoding in \" + file);",
  "      continue;",
  "    }",
  "    if (/^file:/i.test(target)) {",
  "      linkErrors.push(\"Absolute local link in \" + file + \": \" + target);",
  "      continue;",
  "    }",
  "    if (target.startsWith(\"//\")) continue; // protocol-relative external URL",
  "    if (path.isAbsolute(target) || /^[a-zA-Z]:[\\\\/]/.test(target)) {",
  "      linkErrors.push(\"Absolute local link in \" + file + \": \" + target);",
  "      continue;",
  "    }",
  "    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;",
  "    const hash = target.indexOf(\"#\");",
  "    const filePart = hash === -1 ? target : target.slice(0, hash);",
  "    const frag = hash === -1 ? \"\" : target.slice(hash + 1);",
  "    const resolved = filePart ? path.resolve(path.dirname(file), filePart) : path.resolve(file);",
  "    const rel = path.relative(root, resolved);",
  "    if (rel === \"..\" || rel.startsWith(\"..\" + path.sep) || path.isAbsolute(rel)) {",
  "      linkErrors.push(\"Outside repository in \" + file + \": \" + target);",
  "      continue;",
  "    }",
  "    // Lexical containment is not enough: an in-repo symlink can point outside.",
  "    if (fs.existsSync(resolved)) {",
  "      try {",
  "        const relReal = path.relative(fs.realpathSync(root), fs.realpathSync(resolved));",
  "        if (relReal === \"..\" || relReal.startsWith(\"..\" + path.sep) || path.isAbsolute(relReal)) {",
  "          linkErrors.push(\"Outside repository in \" + file + \": \" + target);",
  "          continue;",
  "        }",
  "      } catch { /* unreadable realpath falls through to the file checks below */ }",
  "    }",
  "    if (filePart && (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile())) {",
  "      linkErrors.push(\"Broken file link in \" + file + \": \" + target);",
  "      continue;",
  "    }",
  "    if (frag && resolved.endsWith(\".md\") && !anchors(fs.readFileSync(resolved, \"utf8\")).has(frag)) {",
  "      linkErrors.push(\"Broken anchor in \" + file + \": \" + target);",
  "    }",
  "  }",
  "}",
].join("\n");

const VALIDATOR_MARKER =
  "// vibe-coding-analytics generated validator; init refreshes the required list below";

function harnessValidatorScript(tools = { claude: true, cursor: true, kiro: true, copilot: true }, writeAi = true) {
  const required = [
    "AGENTS.md",
    ...(tools.claude ? ["CLAUDE.md"] : []),
    ...(tools.copilot ? [".github/copilot-instructions.md"] : []),
    ...(tools.cursor ? [".cursor/rules/vibe-coding-analytics.mdc"] : []),
    ...(tools.kiro ? [".kiro/steering/vibe-coding-analytics.md"] : []),
    ".github/workflows/ci.yml",
    "docs/project-state.md",
    "docs/knowledge-base/patterns.md",
    "docs/knowledge-base/constraints.md",
    "docs/knowledge-base/known-issues.md",
    "docs/decisions/0001-harness-baseline.md",
    ...(writeAi
      ? [
          ".ai/workflows/analytics.md",
          ".ai/workflows/init.md",
          ".ai/workflows/evolve.md",
          ".ai/workflows/steer.md",
          ".ai/workflows/ralph-loop.md",
          ".ai/reviewers/harness-reviewer.md",
        ]
      : []),
    ...(tools.claude
      ? [
          ".claude/commands/analytics.md",
          ".claude/commands/init.md",
          ".claude/commands/evolve.md",
          ".claude/commands/steer.md",
          ".claude/agents/harness-reviewer.md",
        ]
      : []),
  ];
  return `#!/usr/bin/env node
${VALIDATOR_MARKER}
Promise.all([import("node:fs"), import("node:path")]).then(([fs, path]) => {

const required = ${JSON.stringify(required, null, 2)};

const missing = required.filter((file) => !fs.existsSync(file));
if (missing.length) {
  console.error(\`Missing harness files:\\n\${missing.map((file) => \`- \${file}\`).join("\\n")}\`);
  process.exit(1);
}

const agents = fs.readFileSync("AGENTS.md", "utf8");
if (!/npm run|pnpm run|yarn run|bun run|make /.test(agents)) {
  console.warn("AGENTS.md does not name concrete validation commands yet.");
}

${VALIDATOR_LINK_CHECK}

if (linkErrors.length) {
  for (const error of linkErrors) console.error(\`FAIL \${error}\`);
  process.exitCode = 1;
} else {
  console.log(\`PASS \${docs.length} harness documents; local links and heading anchors checked.\`);
  console.log("harness validation ok");
}
});
`;
}

/** Regenerate scripts/validate-harness.js only when its embedded required-file
 *  list changed (the tool set grew/shrunk between init runs); an unchanged
 *  validator is left byte-identical. (Codex P2 #4061862974) */
/** Refresh a generated pointer file (AGENTS.md / CLAUDE.md) whose only
 *  init-time variation is which home owns the shared workflows. When the tool
 *  set grows between init runs, an unmodified file from the other layout is
 *  upgraded byte-for-byte (existing === alternative). When OTHER template
 *  inputs (package name, scripts, package manager) also drifted between runs,
 *  byte comparison misreads the stale generated file as user-authored and the
 *  new .ai/ pointer never lands; in that case swap only the layout-varying
 *  section, which is input-independent constant text, preserving all other
 *  content including genuine user edits. (Codex P2 #4061989780, #4062149885) */
function refreshPointer(alternative, oldSection = "", newSection = "") {
  return (existing, incoming) => {
    if (existing === alternative) return incoming;
    if (oldSection && newSection) {
      return existing.includes(oldSection) ? existing.replace(oldSection, newSection) : existing;
    }
    if (!oldSection && newSection) {
      // Layout adds the section: only append to a file that still ends with the
      // generated constant tail, so hand-written AGENTS.md stays untouched.
      const tail = alternative.slice(alternative.lastIndexOf("\n", alternative.length - 2) + 1);
      return existing.endsWith(tail) && !existing.includes(newSection) ? existing + newSection : existing;
    }
    if (oldSection && !newSection) {
      return existing.includes(oldSection) ? existing.replace(oldSection, "") : existing;
    }
    return existing;
  };
}

function refreshHarnessValidator(existing, incoming) {
  const list = (s) => {
    const m = s.match(/const required = (\[[\s\S]*?\]);/);
    if (!m) return null;
    try { return JSON.parse(m[1]); } catch { return null; }
  };
  const prev = list(existing);
  const next = list(incoming);
  // A validator we cannot parse as generated (custom or hand-written) is left
  // untouched: replacing it would destroy user code. (Codex P1 #4061989769)
  if (!prev || !next || JSON.stringify(prev) === JSON.stringify(next)) return existing;
  // Template body comparison ignores the marker and the embedded list, so a
  // byte-identical (legacy or current) generated validator upgrades wholesale.
  const body = (s) => s.replace(`${VALIDATOR_MARKER}\n`, "").replace(/const required = (\[[\s\S]*?\]);/, "const required = REQUIRED;");
  if (body(existing) === body(incoming)) return incoming;
  // Marker + locally tweaked body: refresh only the embedded required list.
  // A custom script declaring its own required list has no marker and a body
  // that never matches the template, so it stays byte-for-byte untouched.
  // (Codex P1 review of 2712916)
  if (!existing.includes(VALIDATOR_MARKER)) return existing;
  return existing.replace(/const required = (\[[\s\S]*?\]);/, `const required = ${JSON.stringify(next)};`);
}

function harnessDecision(name, tools = { claude: true, cursor: true, kiro: true, copilot: true }, writeAi = true) {
  const adapters = [
    ...(tools.claude ? ["CLAUDE.md and .claude/commands/"] : []),
    ...(tools.cursor ? [".cursor/rules/"] : []),
    ...(tools.kiro ? [".kiro/steering/"] : []),
    ...(tools.copilot ? [".github/copilot-instructions.md"] : []),
  ].join(", ");
  return `# ADR 0001: Establish AI Coding Harness

## Status

Accepted

(Values: Proposed / Accepted / Superseded / Withdrawn — an unanswered suggestion is not Accepted.)

## Context

${name} needs stable project facts, repeatable validation, shared memory, review
roles, and feedback loops so AI coding agents can work safely across sessions.

## Decision

Keep a minimal harness in version control:

- AGENTS.md for stable commands and rules.
${adapters ? `- ${adapters} as native adapters for mainstream AI tools.\n` : ""}- docs/knowledge-base/ for patterns, constraints, and known issues.
- docs/decisions/ for cross-session architectural decisions.
${writeAi ? `- .ai/workflows/ for reusable workflows that any AI CLI or IDE can read.\n- .ai/reviewers/harness-reviewer.md for harness-focused review guidance.\n` : ""}- scripts/validate-harness.js and CI as executable sensors.

## Consequences

When a bug, review comment, or repeated manual step appears, promote it into a
test, validator, rule, command, skill, reviewer, or decision record rather than
leaving it as session-only memory.
`;
}

function harnessReviewerAgent(content) {
  return `---
name: harness-reviewer
description: Review AI coding harness changes for missing sensors, unsafe agent rules, CI gaps, and weak feedback loops.
---

${content}`;
}

function projectStateDoc() {
  return `# Project State

Single source for "where we are". Keep exactly one current phase and one next
step; history belongs in docs/decisions or the archive.

## Current Phase

<!-- one phase only, e.g. scaffolding / implementation / hardening -->

## Next Step

<!-- the single next action or decision -->

## Last Round

- Changed:
- Evidence:
- Checks run:
- Unverified:
- Next question:
`;
}

function workflowRalphLoopDoc() {
  return `# Bounded Autonomous Loop (Ralph)

Status: optional workflow card. Use for tasks whose acceptance is
machine-checkable (for example \`npm run ci\`). Do not use for business
decisions, money or policy semantics, or anything needing user confirmation.

## Task Card (fill in before starting)

Goal: <one sentence>
Acceptance command: <e.g. npm run ci or a subset>
Budget: <max rounds, default 10>
Extra no-go zones: <beyond the universal list below>

These four fields are frozen once round 1 begins; only round-log lines may be
appended to this card. Editing the Goal, Acceptance command, Budget, or
no-go zones mid-loop (for example swapping the acceptance command for a
trivially passing one) is a needs-human hard stop, not a steering option.

## Protocol

1. Each round: read STEERING.md at the repository root for new steering ->
   read current state -> make the smallest possible change -> run the
   acceptance command -> append one round-log line to the task card
   (round number / change / acceptance result).
2. Stop when any holds: acceptance passes; budget exhausted; a needs-human
   condition fires.
3. Needs human (hard stop, not steerable): changes to confirmed decisions,
   money or permission semantics, content disputes the checks cannot judge,
   conflicts with unmerged changes from others. Steering instructions that
   demand these also hard-stop.
4. Two consecutive failing rounds without progress: stop and report the
   blocker. Do not grind.

## Universal No-Go Zones

- No commit, push, deploy, or calls to real money/production endpoints.
- Do not modify confirmed decisions; candidates stay candidates.
- Do not weaken a checker or test to make it pass.
- Do not edit the frozen task-card fields (goal, acceptance command, budget,
  no-go zones) to reach the stop condition; that is a needs-human hard stop.
- Do not overwrite unmerged work from others.

## Close-Out

Report: what changed / evidence / checks run / unverified items / next
question. Promote anything repeated into a durable asset (test, validator,
rule, command, skill, reviewer).
`;
}

function evolutionDoc(name, plan) {
  const safePlan = plan || { recommendations: [], fixPatterns: { fixCommits: 0, hotFiles: [] } };
  const recLines = safePlan.recommendations.length
    ? safePlan.recommendations.map((r) => `- ${r.area} -> ${r.promoteTo}: ${r.action}`).join("\n")
    : "- No missing harness areas detected. Keep promoting repeated work into durable sensors.";
  const hotspotSection = safePlan.fixPatterns.hotFiles.length
    ? [
        "## Recent Fix Hotspots",
        "",
        `${safePlan.fixPatterns.fixCommits} fix commit(s) found in recent history. Files changed more than once are regression-test candidates:`,
        "",
        ...safePlan.fixPatterns.hotFiles.map((h) => `- ${h.file} (${h.count}x)`),
        "",
      ].join("\n")
    : "";
  return `# ${name} Agent Evolution Loop

Use this document to record how the project harness improves over time.

## Loop Inputs

- Recent user corrections
- Repeated shell commands
- Failed tests or CI failures
- Review comments
- Production incidents
- Manual checklist items that keep recurring

## Current Gaps -> Promote To

${recLines}

${hotspotSection}## Promotion Rules

- Repeated bug -> regression test or validator
- Repeated command sequence -> slash command or package script
- Repeated domain workflow -> skill
- Repeated review concern -> specialist reviewer agent
- Repeated ambiguous instruction -> AGENTS.md or CLAUDE.md update

## Loop Cadence

Use a short local loop during active development and a slower scheduled review for documentation drift.
`;
}

function projectEvolutionSkill(name) {
  return `---
name: project-evolution
description: Use when repeated work, user corrections, failed checks, review comments, or operational incidents suggest this project's AI coding harness should be improved with tests, validators, commands, rules, skills, or reviewer agents.
---

# Project Evolution

Review recent work in ${name} and promote repeated patterns into durable harness improvements.

## Process

1. Gather recent corrections, failed checks, repeated commands, and review comments.
2. Classify each item as bug, workflow, ambiguity, safety risk, or missing context.
3. Add the smallest durable sensor: test, validator, command, rule, skill, or reviewer.
4. Run available validation.
5. Record the change in docs/knowledge-base/agent-evolution.md.

Do not touch production systems or secrets during evolution unless explicitly asked.
`;
}
