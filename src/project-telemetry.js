import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { analyzeClaudeSession, analyzeCodexRollout, readCodexThreads } from "./telemetry.js";

// Keep the trailing separator so /app never owns /app-copy. Windows paths
// also occur in fixtures and imported databases on non-Windows machines.
function directory(value) {
  if (typeof value !== "string" || !value) return null;
  const raw = value.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
  if (/^(?:[a-z]:[\\/]|\\\\)/i.test(raw)) {
    return path.win32.normalize(raw).replaceAll("\\", "/").toLowerCase().replace(/\/?$/, "/");
  }
  return path.posix.isAbsolute(raw) ? path.posix.normalize(raw).replace(/\/?$/, "/") : null;
}

// Encoded Claude directory names are lossy (a-b and a/b can collide).
// Use them only to prefilter candidates. Confirm ownership from the log.
function candidateDirectory(root, name) {
  const windows = /^(?:[a-z]:|\/\/)/.test(root);
  const candidate = windows ? name.toLowerCase() : name;
  const prefix = root.slice(0, -1);
  return [prefix.replace(/[:/]/g, "-"), prefix.replace(/[^a-z0-9]/gi, "-")]
    .some((encoded) => candidate === encoded || candidate.startsWith(encoded + "-"));
}

function claudeWorkingDirectory(file) {
  const fd = fs.openSync(file, "r");
  try {
    const head = Buffer.alloc(64 * 1024);
    const bytes = fs.readSync(fd, head, 0, head.length, 0);
    for (const line of head.toString("utf8", 0, bytes).split("\n")) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry?.isSidechain) return null;
      if (entry?.cwd) return entry.cwd;
    }
  } finally {
    fs.closeSync(fd);
  }
  return null;
}

function addSession(project, tokens, stats) {
  project.sessions++;
  if (Number.isSafeInteger(tokens) && tokens >= 0) project.totalTokens += tokens;
  if (!stats) return;
  const b = stats.breakdown;
  if (b && tokens > 0 && b.uncachedInput + b.cacheReads + b.outputTokens === tokens) {
    project.breakdownSessions++;
    project.uncachedInput += b.uncachedInput;
    project.cacheReads += b.cacheReads;
    project.outputTokens += b.outputTokens;
  }
  project.toolCalls += stats.toolCalls;
  project.pollingCalls += stats.pollingCalls;
  project.oversizedCalls += stats.oversizedCalls;
  project.oversizedKB += stats.oversizedBytes / 1024;
}

/** Aggregate once, in the caller's root order. No IDs, titles, paths or tool names in the result. */
export async function collectProjectTelemetry({
  roots, excludedRoots = [], days = 7, source = "auto", nowMs = Date.now(),
  dbPath = path.join(os.homedir(), ".codex", "state_5.sqlite"),
  claudeDir = path.join(os.homedir(), ".claude", "projects"),
}) {
  if (!["auto", "codex", "claude"].includes(source)) throw new Error("Invalid --source. Expected auto, codex or claude.");
  if (!Number.isFinite(days) || days <= 0) throw new Error("Expected positive --days.");
  const cutoffMs = nowMs - days * 86400000;
  const projects = roots.map(() => ({
    breakdownSessions: 0, uncachedInput: 0, cacheReads: 0, outputTokens: 0,
    sessions: 0, totalTokens: 0, toolCalls: 0, pollingCalls: 0, oversizedCalls: 0, oversizedKB: 0, skippedRollouts: 0,
  }));
  const report = { projects, sources: [], notes: [] };
  if (!roots.length) return report;
  if (!Array.isArray(excludedRoots)) throw new Error("Expected an array of excluded roots.");
  // A blocked prefix has no owner. It wins exact ties but a deeper active
  // workspace can still match. Only active roots may expand the log search.
  const blocked = new Set(excludedRoots.map(directory));
  const active = roots.map((root, i) => ({ root: directory(root), project: projects[i] }))
    .filter(({ root }) => !blocked.has(root));
  const owners = [...active, ...Array.from(blocked, (root) => ({ root }))];
  if (owners.some(({ root }) => !root)) throw new Error("Project roots must be absolute.");
  owners.sort((a, b) => b.root.length - a.root.length);
  const owner = (cwd) => {
    const dir = directory(cwd);
    return dir && owners.find(({ root }) => dir.startsWith(root))?.project;
  };

  // Bound the synchronous parsers. Keep Codex database totals when a rollout
  // is unavailable, but signal incomplete tool counts to the caller.
  const maxBytes = 128 * 1024 * 1024;
  const budget = { codex: 2 ** 31, claude: 2 ** 31 };
  const readLog = (file, stat, kind) => {
    if (!stat.isFile() || stat.size > maxBytes || stat.size > budget[kind]) throw new Error("Log skipped");
    budget[kind] -= stat.size;
    return fs.readFileSync(file, "utf8");
  };

  if (source !== "claude") {
    try {
      const { rows, reason } = await readCodexThreads({
        dbPath, cutoffSec: Math.floor(cutoffMs / 1000), nowSec: Math.floor(nowMs / 1000),
      });
      if (reason) report.notes.push(reason);
      else {
        report.sources.push("codex");
        let skipped = 0;
        for (const row of rows) {
          const project = owner(row.cwd);
          if (!project) continue;
          let stats;
          try {
            const file = row.rollout_path;
            if (!file || !path.isAbsolute(file) || !file.endsWith(".jsonl")) throw new Error("No rollout");
            stats = analyzeCodexRollout(readLog(file, fs.lstatSync(file), "codex"));
          } catch {
            skipped++;
            project.skippedRollouts++;
          }
          addSession(project, Number(row.tokens_used), stats);
        }
        if (skipped) report.notes.push("Codex tool counts incomplete. Missing, oversized or unreadable rollouts: " + skipped);
      }
    } catch {
      report.notes.push("Codex database unavailable or incompatible.");
    }
  }

  if (source !== "codex") {
    let skipped = 0;
    try {
      const dirs = fs.readdirSync(claudeDir, { withFileTypes: true });
      report.sources.push("claude");
      for (const dir of dirs) {
        if (!dir.isDirectory() || !active.some(({ root }) => candidateDirectory(root, dir.name))) continue;
        const base = path.join(claudeDir, dir.name);
        // Only top-level session files. Nested subagents are out of scope.
        let files;
        try { files = fs.readdirSync(base, { withFileTypes: true }); } catch { skipped++; continue; }
        for (const entry of files) {
          if (!entry.isFile() || !entry.name.endsWith(".jsonl") || entry.name.startsWith("agent-")) continue;
          const file = path.join(base, entry.name);
          let project;
          try {
            const stat = fs.lstatSync(file);
            if (stat.mtimeMs < cutoffMs || stat.mtimeMs > nowMs + 1000 || !stat.isFile()) continue;
            const cwd = claudeWorkingDirectory(file);
            if (!cwd) { skipped++; continue; }
            project = owner(cwd);
            if (!project) continue;
            const stats = analyzeClaudeSession(readLog(file, stat, "claude"));
            addSession(project, stats.tokens, stats);
          } catch {
            skipped++;
            if (project) project.skippedRollouts++;
          }
        }
      }
    } catch {
      report.notes.push("Claude projects directory unavailable.");
    }
    if (skipped) report.notes.push("Claude candidates skipped (no primary cwd, unreadable or oversized): " + skipped);
  }
  for (const p of projects) p.oversizedKB = Math.round(p.oversizedKB);
  return report;
}
