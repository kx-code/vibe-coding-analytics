import { normalizeWorkspaceKey } from "./workspace.js";

/** Compile a Claude Code PostToolUse matcher into { catchAll, re }. */
function compileMatcher(matcher) {
  let m = String(matcher ?? "").trim();
  if (m === "") return { catchAll: true, re: null };
  let flags = "";
  const delimited = m.match(/^\/(.+)\/([a-z]*)$/);
  if (delimited) {
    m = delimited[1];
    flags = delimited[2];
  }
  try {
    return { catchAll: false, re: new RegExp(m, flags) };
  } catch {
    return null;
  }
}

/** True when a matcher fires on a given tool name. */
export function matcherFiresOn(matcher, toolName) {
  const compiled = compileMatcher(matcher);
  if (!compiled) return false;
  if (compiled.catchAll) return true;
  const src = compiled.re.source;
  // Exact-alternation charset per the Claude Code docs. Inside a character class
  // `-` is literal at the tail and `|`/`,`/space are literal (not operators).
  const isExactAlternation = /^[A-Za-z0-9_ ,|-]+$/.test(src) && src.trim() !== "";
  if (isExactAlternation) {
    // Preserve the compiled flags (e.g. the `i` in `/edit|write/i`): rebuilding
    // without them dropped case-insensitivity, so a delimited matcher like
    // `/edit|write/i` matched neither `Edit` nor `Write`, scan reported the hooks
    // missing, and init/evolve appended duplicates. (Codex P2 #3664125019)
    return new RegExp("^(?:" + src + ")$", compiled.re.flags).test(toolName);
  }
  return compiled.re.test(toolName);
}

/** Classify a matcher by whether it fires on the Edit and Write tools, via the
 *  shared matcherFiresOn primitive so exact-alternation and regex forms agree. */
function matcherCoverage(matcher) {
  const compiled = compileMatcher(matcher);
  if (!compiled) return "no";
  if (compiled.catchAll) return "catch-all";
  return matcherFiresOn(matcher, "Edit") && matcherFiresOn(matcher, "Write") ? "both" : "no";
}

/** PostToolUse tools whose payload carries `tool_input.file_path` and that we
 *  want a formatter/linter to run after. */
const FILE_EDIT_TOOLS = ["Edit", "Write", "MultiEdit"];

/** Every OTHER known Claude Code tool — the complement of FILE_EDIT_TOOLS. */
const NON_FILE_EDIT_TOOLS = [
  "Read", "Bash", "Glob", "Grep", "Task", "LS", "TodoWrite",
  "WebFetch", "WebSearch", "NotebookEdit",
];

/** True only for a NON-catch-all matcher scoped to file edits — fires on both
 *  Edit and Write AND on no tool outside FILE_EDIT_TOOLS. */
export function matcherIsEditWriteEntry(matcher) {
  if (matcherCoverage(matcher) !== "both") return false;
  return !NON_FILE_EDIT_TOOLS.some((tool) => matcherFiresOn(matcher, tool));
}

/** Shared classification of a PostToolUse command's formatter purpose. Detection
 *  (detectHooksConfig) and merging (mergeHooksSettings) MUST agree on what counts
 *  as "lint" / "format": if a command already satisfies detection, the merge must
 *  not append a scaffolded command of the same purpose (or every edit runs the
 *  formatter and linter twice). Defined once here so the two stay in lockstep. */
const LINT_CMD_RE = /\beslint\b|\blint\b/i;
const COMMAND_IS_LINTER_RE = /^(?:.*\/)?(?:lint|eslint)$/i;
// Symmetric to COMMAND_IS_LINTER_RE for the DIRECT-binary format branch: the
// formatter (prettier/format/fmt) must be the executed command, so `cat prettier
// --write` or `node tool.js format --write` does not false-PASS format-on-save.
const COMMAND_IS_FORMATTER_RE = /^(?:.*\/)?(?:prettier|format|fmt)$/i;
const PM_KEYWORD_RE = /^(?:.*\/)?(?:npm|pnpm|yarn|bun)$/i;
const FORMAT_CMD_RE = /\bprettier\b|\bformat\b|\bfmt\b/i;
const FORMATTER_BINARY_NAME_RE = /^(?:.*\/)?prettier$/i;
const FORMAT_CHECK_RE = /(?:--check|--list-different|--no-write|:check)\b/;
const FORMAT_WRITE_RE = /(?:--write|--fix)\b/;
const PM_SCRIPT_RE = /\b(?:npm|pnpm|yarn|bun)\s+(?:(?:--?(?:workspace|w|filter|prefix|C|dir)(?:=\S+|\s+\S+)|--?(?!workspace\b|w\b|filter\b|prefix\b|C\b|dir\b)[^\s-]\S*)\s+)*(?:run\s+)?(?!exec\b|dlx\b)([^\s-]\S*)/;
const PM_SCRIPT_CALL_RE_G = /\b(?:npm|pnpm|yarn|bun)\b[^;&|]*/g;
const NPM_LIFECYCLE_SCRIPTS = new Set(["test", "start", "stop", "restart"]);
// `-w` is prettier's short write flag. Matched as a standalone token (bounded by
// whitespace or string end) so it does NOT fire inside `--no-write`, whose `-w`
// sits mid-token after `o` (no preceding boundary).
const SHORT_WRITE_FLAG_RE = /(?:^|\s)-w(?=\s|$)/;

/** Walk a package-manager invocation's tokens POSITIONALLY to extract both the
 *  script/command NAME and the workspace SELECTOR value. */
function parsePmInvocation(invocation) {
  const s = String(invocation || "");
  const pm = s.match(/\b(?:npm|pnpm|yarn|bun)\b/);
  if (!pm) return { name: null, ws: null, prefix: null, pm: null, hasRun: false };
  const isYarn = pm[0] === "yarn";
  const tokens = s.slice(pm.index + pm[0].length).split(/\s+/).filter(Boolean);
  let ws = null;
  let prefix = null;
  let hasRun = false; // whether an explicit `run` keyword preceded the script name
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t === "run") { hasRun = true; i++; continue; }
    if (t === "--workspace" || t === "-w" || t === "--filter") {
      if (ws === null && tokens[i + 1] !== undefined) ws = tokens[i + 1];
      i += 2; continue;
    }
    if (isYarn && t === "workspace") {
      if (ws === null && tokens[i + 1] !== undefined) ws = tokens[i + 1];
      i += 2; continue;
    }
    if (t === "--prefix" || t === "-C" || t === "--dir") {
      if (prefix === null && tokens[i + 1] !== undefined) prefix = tokens[i + 1];
      i += 2; continue;
    }
    if (/^(?:--workspace|-w|--filter)=/.test(t)) {                                // inline strict selector (--filter=a)
      if (ws === null) ws = t.slice(t.indexOf("=") + 1);
      i++; continue;
    }
    if (/^(?:--prefix|-C|--dir)=/.test(t)) {                                      // inline directory hint (--prefix=a)
      if (prefix === null) prefix = t.slice(t.indexOf("=") + 1);
      i++; continue;
    }
    // `--script-shell <path>` (npm/pnpm) takes a VALUE (the shell binary) but does
    // NOT select a member or change where package.json is read — it only sets the
    // shell used to run the script body. Consume the value so it is NOT misread as
    // the script name (which would skip body resolution). (Codex P2 #3663668188)
    if (t === "--script-shell") { i += 2; continue; }
    if (/^--script-shell=/.test(t)) { i++; continue; }                            // inline (--script-shell=/bin/sh)
    if (t.startsWith("-")) { i++; continue; }                                     // boolean option
    return { name: t, ws, prefix, pm: pm[0], hasRun };                            // first bare token = command
  }
  return { name: null, ws, prefix, pm: pm[0], hasRun };
}

function extractScriptName(invocation) {
  return parsePmInvocation(invocation).name;
}

function resolveScriptBody(invocation, scripts, seen, workspaceScripts, byDir) {
  const s = String(invocation || "");
  if (!PM_SCRIPT_RE.test(s)) return null;
  const forwardedMatch = s.match(/(?:^|\s)--\s+(.+)$/);
  const forwarded = forwardedMatch ? forwardedMatch[1].trim() : "";
  const { name, ws: wsRaw, prefix: prefixRaw, pm, hasRun } = parsePmInvocation(s);
  if (!name) return null;
  if (pm === "npm" && !hasRun && !NPM_LIFECYCLE_SCRIPTS.has(name)) return "";
  const selectorDelim = s.search(/(?:^|\s)--(?:\s|$)/);
  const selectorScope = selectorDelim === -1 ? s : s.slice(0, selectorDelim);
  const wsLong = wsRaw ? null : selectorScope.match(/(?:^|\s)(?:--workspace|--filter)[ =](\S+)/);
  const prefixLong = prefixRaw ? null : selectorScope.match(/(?:^|\s)(?:--prefix|-C|--dir)[ =](\S+)/);
  const wsName = wsRaw ? normalizeWorkspaceKey(wsRaw)
    : wsLong ? normalizeWorkspaceKey(wsLong[1]) : null;
  const prefixName = prefixRaw ? normalizeWorkspaceKey(prefixRaw)
    : prefixLong ? normalizeWorkspaceKey(prefixLong[1]) : null;
  if (wsName && !(workspaceScripts && workspaceScripts[wsName])) return "";
  const prefixScope = prefixName
    ? (workspaceScripts && workspaceScripts[prefixName]) || (byDir && byDir[prefixName]) || null
    : null;
  if (!wsName && prefixName && !prefixScope) return null;
  const scope = wsName ? workspaceScripts[wsName] : (prefixScope || scripts);
  const scopeKey = wsName || prefixName || "__flat__";
  if (seen.has(`${scopeKey}:${name}`)) return null;
  const body = scope ? scope[name] : undefined;
  if (typeof body !== "string" || body.trim() === "") return null;
  seen.add(`${scopeKey}:${name}`);
  if (!PM_SCRIPT_RE.test(body)) return forwarded ? `${body} ${forwarded}` : body;
  const resolved = body.replace(PM_SCRIPT_CALL_RE_G, (match) => {
    const sub = resolveScriptBody(match.trim(), scope, new Set(seen), workspaceScripts, byDir);
    return sub != null ? sub : match;
  });
  if (PM_SCRIPT_RE.test(resolved)) return null;
  // Append forwarded `--` args to the resolved body so they participate in
  // classification (e.g. `npm run format -- --write` -> `prettier . --write`).
  // Only when the body resolved to a concrete command; an opaque body returns
  // above and the caller's name heuristic does not consult forwarded args.
  return forwarded ? `${resolved} ${forwarded}` : resolved;
}

/** True when a NON-package-manager command segment EXECUTES a tool whose name
 *  matches `cmdRe` (a lint or format binary). */
function segmentExecutes(seg, cmdRe) {
  const tokens = String(seg || "").split(/\s+/).filter(Boolean);
  // env (POSIX) / cross-env (npm) set env vars, then run the following command.
  const PASS_THROUGH = /^(?:npx|bunx|xargs|exec|dlx|npm|pnpm|yarn|bun|env|cross-env)$/;
  // Shells are pass-through ONLY with -c (checked via shellHasC); without -c a
  // shell is TERMINAL (its first non-option token is a script FILE).
  const SHELL_RE = /^(?:sh|bash|dash|zsh|ksh|ash)$/;
  // A leading `VAR=value` assignment (NODE_ENV=test, FOO=1) prefixes the real
  // command; skip it so the formatter/linter behind it is reached. Bounded: the
  // name starts with a letter/underscore, so a `-` option flag (handled above)
  // never matches.
  const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (cmdRe.test(t)) return true;        // reached as the executed command
    if (/^(?:--workspace|-w|--filter|--prefix|-C|--dir)$/.test(t)) { i++; continue; }
    if (t.startsWith("-")) continue;        // option flag consumed by a runner
    if (PASS_THROUGH.test(t)) continue;     // pass-through runner / PM exec / env setter
    if (SHELL_RE.test(t)) {
      if (shellHasC(tokens, i)) continue;   // `sh -c '<script>'` executes the script
      return false;                          // `bash eslint` (no -c): eslint is a script FILE
    }
    if (ENV_ASSIGN.test(t)) continue;       // VAR=value environment-prefix assignment
    return false;                           // terminal command: tool not executed
  }
  return false;
}

/** True when the shell at tokens[shellIdx] was invoked with -c, scanned across
 *  its OPTION cluster only (the flags immediately preceding the command string
 *  or script file). */
function shellHasC(tokens, shellIdx) {
  for (let j = shellIdx + 1; j < tokens.length; j++) {
    if (/^-[^-]*c/.test(tokens[j])) return true;
    if (!tokens[j].startsWith("-")) break;
  }
  return false;
}

/** Replace the CONTENT of quoted strings that are DATA (not commands) with a
 *  placeholder token, so an operator (`&&`, `||`, `;`, `|`) that appears INSIDE
 *  quoted data cannot be exposed by the subsequent quote-strip and split into a
 *  phantom executable segment. */
function maskDataQuotes(cmd) {
  let out = "";
  let i = 0;
  const n = cmd.length;
  const isShortCFlag = (s) => /^-[^-\s]*c/.test(s);
  const isSelectorFlag = (s) => /^(?:--workspace|--filter|--prefix|--dir|-w|-C|workspace)$/.test(s);
  const lastToken = (s) => {
    const t = String(s).trim().split(/\s+/);
    return t[t.length - 1] || "";
  };
  while (i < n) {
    const ch = cmd[i];
    if (ch === "'" || ch === '"') {
      let j = i + 1;
      while (j < n) {
        if (ch === '"' && cmd[j] === "\\") { j += 2; continue; }
        if (cmd[j] === ch) break;
        j += 1;
      }
      if (isShortCFlag(lastToken(out))) out += cmd.slice(i, j + 1);
      else if (isSelectorFlag(lastToken(out))) out += " " + cmd.slice(i + 1, j) + " ";
      else out += " quoteddata ";
      i = j + 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

export function commandPurposes(cmd, scripts, workspaceScripts, byDir) {
  let c = String(cmd || "");
  c = c.replace(
    /\b(?:echo|printf)\b(?:(?:\s+(?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|[^;&|>\s]+))*)/g,
    " "
  );
  c = maskDataQuotes(c);
  // For OTHER quoted strings — typically a script passed to a shell wrapper like
  // `bash -lc "npm run lint && npm run format"` — the quoted CONTENT is real
  // commands, so strip only the quote characters (keep the content) for scanning
  // rather than discarding it.
  c = c.replace(/['"]/g, " ");
  // Return ALL matched purposes, not just the first: a combined command such as
  // `npm run lint && npm run format` performs both jobs, so both flags must be
  // set. Returning a single value left format undetected, and init/evolve then
  // appended a redundant prettier hook that ran the formatter twice per edit.
  const purposes = [];
  // Split on shell conjunctions ONCE; lint and format are both classified per
  // segment (and, for package-manager scripts, against the resolved body) rather
  // than against the joined blob.
  const segments = c.split(/\s*(?:&&|\|\||\||;)\s*/);
  const lintSatisfied = segments.some((seg) => {
    if (PM_SCRIPT_RE.test(seg) && segmentExecutes(seg, PM_KEYWORD_RE)) {
      const body = resolveScriptBody(seg, scripts || {}, new Set(), workspaceScripts, byDir);
      if (body != null) return commandPurposes(body, scripts, workspaceScripts, byDir).includes("lint");
      return LINT_CMD_RE.test(seg);
    }
    // Direct binary call: lint/eslint must be the EXECUTED command, not a
    // filename/argument that merely contains the word (`cat lint.log`,
    // `cat lint`, `node tool.js eslint`), and a PM invocation must actually be
    // executed (not data after another command like `node -e "...'npm run lint'"`).
    return segmentExecutes(seg, COMMAND_IS_LINTER_RE);
  });
  if (lintSatisfied) purposes.push("lint");
  const formatSatisfied = segments.some((seg) => {
    if (PM_SCRIPT_RE.test(seg) && segmentExecutes(seg, PM_KEYWORD_RE)) {
      const body = resolveScriptBody(seg, scripts || {}, new Set(), workspaceScripts, byDir);
      if (body != null) return commandPurposes(body, scripts, workspaceScripts, byDir).includes("format");
      const opName = extractScriptName(seg);
      if (
        opName && FORMATTER_BINARY_NAME_RE.test(opName)
        && /\b(?:yarn|bun)\b/.test(seg) && !/\brun\b/.test(seg)
      ) {
        return FORMAT_WRITE_RE.test(seg) || SHORT_WRITE_FLAG_RE.test(seg);
      }
      // Generic script name (format/fmt/style): trust only when the invocation
      // name itself looks like a formatter, and then credit write unless it
      // signals check-only by name (`format:check`) or flag.
      return FORMAT_CMD_RE.test(seg) && !(FORMAT_CHECK_RE.test(seg) && !FORMAT_WRITE_RE.test(seg));
    }
    if (!segmentExecutes(seg, COMMAND_IS_FORMATTER_RE)) return false;
    return FORMAT_WRITE_RE.test(seg) || SHORT_WRITE_FLAG_RE.test(seg);
  });
  if (formatSatisfied) purposes.push("format");
  return purposes;
}
