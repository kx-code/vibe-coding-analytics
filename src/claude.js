import fs from "node:fs";
import path from "node:path";
import { readJson, readDeclaredWorkspaceMembers, detectPackageManager } from "./workspace.js";
import { matcherFiresOn, matcherIsEditWriteEntry, commandPurposes } from "./hook-commands.js";

const DANGEROUS_CMD_FAMILIES = [
  // rm-recursive
  { fam: "rm-recursive", pats: [
      "rm\\s+.*?-[frRivIdP]*[rR][frRivIdP]*(?=\\s|$)",
      "rm\\s+.*?--recursive\\b",
  ] },
  // git-force-push
  { fam: "git-force-push", pats: [
      "git\\s+push\\b.*?\\s(?:--force|-[fqvnutd]*f[fqvnutd]*)(?:\\s|$)",
  ] },
  // git-hard-reset
  { fam: "git-hard-reset", pats: [
      "git\\s+reset\\b.*?\\s--hard(?:\\s|$)",
  ] },
  // git-clean-force
  { fam: "git-clean-force", pats: [
      // git clean needs a FORCE flag to actually delete (without -f git refuses;
      // -n/--dry-run only previews). Require -f in a short-flag cluster or
      // --force, so `Bash(git clean -n:*)` (a safe preview) does not false-satisfy
      // the guard and skip scaffolding of rm -rf / force-push protection.
      "git\\s+clean\\b.*?(?:--force\\b|-[fdxXnie]*f[fdxXnie]*(?:\\s|$))",
  ] },
  // device-write
  { fam: "device-write", pats: [
      "mkfs(?![\\w-])",
      "dd\\s+.*?\\bof\\s*=\\s*\\/dev\\/",
      ">\\s*\\/dev\\/sd",
  ] },
  // sql-destructive
  { fam: "sql-destructive", pats: [
      "drop\\s+(?:table|database)",
      "truncate(?![\\w-])",
      // SQL reaches the DB through a client, not as a bare command: block the
      // execute flags. Lookahead-terminated so `psql --cluster` / `mysql -u`
      // (where -c/-e is a substring of a different flag) don't false-match.
      "psql\\s+.*?-(?:c|f)(?=\\s|$)",
      "mysql\\s+.*?(?:-e|--execute)(?=\\s|$)",
      // prisma reset runs through any package manager's runner (`npx`, `pnpm exec`,
      // `yarn exec`, `bunx`), each prefixing the command differently. An optional
      // runner + `.*?` for its subcommand lets the detector (and denyEntryFamily)
      // recognize wrapper-wrapped forms, not just bare `prisma …`. (Codex P1 #3663410490.)
      "(?:(?:npx|pnpm|yarn|bunx?)\\s+.*?)?prisma\\s+migrate\\s+reset\\b",
  ] },
  // pipe-to-shell
  { fam: "pipe-to-shell", pats: [
      "curl.*\\|\\s*(?:sh|bash)",
      "wget.*\\|\\s*(?:sh|bash)",
  ] },
];

const DANGEROUS_FAMILY_RES = new Map(
  DANGEROUS_CMD_FAMILIES.map((f) => [f.fam, new RegExp("^(?:" + f.pats.join("|") + ")", "i")]),
);

/** A Claude Code deny entry looks like `Bash(<command>:<qualifier>)` (or
 *  `Bash(<command>)`). */
export function denyEntryFamily(entry) {
  const m = String(entry).trim().match(/^Bash\(([^)]*)\)$/);
  if (!m) return null;
  let cmd = m[1];
  if (cmd.endsWith(":*")) cmd = cmd.slice(0, -2);
  // Recognize the dangerous command behind a leading `sudo` runner: sudo is a
  // privilege escalator, not the command itself, so `sudo rm -rf` / `sudo git
  // push --force` resolve to the dangerous verb after sudo (and its trailing
  // space) are stripped. (Codex P2 #3659066974)
  const stripped = cmd.replace(/^sudo\b\s*/, "");
  for (const [fam, re] of DANGEROUS_FAMILY_RES) {
    if (re.test(stripped)) return fam;
  }
  if (/^(?:sudo\s+)+rm\b/.test(cmd)) return "rm-recursive";
  return null;
}

/** Detect Claude Code hooks + permission-guard config for the PRIMARY project
 *  root (roots[0], where Claude runs and where init/evolve scaffold settings). */
export function detectHooksConfig(roots, scripts, workspaceScripts, dirScripts) {
  const primary = roots?.[0];
  const settings = primary ? readJson(path.join(primary, ".claude", "settings.json")) : null;
  const local = primary ? readJson(path.join(primary, ".claude", "settings.local.json")) : null;
  let editLint = false, writeLint = false, editFormat = false, writeFormat = false;
  for (const file of [settings, local]) {
    const postTool = file?.hooks?.PostToolUse;
    const entries = Array.isArray(postTool) ? postTool : postTool ? [postTool] : [];
    for (const entry of entries) {
      const firesEdit = matcherFiresOn(entry?.matcher, "Edit");
      const firesWrite = matcherFiresOn(entry?.matcher, "Write");
      // Skip a matcher that fires on NEITHER edit tool (e.g. WebFetch) — it
      // carries no edit-time coverage. An empty matcher is a catch-all (fires on
      // every tool), honoring a no-explicit-matcher lint+format setup.
      if (!firesEdit && !firesWrite) continue;
      // Classify each hook command individually (not the joined blob): a single
      // wide matcher entry may carry a lint hook AND a format hook, and a
      // quoted status echo inside one command must not flip the other purpose.
      const purposes = new Set();
      for (const hook of Array.isArray(entry?.hooks) ? entry.hooks : []) {
        for (const purpose of commandPurposes(hook?.command, scripts, workspaceScripts, dirScripts)) {
          purposes.add(purpose);
        }
      }
      if (firesEdit) {
        if (purposes.has("lint")) editLint = true;
        if (purposes.has("format")) editFormat = true;
      }
      if (firesWrite) {
        if (purposes.has("lint")) writeLint = true;
        if (purposes.has("format")) writeFormat = true;
      }
    }
  }
  const postToolUseLint = editLint && writeLint;
  const postToolUseFormat = editFormat && writeFormat;
  const deny = denyEntries([settings, local]);
  const families = new Set([...deny].map(denyEntryFamily).filter(Boolean));
  const allow = [settings, local].flatMap(file =>
    Array.isArray(file?.permissions?.allow) ? file.permissions.allow.map(String) : []);
  return { postToolUseLint, postToolUseFormat, editLint, writeLint, editFormat, writeFormat, deny, allow, coveredDenyFamilies: [...families] };
}

function denyEntries(settings) {
  const entries = new Set();
  for (const file of settings) {
    const deny = file?.permissions?.deny;
    if (Array.isArray(deny)) for (const entry of deny) entries.add(String(entry).trim());
  }
  return entries;
}

/** A user-authored Claude skill: a path under .claude/skills/ that names a
 *  skill OTHER than `project-evolution` (the ONE skill `evolve --write`
 *  scaffolds for every stack, not gated on Claude detection). */
function isUserAuthoredSkillPath(f) {
  return /(?:^|\/)\.claude\/skills\/(?!project-evolution(?:\/|$))[^/]+/.test(f);
}

// The flat command files `vca init`/`evolve` scaffold. Counting them would make a
// freshly-evolved non-Claude baseline look like a Claude project (see the
// "commands-only dir must NOT count" test), so they are excluded below.
const GENERATED_COMMAND_TOPS = new Set(["analytics", "init", "evolve", "steer"]);
const GENERATED_AGENT_TOPS = new Set(["harness-reviewer"]);

/** A user-authored Claude Code slash command (`.claude/commands/<name>.md`) — one
 *  NOT generated by `vca init`/`evolve`. */
function isUserAuthoredCommandPath(f) {
  const m = f.match(/(?:^|\/)\.claude\/commands\/(.+)$/i);
  if (!m || !m[1].endsWith(".md")) return false;
  const top = m[1].slice(0, -3);
  if (top.includes("/")) return true;           // nested command -> user-authored
  return !GENERATED_COMMAND_TOPS.has(top);       // flat -> excluded only if generated
}

function isUserAuthoredAgentPath(f) {
  const m = f.match(/(?:^|\/)\.claude\/agents\/(.+)$/i);
  if (!m || !m[1].endsWith(".md")) return false;
  const top = m[1].slice(0, -3);
  if (top.includes("/")) return true;
  return !GENERATED_AGENT_TOPS.has(top);
}

export function isClaudeCodeProject(allFiles) {
  for (const f of allFiles) {
    if (isUserAuthoredRulesPath(f)) return true;
    if (f === "CLAUDE.md" || f.endsWith("/CLAUDE.md")) return true;
    if (f === ".claude/settings.json" || f.endsWith("/.claude/settings.json")) return true;
    if (f === ".claude/settings.local.json" || f.endsWith("/.claude/settings.local.json")) return true;
    if (isUserAuthoredAgentPath(f)) return true;
    if (isUserAuthoredSkillPath(f)) return true;
    if (isUserAuthoredCommandPath(f)) return true;
  }
  return false;
}

/** DB projects get extra deny guards (DROP/TRUNCATE) since those are
 *  irreversible in any stack with a database. Detected from migrations,
 *  ORM configs, or package deps. */
export function isDbProject(report, members) {
  for (const file of report.files) {
    if (/prisma\/schema|drizzle|knexfile|migrations\/|schema\.sql|(?:^|\/)supabase\//i.test(file)) return true;
  }
  const DB_DEP_NAMES = [
    "prisma", "@prisma/client", // Prisma: CLI devDep + runtime client
    "drizzle-orm", "drizzle-kit", // Drizzle: ORM + migration toolkit
    "knex", "typeorm", "sequelize", // SQL query builders / ORMs
  ];
  const hasDbDep = (pkg) => {
    const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
    return Object.keys(deps).some((name) => DB_DEP_NAMES.includes(name));
  };
  if (hasDbDep(report.packageJson)) return true;
  const primary = report.roots?.[0];
  const workspaces = members ?? (primary ? readDeclaredWorkspaceMembers(primary, report.packageJson) : []);
  return workspaces.some(member => hasDbDep(member.pkg));
}

/** Default irreversible-command deny list, generalized from production rules.
 *  Bash(...) patterns follow Claude Code permission syntax. */
export function defaultDenyList(report) {
  return denyListFor(isDbProject(report));
}

function denyListFor(database) {
  const deny = [
    "Bash(rm -rf:*)",
    "Bash(rm -fr:*)",
    "Bash(rm -Rf:*)",
    "Bash(rm -r *)",
    "Bash(rm -R *)",
    "Bash(rm --recursive *)",
    "Bash(rm -f -r *)",
    "Bash(rm -f -R *)",
    "Bash(rm --force --recursive *)",
    "Bash(rm --force -r *)",
    "Bash(rm -r /)",
    "Bash(rm -rv:*)", "Bash(rm -vr:*)", "Bash(rm -Rv:*)", "Bash(rm -vR:*)",
    "Bash(rm -ri:*)", "Bash(rm -ir:*)", "Bash(rm -rI:*)", "Bash(rm -Ir:*)",
    "Bash(rm -rd:*)", "Bash(rm -dr:*)", "Bash(rm -Rd:*)", "Bash(rm -dR:*)",
    // Force + capital-recursive reorder, completing the -rf/-fr/-Rf set above.
    "Bash(rm -fR:*)",
    "Bash(git push --force:*)",
    "Bash(git push -f:*)",
    // A lone star in a Claude Code Bash pattern spans multiple arguments, so
    // these catch a force flag placed AFTER the refspec — e.g. `git push origin
    // main --force` — which the prefix-only colon-star entries above miss (those
    // only match when the flag comes first). Git accepts the trailing placement.
    "Bash(git push * --force)",
    "Bash(git push * -f)",
    "Bash(git push * --force *)",
    "Bash(git push * -f *)",
    "Bash(git push -qf:*)",
    "Bash(git push -fq:*)",
    "Bash(git push * -qf)",
    "Bash(git push * -fq)",
    "Bash(git push * -qf *)",
    "Bash(git push * -fq *)",
    "Bash(git reset --hard:*)",
    "Bash(git reset * --hard:*)",
    "Bash(git clean -f:*)",
    "Bash(git clean -fd:*)",
    "Bash(git clean -df:*)",
    "Bash(git clean --force:*)",
    "Bash(sudo rm:*)",
    "Bash(mkfs:*)",
    "Bash(dd of=/dev/:*)",
    "Bash(dd * of=/dev/:*)",
    "Bash(sudo mkfs:*)",
    "Bash(sudo dd of=/dev/:*)",
    "Bash(sudo dd * of=/dev/:*)",
    "Bash(> /dev/sd:*)",
    "Bash(:> *)",
    "Bash(curl *|sh)",
    "Bash(curl *| sh)",
    "Bash(curl *|bash)",
    "Bash(curl *| bash)",
    "Bash(wget *|sh)",
    "Bash(wget *| sh)",
    "Bash(wget *|bash)",
    "Bash(wget *| bash)",
  ];
  if (database) {
    deny.push(
      "Bash(psql *-c *DROP TABLE*)", "Bash(psql *-c *drop table*)",
      "Bash(psql *-c *DROP DATABASE*)", "Bash(psql *-c *drop database*)",
      "Bash(psql *-c *TRUNCATE*)", "Bash(psql *-c *truncate*)",
      "Bash(mysql *-e *DROP TABLE*)", "Bash(mysql *-e *drop table*)",
      "Bash(mysql *-e *DROP DATABASE*)", "Bash(mysql *-e *drop database*)",
      "Bash(mysql *-e *TRUNCATE*)", "Bash(mysql *-e *truncate*)",
      "Bash(prisma migrate reset:*)",
      "Bash(npx prisma migrate reset:*)",
      "Bash(pnpm *prisma migrate reset:*)",
      "Bash(yarn *prisma migrate reset:*)",
      "Bash(bunx *prisma migrate reset:*)",
      "Bash(bun *prisma migrate reset:*)",
    );
  }
  return deny;
}

/** The dangerous-command guard is COMPLETE only when EVERY entry the scaffolder
 *  emits (defaultDenyList) is already present in settings.json ∪
 *  settings.local.json. */
export function denyGuardIsComplete(report) {
  const root = report.roots?.[0];
  const existing = denyEntries(root ? ["settings.json", "settings.local.json"]
    .map(name => readJson(path.join(root, ".claude", name))) : []);
  return coversDefaults(existing, isDbProject(report));
}

export function coversDefaults(existing, database) {
  return existing.size > 0 && denyListFor(database).every(entry => existing.has(entry));
}

function defaultAskList(database) {
  if (!database) return [];
  return [
    "Bash(psql -c:*)",
    "Bash(psql -f:*)",
    "Bash(mysql -e:*)",
    "Bash(psql * -c:*)",
    "Bash(psql * -f:*)",
    "Bash(mysql * -e:*)",
  ];
}

const HOOK_READ_PATH = `node -e "const f=JSON.parse(require('fs').readFileSync(0,'utf8')).tool_input?.file_path;if(f)process.stdout.write(f+String.fromCharCode(0))"`;

/** Map the detected package manager to the executor that runs a LOCAL binary
 *  declared in dependencies. Yarn Plug'n'Play exposes prettier/eslint through
 *  Yarn (no node_modules/.bin), pnpm via `pnpm exec`, bun via `bunx`; only npm
 *  uses `npx`. Hard-coding `npx` would fail (or fetch an unpinned remote copy)
 *  on every edit in non-npm projects. */
function packageManagerExecutor(pm) {
  switch (pm) {
    case "pnpm": return "pnpm exec";
    case "yarn": return "yarn exec";
    case "bun": return "bunx";
    default: return "npx";
  }
}

/** Whether ESLint has a ROOT-APPLICABLE runnable config in this project. */
function hasEslintConfig(report) {
  const ESLINT_CONFIG_RE = /(?:^|\/)(?:eslint\.config\.(?:js|mjs|cjs|ts|mts|cts)|\.eslintrc(?:\.js|\.cjs|\.mjs|\.json|\.ya?ml)?)$/i;
  const ESLINT_TS_CONFIG_RE = /(?:^|\/)eslint\.config\.(?:ts|mts|cts)$/i;
  const jitiResolvable = canResolveJiti(report);
  if (report.files) {
    for (const f of report.files) {
      // Root-level only: a config under a workspace member does NOT apply to root
      // or sibling-package files, so a root-level scaffolded eslint hook would error
      // (exit 2 -> blocking) on every non-member edit. File paths are relative with
      // `/` separators, so a root-level file has no separator. (Codex P1 #3660108918)
      if (f.includes("/") || !ESLINT_CONFIG_RE.test(f)) continue;
      // TS flat config without jiti would error at runtime — skip it and keep
      // scanning for a JS/legacy config that actually runs. (Codex P1 #3663668184)
      if (ESLINT_TS_CONFIG_RE.test(f) && !jitiResolvable) continue;
      return true;
    }
  }
  // Root inline `eslintConfig` only — member inline configs are out of scope for the
  // same reason (a root hook cannot use them). (Codex P1 #3660108918)
  if (Boolean(report.packageJson?.eslintConfig)) return true;
  return false;
}

/** Whether ESLint can resolve jiti at runtime, which is required to load a TS flat
 *  config (eslint.config.ts/.mts/.cts). */
function canResolveJiti(report) {
  const deps = report.packageJson?.dependencies || {};
  const devDeps = report.packageJson?.devDependencies || {};
  if (deps.jiti || devDeps.jiti) return true;
  if (report.cwd) {
    try {
      if (fs.existsSync(path.join(report.cwd, "node_modules", "jiti", "package.json"))) return true;
    } catch {
      // fs access errors are conservative: treat jiti as unresolvable.
    }
  }
  return false;
}

/** Claude Code settings.json with PostToolUse(Edit|Write) -> prettier + eslint. */
export function claudeHooksSettings(report, { hasFormatters, hooks }) {
  if (!hasFormatters) return null;
  const { postToolUseLint, postToolUseFormat, editLint, writeLint, editFormat, writeFormat } = hooks;
  if (postToolUseLint && postToolUseFormat) return null;
  const exec = packageManagerExecutor(detectPackageManager(report.cwd, report.packageJson));
  const commandForGap = (needFormat, needLint) => {
    if (needFormat && needLint) {
      return `${HOOK_READ_PATH} | xargs -0 -I{} sh -c '${exec} prettier --write --ignore-unknown "$1" && ${exec} eslint --no-warn-ignored "$1" 1>&2' _ {} || exit 2`;
    }
    if (needFormat) {
      return `${HOOK_READ_PATH} | xargs -0 -I{} ${exec} prettier --write --ignore-unknown {}`;
    }
    if (needLint) {
      return `${HOOK_READ_PATH} | xargs -0 -I{} ${exec} eslint --no-warn-ignored {} 1>&2 || exit 2`;
    }
    return null;
  };
  // ESLint with no config errors (exit 2) and would block every edit, so the lint
  // half is gated on a runnable config — `eslintReady`. Prettier is ungated (it
  // runs on built-in defaults). When eslint is not ready, a combined gap degrades
  // to prettier-only and a lint-only gap emits nothing. (Codex P1 #3659665368)
  const eslintReady = hasEslintConfig(report);
  const editCmd = commandForGap(!editFormat, !editLint && eslintReady);
  const writeCmd = commandForGap(!writeFormat, !writeLint && eslintReady);
  const entries = [];
  if (editCmd && writeCmd && editCmd === writeCmd) {
    // Both tools share the IDENTICAL gap (common fresh setup, both missing both):
    // one Edit|Write entry avoids duplicating the same command in two entries.
    entries.push({ matcher: "Edit|Write", hooks: [{ type: "command", command: editCmd }] });
  } else {
    if (editCmd) entries.push({ matcher: "Edit", hooks: [{ type: "command", command: editCmd }] });
    if (writeCmd) entries.push({ matcher: "Write", hooks: [{ type: "command", command: writeCmd }] });
  }
  // At least one tool must have a gap (the early return above guarantees at least
  // one postToolUse flag is false), so entries is non-empty. Guard regardless: an
  // empty matcher is a CATCH-ALL in Claude Code (fires after Read/Bash/etc., whose
  // payload carries no file_path).
  if (!entries.length) return null;
  const config = { hooks: { PostToolUse: entries } };
  return `${JSON.stringify(config, null, 2)}\n`;
}

/** Claude Code settings.local.json with a deny list of irreversible commands and
 *  an `ask` list of broad invocations that MIGHT be destructive (prompt rather
 *  than hard-block). */
export function claudePermissionsLocal(database) {
  const config = { permissions: { allow: [], ask: defaultAskList(database), deny: denyListFor(database) } };
  return `${JSON.stringify(config, null, 2)}\n`;
}

/** Merge PostToolUse hooks into an existing settings.json without clobbering
 *  unrelated user settings. Dedupes commands within the Edit|Write matcher.
 *  Used as the `merge` strategy so `evolve --write` backfills hooks even when
 *  settings.json already exists with user content. */
export function mergeHooksSettings(existingContent, incomingContent, scripts, workspaceScripts, dirScripts) {
  const existing = JSON.parse(existingContent);
  const incoming = JSON.parse(incomingContent);
  existing.hooks ??= {};
  existing.hooks.PostToolUse ??= [];
  for (const entry of incoming.hooks?.PostToolUse || []) {
    const incomingEditWrite = matcherIsEditWriteEntry(entry.matcher);
    const idx = existing.hooks.PostToolUse.findIndex((e) =>
      incomingEditWrite ? matcherIsEditWriteEntry(e.matcher) : (e.matcher || "") === (entry.matcher || ""),
    );
    if (idx === -1) {
      existing.hooks.PostToolUse.push(entry);
    } else {
      const existingEntry = existing.hooks.PostToolUse[idx];
      existingEntry.hooks ??= [];
      const knownCmds = new Set(existingEntry.hooks.map((h) => h?.command));
      const coveredPurposes = new Set();
      for (const h of existingEntry.hooks) {
        for (const purpose of commandPurposes(h?.command, scripts, workspaceScripts, dirScripts)) coveredPurposes.add(purpose);
      }
      for (const h of entry.hooks || []) {
        if (!h?.command || knownCmds.has(h.command)) continue;
        // A combined command (e.g. `npm run lint && npm run format`) carries
        // multiple purposes; only skip it when EVERY purpose it serves is
        // already covered, otherwise an uncovered purpose would go unscaffolded.
        const purposes = commandPurposes(h.command, scripts, workspaceScripts, dirScripts);
        if (purposes.length && purposes.every((p) => coveredPurposes.has(p))) continue;
        existingEntry.hooks.push(h);
        knownCmds.add(h.command);
        for (const p of purposes) coveredPurposes.add(p);
      }
    }
  }
  return `${JSON.stringify(existing, null, 2)}\n`;
}

/** Merge the deny/ask lists into an existing settings.local.json without
 *  clobbering existing allow entries. Unions the deny AND ask arrays (preserving
 *  any user-authored rules in both), dedupes entries. */
export function mergePermissionsLocal(existingContent, incomingContent) {
  const existing = JSON.parse(existingContent);
  const incoming = JSON.parse(incomingContent);
  existing.permissions ??= {};
  for (const key of ["deny", "ask"]) {
    const rules = existing.permissions[key] ?? [];
    if (!Array.isArray(rules)) throw new Error(`Expected permissions.${key} to be an array`);
    existing.permissions[key] = [...new Set([...rules, ...incoming.permissions[key]])];
  }
  return `${JSON.stringify(existing, null, 2)}\n`;
}

function isUserAuthoredRulesPath(f) {
  return /(?:^|\/)\.claude\/rules\/(?:[^/]+\/)*[^/]+\.md$/.test(f);
}

/** Wildcard allow prefixes that SPAN a dangerous family even though the entry
 *  text names no dangerous command: `Bash(git push *)` permits `git push
 *  --force`, `Bash(rm *)` permits `rm -rf`. Mirrors the DANGEROUS_CMD_FAMILIES
 *  verbs. (Issue #31) */
const DANGEROUS_CMD_PREFIXES = [
  ["rm", "rm-recursive"],
  ["git push", "git-force-push"],
  ["git reset", "git-hard-reset"],
  ["git clean", "git-clean-force"],
  ["mkfs", "device-write"],
  ["dd", "device-write"],
  ["psql", "sql-destructive"],
  ["mysql", "sql-destructive"],
  ["prisma", "sql-destructive"],
  ["curl", "pipe-to-shell"],
  ["wget", "pipe-to-shell"],
];

/** The dangerous-command family an ALLOW entry spans, or null. Two paths:
 *  denyEntryFamily catches entries that literally name a dangerous command
 *  (`Bash(rm -rf:*)`); the wildcard path catches broad prefixes (`Bash(rm *)`)
 *  whose `*` can expand into a family member. A wildcard-free entry allows
 *  exactly its own (safe) command, so it never flags. Prefix matching is
 *  word-bounded, so `Bash(git pushx *)` does not flag. */
export function allowEntryDangerFamily(entry) {
  const direct = denyEntryFamily(entry);
  if (direct) return direct;
  const m = String(entry).trim().match(/^Bash\(([^)]*)\)$/);
  if (!m) return null;
  if (!m[1].endsWith("*")) return null;
  let cmd = m[1].replace(/:?\*$/, "").trimEnd();
  cmd = cmd.replace(/^sudo\b\s*/, ""); // sudo is a runner, not the command
  for (const [prefix, fam] of DANGEROUS_CMD_PREFIXES) {
    if (cmd === prefix || cmd.startsWith(prefix + " ")) return fam;
  }
  return null;
}

/** permissions.allow / permissions.deny entries from .claude/settings.json ∪
 *  settings.local.json of the primary root. Shared by the guard completeness
 *  check and the allow-span warning so both read the same sources. */
function readPermissionEntries(report) {
  const primary = report.roots?.[0];
  const out = { allow: [], deny: [] };
  for (const f of ["settings.json", "settings.local.json"]) {
    const s = primary ? readJson(path.join(primary, ".claude", f)) : null;
    const p = s?.permissions || {};
    for (const k of ["allow", "deny"]) {
      if (Array.isArray(p[k])) out[k].push(...p[k].map(String));
    }
  }
  return out;
}
/** Allow entries that span an irreversible-command family while NO deny entry
 *  covers that family. Claude Code deny overrides allow, so a denied family is
 *  safe; without one, accumulated broad allows (`Bash(git push *)` from an
 *  approval) quietly re-open the commands the scaffolded guard exists to block.
 *  Warning only — never affects the score. (Issue #31) */
export function allowedDangerousWithoutDeny(report, { allow, deny } = readPermissionEntries(report)) {
  const deniedFamilies = new Set(Array.from(deny, denyEntryFamily));
  const hits = [];
  for (const entry of allow) {
    const fam = allowEntryDangerFamily(entry);
    if (fam && !deniedFamilies.has(fam)) hits.push({ entry, family: fam });
  }
  return hits;
}
