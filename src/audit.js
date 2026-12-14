import { analyzeContextHygiene, detectImportBoundarySensor, detectMultiHostDangerGuard } from "./context-hygiene.js";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { readJson, readDeclaredWorkspaceMembers, collectAllScripts, hasNodeFormattersAnywhere } from "./workspace.js";
import { allowedDangerousWithoutDeny, detectHooksConfig, isClaudeCodeProject, isDbProject, coversDefaults } from "./claude.js";

/**
 * Detect harness maturity across the whole repository, including git submodules
 * and nested subpackages. Root-anchored prefix matches miss polyglot monorepos,
 * so checks run against every project root plus a full-tree file walk.
 */
export function analyzeProject(cwd) {
  const roots = detectProjectRoots(cwd);
  const filesByRoot = new Map();
  const allFiles = new Set();
  for (const root of roots) {
    const local = new Set();
    filesByRoot.set(root, local);
    walk(root, "", 0, local, root === cwd ? allFiles : null);
  }

  const hasAt = (file) => roots.some((root) => filesByRoot.get(root).has(file));

  const packageJson = readJson(path.join(cwd, "package.json"));
  const members = readDeclaredWorkspaceMembers(cwd, packageJson);
  const { flat: scripts, byName: workspaceScripts, byDir: dirScripts, all: allScripts } = collectAllScripts(cwd, allFiles, packageJson, members);
  const shape = detectShape(cwd, packageJson);
  const untrackedHarness = untrackedHarnessFiles(cwd, allFiles);

  const { fractalDocs, hasTests, typed, validators, counts } = inventory(cwd, allFiles, filesByRoot);

  const instructions = readInstructions(roots);
  const numberedRules = instructions.rules.length;
  const lessons = numberedRules < 5 ? linkedLessons(cwd, allFiles) : 0;
  const decisions = analyzeDecisionSteering(allFiles, cwd);
  const ruleTrace = analyzeRuleTraceability(instructions.rules.filter(Boolean), allFiles, cwd);
  const validation = Boolean(allScripts.ci || allScripts.validate || allScripts.verify);
  const hooks = detectHooksConfig(roots, scripts, workspaceScripts, dirScripts);
  const isClaude = isClaudeCodeProject(allFiles);
  const hasFormatters = hasNodeFormattersAnywhere(cwd, packageJson, members);
  // N/A semantics: a check that does not apply to this project should neither
  // count as a "missing area" nor earn score weight. We mark it `na` so the
  // scoring loop and printReport can exclude it (a check that is merely `ok`
  // but inapplicable would otherwise inflate the score — a perverse incentive).
  const hooksPresent = hooks.postToolUseLint && hooks.postToolUseFormat;
  const hooksNa = !isClaude || (!hasFormatters && !hooksPresent);
  const multiHostGuard = detectMultiHostDangerGuard(cwd, allFiles);
  const guardNa = !isClaude && !multiHostGuard.present;
  const contextHygiene = analyzeContextHygiene(cwd, allFiles);
  const importBoundary = detectImportBoundarySensor(cwd, allFiles);
  // Entry-level completeness: every scaffolded default must already be present.
  // See denyGuardIsComplete for why family-level coverage was too coarse.
  const database = isDbProject({ files: allFiles, packageJson, roots }, members);
  const permissionsDeny = coversDefaults(hooks.deny, database);
  const checks = [
    check(
      "Project facts",
      hasAt("README.md") || hasAt("CLAUDE.md") || hasAt("AGENTS.md"),
      "Add a README or CLAUDE.md with architecture, setup, and validation commands.",
    ),
    check(
      "Agent instructions",
      hasAt("AGENTS.md") ||
        hasAt("CLAUDE.md") ||
        hasAt(".cursor/rules/") ||
        hasAt(".github/copilot-instructions.md"),
      "Add AGENTS.md or CLAUDE.md plus tool-specific instruction files where relevant.",
    ),
    check(
      "Single validation command",
      validation || anyMakefileTarget(roots, ["ci", "validate", "verify", "test"]),
      "Add a ci, validate or verify script, or a Makefile target that agents can run before completion.",
    ),
    check(
      "Typecheck",
      Boolean(allScripts["type-check"] || allScripts.typecheck || allScripts.lint) ||
        hasAt("go.mod") ||
        hasAt("pubspec.yaml") ||
        hasAt("tsconfig.json") || typed,
      "Add typecheck/lint scripts appropriate to the stack.",
    ),
    check(
      "Tests",
      hasTests ||
        hasAt("tests/") ||
        hasAt("test/") ||
        hasAt("vitest.config.ts") ||
        hasAt("playwright.config.ts") ||
        hasAt("pytest.ini"),
      "Add unit tests and at least one smoke test for critical flows.",
    ),
    check(
      "CI",
      hasAt(".github/workflows/") ||
        hasAt(".gitlab-ci.yml") ||
        hasAt(".circleci/config.yml"),
      "Add CI that runs the same local validation command.",
    ),
    check(
      "Project memory",
      hasAt("docs/project-state.md") || hasAt("docs/knowledge-base/") ||
        hasAt("docs/PRD/") ||
        hasAt("docs/architecture/") ||
        fractalDocs ||
        hasDocsMd(filesByRoot),
      "Add docs/knowledge-base patterns/constraints/known-issues, fractal CLAUDE.md, or docs/*.md.",
    ),
    check(
      "Reusable skills",
      hasAt(".ai/workflows/") || hasAt(".agents/skills/") || hasAt(".claude/commands/") || hasAt(".claude/skills/") || hasAt("skills/") || hasAt("docs/workflows/"),
      "Create reusable AI workflows such as .ai/workflows, skills, or tool-specific commands for validate, deploy, migrate, or debug.",
    ),
    check(
      "Specialist reviewers",
      hasAt(".claude/agents/") ||
        hasPluginAgents(allFiles) ||
        hasReviewerSkill(allFiles),
      "Add reviewer specs (.ai/reviewers/), tool-specific agents, or reviewer skills/plugins for high-risk areas.",
    ),
    check(
      "Architecture sensors",
      validators || anyMakefileTarget(roots, ["validate", "lint"]),
      "Add project-specific validators (scripts/*validate*/*verify*) for rules that should not rely on memory.",
    ),
    check(
      "Agent hooks",
      hooksNa || hooksPresent,
      !isClaude
        ? "N/A — not a Claude Code project (no CLAUDE.md / .claude/settings*.json). PostToolUse hooks apply to Claude Code; skip for Codex/Cursor/Copilot stacks."
        : !hasFormatters
          ? "N/A — prettier + eslint not found in dependencies. Install them (npm i -D prettier eslint) then run `vca init --write` to scaffold edit-time lint+format hooks; omitted so non-Node stacks don't fail on every edit."
          : "Add .claude/settings.json hooks.PostToolUse on Edit|Write to run eslint + prettier -- format-on-save stops style drift and catches errors at edit time. (vca init --write scaffolds this.)",
      hooksNa,
    ),
    check(
      "Dangerous-command guard",
      guardNa || permissionsDeny || multiHostGuard.present,
      guardNa
        ? "N/A — not a Claude Code project (no CLAUDE.md / .claude/settings*.json). permissions.deny is a Claude Code settings mechanism."
        : multiHostGuard.present && !permissionsDeny
          ? `Covered by repository gate(s): ${multiHostGuard.mechanisms.join(", ")}.`
          : "Add .claude/settings.local.json permissions.deny for irreversible commands (rm -rf, git push -f, git reset --hard, mkfs, dd, DROP TABLE) so agents cannot run them. (vca init --write scaffolds a default list.)",
      guardNa,
      { coveredFamilies: hooks.coveredDenyFamilies, multiHostMechanisms: multiHostGuard.mechanisms },
    ),
    check(
      "Deploy hooks",
      hasScriptPrefix(allScripts, ["deploy", "release"]) ||
        anyMakefileTarget(roots, ["deploy", "release"]) ||
        hasDeployArtifact(filesByRoot),
      "Add a deploy/release script, workflow, or skill so code is never deployed unverified.",
    ),
    check(
      "Rule sensors",
      !(hasAt("CLAUDE.md") || hasAt("AGENTS.md")) ||
        hasTests ||
        validators ||
        validation || Boolean(allScripts.lint || allScripts["type-check"] || allScripts.typecheck),
      "Rules in CLAUDE.md/AGENTS.md need computational sensors (tests, lint, validators); prose-only rules drift.",
    ),
    check(
      "Rules traceability",
      ruleTrace.ok,
      ruleTrace.na
        ? "Once you have many numbered rules, back each with a test/validator that references it by name -- aggregate enforcement alone hides prose-only rules."
        : ruleTrace.unenforcedCount === 0
          ? `All ${ruleTrace.total} numbered rule(s) appear referenced by a test or validator sensor.`
          : `${ruleTrace.unenforcedCount}/${ruleTrace.total} numbered rule(s) are not referenced by any test or validator -- add sensors that enforce them by name. Examples: ${ruleTrace.examples.join("; ")}`,
      ruleTrace.na,
    ),
    check(
      "Steering loop",
      numberedRules >= 5 || lessons >= 2 || decisions.ok,
      decisions.ok
        ? `Found ${decisions.count} numbered decision entries with ${decisions.signal}. Link decisions to tests or validators to avoid false-safety documentation.`
        : numberedRules >= 5 || lessons >= 2
          ? "Keep rules and lessons linked to regression tests or validation evidence."
          : `Link lessons to two task reports or tests, maintain five numbered rules, or promote five decisions. Found ${numberedRules} rules, ${lessons} links and ${decisions.count} decisions.`,
      false,
      { steeringEvidence: decisions.ok ? "decision-log" : lessons >= 2 ? "linked-lessons" : "numbered-rules" },
    ),
    check(
      "Failure observability",
      Boolean(allScripts.monitor) || hasObservabilitySensor(allFiles, cwd),
      "Add monitoring/alerting (monitor scripts, health workflows, error counters) so critical-path failures surface instead of failing silently.",
    ),
    check(
      "Cross-session memory",
      hasMemoryStore(filesByRoot),
      "Add cross-session memory (docs/decisions ADRs, .claude/memory, or a decisions log) so context persists across sessions.",
    ),
    check(
      "Harness files committed",
      untrackedHarness.length === 0,
      untrackedHarness.length === 0
        ? "Keep config/declaration files (env.d.ts, tsconfig.json, AGENTS.md) git-tracked; a broad gitignore rule (*.d.ts, *.env) silently drops them from CI checkouts."
        : `These harness files exist on disk but are NOT git-tracked -- remove the matching .gitignore rule (or 'git add -f'): ${untrackedHarness.join(", ")}`,
    ),
    check(
      "Context hygiene",
      contextHygiene.ok,
      contextHygiene.action,
      false,
      {
        oversizedDocs: contextHygiene.oversizedDocs,
        bloatedInstructions: contextHygiene.bloatedInstructions,
        activeDocsCount: contextHygiene.activeDocsCount,
      },
    ),
  ];

  enrichDepth(checks, counts, instructions, lessons, decisions);
  // Weighted score: critical foundation checks (validation/tests/CI) and
  // enforcement checks weigh more than depth/maturity checks, so missing CI
  // hurts the score more than missing "Reusable skills".
  const weightOf = (area) =>
    ({
      "Single validation command": 3, Tests: 3, CI: 3,
      "Agent instructions": 2, Typecheck: 2, "Rule sensors": 2,
      "Architecture sensors": 2, "Agent hooks": 2, "Deploy hooks": 2, "Harness files committed": 2,
    })[area] ?? 1;
  let earned = 0;
  let total = 0;
  for (const c of checks) {
    const w = weightOf(c.area);
    c.weight = w;
    // N/A checks are excluded from the denominator entirely: an inapplicable
    // check must not dilute a passing score, nor pad it when it would otherwise
    // be low. Only applicable checks (na === false) count toward earned/total.
    if (c.na) continue;
    total += w;
    if (c.ok) earned += w;
  }
  const score = total === 0 ? 100 : Math.round((earned / total) * 100);
  const warnings = detectWarnings(checks, { importBoundary });
  const allowedDangerous = allowedDangerousWithoutDeny({ roots }, hooks);
  if (allowedDangerous.length) {
    const fams = [...new Set(allowedDangerous.map((h) => h.family))].join(", ");
    warnings.push({
      code: "allow-span-dangerous",
      message: `permissions.allow entries span irreversible-command families (${fams}) with no matching deny; Claude Code deny overrides allow, so narrow them or add deny entries: ${allowedDangerous.map((h) => h.entry).join(", ")}`,
    });
  }
  const report = { cwd, shape, roots, files: allFiles, packageJson, scripts, workspaceScripts, dirScripts, checks, score, warnings, untrackedHarness, contextHygiene, importBoundary };
  return { report, claude: { isClaude, hooks, hasFormatters, permissionsDeny, database } };
}

/** Surface false-safety combinations (grounded in SKILL.md Red Flags). */
function detectWarnings(checks, { importBoundary } = {}) {
  const byArea = new Map(checks.map((c) => [c.area, c.ok]));
  const ok = (area) => byArea.get(area) === true;
  const warnings = [];
  if (ok("Tests") && !ok("CI")) {
    warnings.push({ code: "tests-without-ci", message: "Tests exist but no CI runs them -- they can drift to green-only-on-your-machine." });
  }
  if (ok("Agent instructions") && !ok("Tests") && !ok("CI")) {
    warnings.push({ code: "rules-without-enforcement", message: "Agent rules exist but no tests or CI enforce them -- prose-only rules drift." });
  }
  if (!ok("Single validation command") && (ok("Tests") || ok("CI"))) {
    warnings.push({ code: "no-single-command", message: "No single ci/validate command -- agents cannot prove the repo is healthy in one step." });
  }
  if (importBoundary?.hasEslint && !importBoundary.hasBoundaryRule) {
    warnings.push({ code: "no-import-boundaries", message: "ESLint is configured without no-restricted-imports -- add layer/import boundary rules so agents cannot leak server/provider code into client UI." });
  }
  return warnings;
}

function isTestFile(base) {
  return /(?:_test\.(?:go|dart|py)|\.(?:test|spec)\.(?:mjs|[jt]sx?))$/.test(base) ||
    (base.startsWith("test_") && base.endsWith(".py"));
}
/** Source-code extensions counted inside a recognized test directory.
 *  Allowlist (not blocklist) so placeholders (.gitkeep), binaries, fixtures,
 *  docs and configs are excluded in one shot. */
const TEST_DIR_SOURCE_EXT = /\.(?:[cm]?js|tsx?|jsx|py|go|rs|rb|java|kt|kts|c(?:pp|\+\+)?|h(?:pp|h)?|cc|sh|bash|zsh|dart|swift|php|cs|scala|clj|ex|exs|lua|pl|r|tcl)$/i;

function enrichDepth(checks, counts, instructions, lessons, decisions) {
  const set = (area, count, unit, stub, functional) => {
    const item = checks.find(check => check.area === area);
    if (!item?.ok) return;
    item.depth = `${count} ${unit}`;
    item.grade = count <= stub ? "stub" : count <= functional ? "functional" : "mature";
  };
  set("Tests", counts.tests, "test file(s)", 2, 10);
  set("Agent instructions", instructions.lines, "instruction line(s)", 10, 50);
  set("Reusable skills", counts.skills, "skill(s)", 1, 3);
  set("Architecture sensors", counts.validators, "validator script(s)", 1, 3);
  if (decisions.ok && instructions.rules.length < 5) set("Steering loop", decisions.count, "numbered decision(s)", 9, 19);
  else if (lessons >= 2) set("Steering loop", lessons, "linked record(s)", 9, 19);
  else set("Steering loop", instructions.rules.length, "numbered rule(s)", 9, 19);
}

function check(area, ok, action, na = false, extra = {}) {
  return { area, ok, action, na: Boolean(na), ...extra };
}

/** Project roots = cwd plus every git submodule path declared in .gitmodules. */
function detectProjectRoots(cwd) {
  const roots = [cwd];
  try {
    const gitmodules = path.join(cwd, ".gitmodules");
    if (fs.existsSync(gitmodules)) {
      const text = fs.readFileSync(gitmodules, "utf8");
      const base = fs.realpathSync(cwd);
      for (const [, value] of text.matchAll(/^[ \t]*path[ \t]*=[ \t]*(.+)$/gmi)) {
        const abs = path.resolve(cwd, value.trim());
        if (!fs.existsSync(abs)) continue;
        const relative = path.relative(base, fs.realpathSync(abs));
        if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue;
        if (fs.statSync(abs).isDirectory() && !roots.includes(abs)) roots.push(abs);
      }
    }
  } catch {
    /* ignore */
  }
  return roots;
}

function detectShape(cwd, packageJson) {
  if (fs.existsSync(path.join(cwd, ".gitmodules"))) return "git submodule monorepo";
  if (packageJson && packageJson.workspaces) return "npm workspaces monorepo";
  return "single project";
}

function anyMakefileTarget(roots, targets) {
  for (const root of roots) {
    try {
      const text = fs.readFileSync(path.join(root, "Makefile"), "utf8");
      for (const target of targets) {
        if (new RegExp(`^${target}:`, "m").test(text)) return true;
      }
    } catch {
      /* ignore */
    }
  }
  return false;
}

function linkedLessons(cwd, files) {
  const evidence = new Set();
  for (const index of files) {
    if (!/^docs\/(?:.*\/)?(?:process-lessons|lessons-learned|known-issues)\.md$/i.test(index)) continue;
    const source = path.join(cwd, index);
    let text;
    try {
      if (!fs.lstatSync(source).isFile()) continue;
      text = fs.readFileSync(source, "utf8");
    } catch {
      continue;
    }
    for (const [, target] of text.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
      const record = path.posix.join(path.posix.dirname(index), target);
      if (!files.has(record) || record === index) continue;
      if (isTestFile(path.posix.basename(record)) || /(^|\/)(tasks|assessments|postmortems)\/.+\.md$/i.test(record)) {
        evidence.add(record);
      }
    }
  }
  return evidence.size;
}

function readInstructions(roots) {
  const rules = [];
  let lines = 0;
  for (const root of roots) {
    for (const name of ["CLAUDE.md", "AGENTS.md"]) {
      let text;
      try {
        text = fs.readFileSync(path.join(root, name), "utf8").replace(/\n+$/, "");
      } catch {
        continue;
      }
      if (!text) continue;
      for (const line of text.split("\n")) {
        lines++;
        const match = line.match(/^\s*(?:[-*]\s*)?(?:规则|Rule)\s*\d+\b\s*[:：.\-—)]?\s*(.*)/i);
        if (match) rules.push(match[1].trim());
      }
    }
  }
  return { lines, rules };
}

/** Per-rule traceability: extract numbered-rule prose, pull keywords, and check each
 *  against a corpus of test/validator file contents. N/A (pass) when there are no
 *  numbered rules or no sensor corpus -- the coarse "Rule sensors" check covers the
 *  latter so we don't double-penalize. Chinese-only rules yield no keywords (no word
 *  boundaries) and are skipped rather than false-flagged. */
function analyzeRuleTraceability(rules, allFiles, cwd) {
  if (rules.length === 0) {
    return { ok: true, total: 0, unenforcedCount: 0, examples: [], na: true };
  }
  const sensorFiles = [];
  for (const f of allFiles) {
    if (f.endsWith("/")) continue; // directory entry, not a file
    const base = f.split("/").pop();
    const isSensor =
      isTestFile(base) ||
      /(^|\/)(test|tests|__tests__|scripts)\//i.test(f) ||
      /(validate|verify|check|lint)/i.test(f);
    if (!isSensor) continue;
    if (!/\.(?:[cm]?js|tsx?|jsx|py|go|rs|rb|ya?ml|md|sh|bash)$/i.test(base)) continue;
    sensorFiles.push(f);
  }
  let corpus = "";
  for (const f of sensorFiles.slice(0, 50)) {
    try {
      corpus += "\n" + fs.readFileSync(path.join(cwd, f), "utf8");
    } catch {
      /* ignore unreadable files */
    }
  }
  corpus = corpus.toLowerCase();
  if (!corpus.trim()) {
    return { ok: true, total: rules.length, unenforcedCount: 0, examples: [], na: true };
  }
  const STOPWORDS = new Set(
    "the a an to is are was must should may can cannot be in on at and or nor not do does for of with without when whenever before after each every all any no if then else this that these those it its their our your you we they them as by from into out up down using use used".split(" "),
  );
  let unenforced = 0;
  const examples = [];
  for (const rule of rules) {
    const kws = rule
      .toLowerCase()
      .split(/[^a-z0-9]+/i)
      .filter((w) => w.length >= 3 && !STOPWORDS.has(w));
    const unique = [...new Set(kws)].slice(0, 6);
    if (unique.length === 0) continue;
    if (!unique.some((kw) => corpus.includes(kw))) {
      unenforced += 1;
      if (examples.length < 3) examples.push(rule.slice(0, 70));
    }
  }
  return { ok: unenforced === 0, total: rules.length, unenforcedCount: unenforced, examples, na: false };
}

function inventory(cwd, allFiles, filesByRoot) {
  const merged = filesByRoot.size === 1 ? allFiles : new Set(allFiles);
  for (const [root, files] of filesByRoot) {
    if (root === cwd) continue;
    const prefix = path.relative(cwd, root).split(path.sep).join("/");
    for (const file of files) merged.add(`${prefix}/${file}`);
  }
  const counts = { tests: 0, skills: 0, validators: 0 };
  let agents = 0, claude = 0, typed = false, hasTests = false, validators = false;
  for (const file of merged) {
    const name = file.slice(file.lastIndexOf("/") + 1);
    const test = isTestFile(name);
    const validator = /(^|\/)scripts\//.test(file) && /validate|verify|check|lint/i.test(file);
    if (merged === allFiles || allFiles.has(file)) {
      if (name === "AGENTS.md") agents++;
      if (name === "CLAUDE.md") claude++;
      typed ||= name === "go.mod" || name === "pubspec.yaml" || name === "tsconfig.json";
      hasTests ||= test;
      validators ||= validator;
    }
    if (!name) continue;
    if (validator) counts.validators++;
    if (test || (/(^|\/)(tests?|__tests__)\//.test(file) && TEST_DIR_SOURCE_EXT.test(name))) counts.tests++;
    if (/(^|\/)skills\//.test(file) && name.toUpperCase() === "SKILL.MD") counts.skills++;
    if (/(^|\/)(\.ai|docs)\/workflows\//.test(file) && name.endsWith(".md")) counts.skills++;
  }
  return { counts, fractalDocs: agents >= 2 || claude >= 2, typed, hasTests, validators };
}

function hasDocsMd(filesByRoot) {
  for (const [, files] of filesByRoot) {
    for (const file of files) {
      if (file.startsWith("docs/") && file.endsWith(".md") && file !== "docs/README.md") {
        return true;
      }
    }
  }
  return false;
}

function hasPluginAgents(allFiles) {
  for (const file of allFiles) {
    // Relative paths have no leading slash, so match `.claude/plugins/<name>/agents/`
    // anywhere in the tree (root-level or nested), mirroring hasReviewerSkill.
    if (/\.claude\/plugins\/[^/]+\/agents\//i.test(file)) return true;
    // Codex plugins can package reviewer/agent definitions under their shipped
    // skill tree. Count those as specialist reviewer capability as well; this is
    // the plugin-distribution equivalent of `.claude/agents/`.
    if (/^skills\/[^/]+\/agents\/[^/]+\.(?:ya?ml|md)$/i.test(file)) return true;
  }
  return false;
}

function hasReviewerSkill(allFiles) {
  for (const file of allFiles) {
    if (/\.claude\/skills\/[^/]*(review|reviewer)/i.test(file)) return true;
    if (/(^|\/)\.ai\/reviewers\/[^/]*(review|reviewer)[^/]*\.md$/i.test(file)) return true;
    if (/(^|\/)docs\/reviewers\/[^/]*(review|reviewer)[^/]*\.md$/i.test(file)) return true;
  }
  return false;
}

/** True if any package script key starts with one of the given heads (e.g. deploy:prod). */
function hasScriptPrefix(scripts, prefixes) {
  for (const name of Object.keys(scripts)) {
    if (prefixes.includes(name.split(":")[0])) return true;
  }
  return false;
}

/** Deploy artifacts in scripts/workflows/skills. Scanned per root so a deploy
 *  hook inside a deep git submodule is not lost to the root scan depth cap. */
function hasDeployArtifact(filesByRoot) {
  for (const [, files] of filesByRoot) {
    for (const file of files) {
      if (/scripts\/[^/]*(deploy|release)/i.test(file)) return true;
      if (/\.github\/workflows\/[^/]*(deploy|release)/i.test(file)) return true;
      if (/\.claude\/skills\/[^/]*(deploy|release)/i.test(file)) return true;
    }
  }
  return false;
}

/** Observability sensors: monitor/alert/health files in script/workflow/worker paths,
 *  plus scheduled/long-running worker entrypoints that emit failure signals.
 *  README or docs that merely mention monitoring do not count. */
function hasObservabilitySensor(allFiles, cwd = process.cwd()) {
  for (const file of allFiles) {
    if (!/(monitor|alert|observability|health[-_]?check)/i.test(file)) continue;
    if (file.includes(".github/workflows/")) return true;
    if (file.startsWith("scripts/") || file.includes("/scripts/")) return true;
    if (file.startsWith("workers/") || file.includes("/workers/")) return true;
    if (/(^|\/)packages\/[^/]*(?:monitor|worker)[^/]*\//i.test(file)) return true;
  }

  for (const file of allFiles) {
    if (isScheduledWorkerConfig(file, cwd)) return true;
    if (isObservableWorkerEntrypoint(file, cwd)) return true;
  }
  return false;
}

function isScheduledWorkerConfig(file, cwd) {
  if (!/(^|\/)(?:wrangler|worker)\.toml$/i.test(file)) return false;
  if (!/(^|\/)(?:packages\/[^/]*(?:monitor|worker)[^/]*|workers\/[^/]+)\//i.test(file)) return false;
  try {
    const text = fs.readFileSync(path.join(cwd, file), "utf8");
    return /\[\s*triggers\s*\]|crons\s*=|cron\s*=/i.test(text);
  } catch {
    return false;
  }
}

function isObservableWorkerEntrypoint(file, cwd) {
  if (!/(^|\/)(?:packages\/[^/]*(?:monitor|worker)[^/]*|workers\/[^/]+)\/src\/[^/]+\.(?:[cm]?js|ts)$/i.test(file)) {
    return false;
  }
  try {
    const text = fs.readFileSync(path.join(cwd, file), "utf8");
    const hasAsyncFailureSurface =
      /\bwaitUntil\s*\(/.test(text) ||
      /\bconsole\.(?:error|warn)\s*\(/.test(text) ||
      /\bctx\.(?:waitUntil|passThroughOnException)\b/.test(text);
    const hasWorkerShape = /\b(?:fetch|scheduled)\s*\(/.test(text) || /\bexport\s+default\b/.test(text);
    return hasAsyncFailureSurface && hasWorkerShape;
  } catch {
    return false;
  }
}

/** Cross-session memory: ADR/decisions logs or agent memory stores.
 *  Scanned per root so submodule decision docs (e.g. backend/docs/decisions/) count. */
function hasMemoryStore(filesByRoot) {
  for (const [, files] of filesByRoot) {
    for (const file of files) {
      // Root-anchored (docs/decisions/) AND submodule paths (backend/docs/decisions/).
      if (/(^|\/)docs\/(decisions|adr)\//i.test(file)) return true;
      if (/\.claude\/memory\//i.test(file)) return true;
      if (/(^|\/)(DECISIONS|ARCHITECTURE[-_]DECISIONS)\.md$/i.test(file)) return true;
    }
  }
  return false;
}

/** True when f sits inside a nested repo/worktree/submodule: an ancestor dir carries its own .git. */
function insideNestedRepo(cwd, f) {
  const parts = f.split("/");
  for (let i = 1; i < parts.length; i += 1) {
    const ancestor = parts.slice(0, i).join("/");
    if (fs.existsSync(path.join(cwd, ancestor, ".git"))) return true;
  }
  return false;
}

/** Harness anchor files that exist on disk but are NOT git-tracked. A broad gitignore
 *  (*.d.ts, *.env) can silently drop env.d.ts/tsconfig.json/AGENTS.md from CI checkouts,
 *  so they reproduce locally but fail in CI. N/A outside a git repo. */
function untrackedHarnessFiles(cwd, allFiles) {
  if (!process.env.GIT_DIR) {
    let root = cwd;
    while (!fs.existsSync(path.join(root, ".git"))) {
      const parent = path.dirname(root);
      if (root === parent) return [];
      root = parent;
    }
  }
  const index = spawnSync("git", ["ls-files", "-z"], {
    cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
  });
  if (index.error?.code === "ENOENT") return [];
  if (index.error) throw index.error;
  if (index.status !== 0 && !fs.existsSync(path.join(cwd, ".git"))) return [];
  if (index.status !== 0) throw new Error(index.stderr.trim() || "Cannot read Git index");
  const tracked = new Set(index.stdout.split("\0"));
  const BUILD_OUT_RE = /(^|\/)(dist|build|\.next|\.astro|node_modules|out|coverage)\//i;
  const offenders = [];
  for (const f of allFiles) {
    const isAnchor = /(^|\/)(AGENTS\.md|CLAUDE\.md|env\.d\.ts|tsconfig\.json|jsconfig\.json)$/i.test(f)
      || (/\.d\.ts$/i.test(f) && !BUILD_OUT_RE.test(f));
    if (isAnchor && !tracked.has(f) && !insideNestedRepo(cwd, f)) offenders.push(f);
  }
  return offenders;
}

function walk(root, rel, depth, local, allFiles) {
  if (depth > (allFiles ? 7 : 5)) return;
  const dir = path.join(root, rel);
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (SCAN_SKIP_DIRS.has(entry.name)) continue;
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    const key = entry.isDirectory() ? `${childRel}/` : childRel;
    if (depth <= 5) local.add(key);
    allFiles?.add(key);
    if (entry.isDirectory()) walk(root, childRel, depth + 1, local, allFiles);
  }
}

/** Directories the scanner never descends into: dependency and build output
 *  plus test/tooling artifact dirs. Artifact dirs (test-results, .react-router,
 *  ...) are gitignored and often hold full copies of the source tree, so walking
 *  them inflates test counts and makes the "Harness files committed" check list
 *  hundreds of intentionally-ignored tsconfig.json / *.d.ts copies. */
const SCAN_SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", ".next", ".astro",
  "test-results", "playwright-report", ".react-router", ".wrangler", ".vite",
  ".turbo", ".svelte-kit", ".nuxt", ".output",
]);

/** Detect an actively used decision-log steering convention without treating any
 * old ADR collection as a feedback loop. A log needs at least five distinct
 * D/ADR identifiers and evidence of use: either an explicit promotion policy or
 * references to at least two of its identifiers outside the defining files. */
function analyzeDecisionSteering(allFiles, cwd) {
  const isDecisionFile = (file) =>
    /^(?:decisions\.md|docs\/decisions\.md|(?:docs\/)?(?:decisions|adr)\/[^/]+\.md)$/i.test(file);
  const decisionFiles = [...allFiles].filter((file) => !file.endsWith("/") && isDecisionFile(file));
  const ids = new Set();
  for (const file of decisionFiles) {
    try {
      const text = fs.readFileSync(path.join(cwd, file), "utf8");
      const re = /^[ \t]*\|?[ \t]*(?:#{1,6}\s*|[-*]\s*)?(D\d{2,}|ADR[- ]?\d{2,})\b/gim;
      let match;
      while ((match = re.exec(text)) !== null) ids.add(match[1].toUpperCase().replace(" ", "-"));
    } catch {
      /* ignore unreadable decision files */
    }
  }

  if (ids.size < 5) return { ok: false, count: ids.size };
  let hasPromotionPolicy = false;
  const referenced = new Set();
  for (const file of allFiles) {
    if (file.endsWith("/") || !/\.md$/i.test(file)) continue;
    try {
      const text = fs.readFileSync(path.join(cwd, file), "utf8");
      const isPolicyFile = /^(?:AGENTS|CLAUDE)\.md$/i.test(file) ||
        (/^docs\//i.test(file) && !/(?:^|\/)(?:changelog|release(?:-notes)?)(?:\.|\/)/i.test(file));
      if (isPolicyFile && /(?:^|\n)#{1,6}[^\n]{0,40}(?:promotion rules?|promot(?:e|ion)[^\n]{0,20}to|提升规则)/im.test(text)) {
        hasPromotionPolicy = true;
      }
      if (!isDecisionFile(file)) {
        for (const id of ids) {
          const flexible = id.replace("-", "[- ]?");
          if (new RegExp(`\\b${flexible}\\b`, "i").test(text)) referenced.add(id);
        }
      }
    } catch {
      /* ignore unreadable markdown files */
    }
  }
  const signal = hasPromotionPolicy
    ? "an explicit promotion policy"
    : `${referenced.size} cross-document decision references`;
  return { ok: ids.size >= 5 && (hasPromotionPolicy || referenced.size >= 2), count: ids.size, signal };
}
