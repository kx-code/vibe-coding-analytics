import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const POLLING_TOOLS = new Set(["write_stdin", "wait_agent", "wait", "t3_thread_wait"]);
const SLEEP_RE = /\b(?:sleep|Start-Sleep|timeout\s+\/t)\b/i;
const OVERSIZED_BYTES = 4096;
const VALID_SOURCES = new Set(["auto", "codex", "claude"]);
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

function stripWinPrefix(p) {
  return typeof p === "string" ? p.replace(/^\\\\\?\\/, "") : "";
}

export function sanitizeTitle(raw) {
  return String(raw ?? "")
    .split(/\r?\n/)[0]
    .replace(EMAIL_RE, "[email]")
    .replace(/[\x00-\x1f\x7f\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
}

/** Parse a Codex rollout JSONL string for tool calls, polling loops, and >4KB outputs. */
export function analyzeCodexRollout(text) {
  let breakdown;
  const callNames = new Map();
  let toolCalls = 0;
  let pollingCalls = 0;
  let oversizedCalls = 0;
  let oversizedBytes = 0;
  const oversizedByTool = {};

  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (obj?.type === "event_msg" && obj.payload?.type === "token_count") {
      // The snapshot is cumulative, and input already includes cache reads.
      const u = obj.payload.info?.total_token_usage;
      if (u && [u.input_tokens, u.cached_input_tokens, u.output_tokens].every(validCount)
        && u.cached_input_tokens <= u.input_tokens) {
        breakdown = { uncachedInput: u.input_tokens - u.cached_input_tokens,
          cacheReads: u.cached_input_tokens, outputTokens: u.output_tokens };
      }
    }
    if (obj?.type !== "response_item" || !obj.payload) continue;
    const { type, name, call_id: callId, arguments: args, input, output } = obj.payload;
    if (type === "function_call" || type === "custom_tool_call") {
      toolCalls += 1;
      const toolName = String(name || "unknown");
      if (callId) callNames.set(callId, toolName);
      const rawArgs = typeof args === "string" ? args : typeof input === "string" ? input : "";
      if (POLLING_TOOLS.has(toolName) || ((toolName === "exec_command" || toolName === "shell" || toolName === "Bash") && SLEEP_RE.test(rawArgs))) {
        pollingCalls += 1;
      }
    } else if (type === "function_call_output" || type === "custom_tool_call_output") {
      const outStr = typeof output === "string" ? output : JSON.stringify(output ?? "");
      const bytes = Buffer.byteLength(outStr, "utf8");
      if (bytes > OVERSIZED_BYTES) {
        oversizedCalls += 1;
        oversizedBytes += bytes;
        const toolName = (callId && callNames.get(callId)) || "unknown";
        oversizedByTool[toolName] = (oversizedByTool[toolName] ?? 0) + 1;
      }
    }
  }
  return { toolCalls, pollingCalls, oversizedCalls, oversizedBytes, oversizedByTool, breakdown };
}

function validCount(n) {
  return Number.isSafeInteger(n) && n >= 0;
}

/** Parse a Claude Code session JSONL string for tokens, tool calls, polling, and >4KB outputs. */
export function analyzeClaudeSession(text, { includeSubagents = false } = {}) {
  const callNames = new Map();
  const usageByMessage = new Map();
  let toolCalls = 0;
  let pollingCalls = 0;
  let oversizedCalls = 0;
  let oversizedBytes = 0;
  const oversizedByTool = {};
  let firstUserText = "";

  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (!obj || (!includeSubagents && obj.isSidechain)) continue;
    const usage = obj.message?.usage || obj.usage;
    if (usage && typeof usage === "object") {
      const total = (Number(usage.input_tokens) || 0)
        + (Number(usage.output_tokens) || 0)
        + (Number(usage.cache_read_input_tokens) || 0)
        + (Number(usage.cache_creation_input_tokens) || 0);
      // Claude can emit one record per content block with repeated usage.
      const id = obj.message?.id;
      if (Number.isSafeInteger(total) && total >= 0) {
        const key = id || Symbol();
        if (total >= (usageByMessage.get(key)?.total ?? 0)) {
          // Claude reports cache reads and writes separately from input_tokens.
          const writes = usage.cache_creation_input_tokens ?? 0;
          const known = [usage.input_tokens, writes, usage.cache_read_input_tokens, usage.output_tokens].every(validCount);
          usageByMessage.set(key, { total, known, uncachedInput: usage.input_tokens + writes,
            cacheReads: usage.cache_read_input_tokens, outputTokens: usage.output_tokens });
        }
      }
    }
    const content = obj.message?.content;
    if (!firstUserText && obj.type === "user" && typeof content === "string") {
      firstUserText = sanitizeTitle(content);
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      if (!firstUserText && obj.type === "user" && block.type === "text" && typeof block.text === "string") {
        firstUserText = sanitizeTitle(block.text);
      }
      if (block.type === "tool_use") {
        toolCalls += 1;
        const toolName = String(block.name || "unknown");
        if (block.id) callNames.set(block.id, toolName);
        const rawInput = JSON.stringify(block.input ?? "");
        if (POLLING_TOOLS.has(toolName) || (toolName === "Bash" && SLEEP_RE.test(rawInput))) {
          pollingCalls += 1;
        }
      } else if (block.type === "tool_result") {
        const outStr = typeof block.content === "string" ? block.content : JSON.stringify(block.content ?? "");
        const bytes = Buffer.byteLength(outStr, "utf8");
        if (bytes > OVERSIZED_BYTES) {
          oversizedCalls += 1;
          oversizedBytes += bytes;
          const toolName = (block.tool_use_id && callNames.get(block.tool_use_id)) || "unknown";
          oversizedByTool[toolName] = (oversizedByTool[toolName] ?? 0) + 1;
        }
      }
    }
  }
  let tokens = 0;
  const breakdown = { uncachedInput: 0, cacheReads: 0, outputTokens: 0 };
  let complete = usageByMessage.size > 0;
  for (const u of usageByMessage.values()) {
    tokens += u.total;
    if (!u.known) { complete = false; continue; }
    for (const key of Object.keys(breakdown)) breakdown[key] += u[key];
  }
  return { tokens, toolCalls, pollingCalls, oversizedCalls, oversizedBytes, oversizedByTool,
    title: firstUserText, breakdown: complete ? breakdown : undefined };
}

function walkJsonlFiles(dir, out = [], maxDepth = 4, depth = 0) {
  if (depth > maxDepth || !fs.existsSync(dir)) return out;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJsonlFiles(full, out, maxDepth, depth + 1);
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(full);
  }
  return out;
}

/** Build actionable Harness Engineering recommendations from aggregated telemetry. */
export function buildTelemetryRecommendations(metrics) {
  const recs = [];
  if (metrics.sessions === 0) return recs;
  if (metrics.pollingCalls >= 10 && metrics.pollingCalls / metrics.sessions >= 2) {
    recs.push({
      signal: "polling-waste",
      message: `High polling/wait overhead (${metrics.pollingCalls} calls across ${metrics.sessions} sessions). Add a no-polling rule to AGENTS.md and use longer yield windows or event-driven completion.`,
    });
  }
  if (metrics.toolCalls > 0 && metrics.oversizedCalls / metrics.toolCalls >= 0.15) {
    const topTools = metrics.topOversizedTools.slice(0, 3).map((t) => `${t.tool}(${t.count})`).join(", ");
    recs.push({
      signal: "oversized-tool-output",
      message: `${Math.round((metrics.oversizedCalls / metrics.toolCalls) * 100)}% of tool outputs exceed 4KB (${metrics.oversizedKB} KB; top: ${topTools || "n/a"}). Enable quiet-on-pass / failure-tail mode in verify scripts and add TOC.md + .rgignore for large docs.`,
    });
  }
  if (metrics.avgTokens >= 5_000_000) {
    recs.push({
      signal: "high-session-tokens",
      message: `High average token usage (${(metrics.avgTokens / 1e6).toFixed(2)}M/session). Archive historical docs, enforce narrow-read skills, and add an --affected fast verification path.`,
    });
  }
  return recs;
}

export async function readCodexThreads({ dbPath, cutoffSec, nowSec, includeSubagents, details = false }) {
  if (!fs.existsSync(dbPath)) return { reason: "Codex database not found." };
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch {
    return { reason: "node:sqlite is unavailable (requires Node >= 22.5) for Codex SQLite telemetry." };
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  let rows;
  try {
    const cols = new Set(db.prepare("PRAGMA table_info(threads)").all().map((c) => c.name));
    // Newer Codex databases leave agent_role NULL on default-role children.
    const filters = [];
    if (!includeSubagents) {
      if (cols.has("agent_role")) filters.push("coalesce(agent_role, '') = ''");
      if (cols.has("agent_path")) filters.push("coalesce(agent_path, '') NOT LIKE '/root/%'");
      if (cols.has("source")) {
        filters.push("coalesce(source, '') NOT LIKE '%\"subagent\"%'",
          "lower(coalesce(source, '')) <> 'subagent'", "lower(coalesce(source, '')) NOT LIKE '%:subagent'");
      }
    }
    rows = db.prepare(`
      SELECT ${details ? "id, title," : ""} rollout_path, tokens_used, cwd
      FROM threads
      WHERE created_at BETWEEN ? AND ? ${filters.map((f) => `AND ${f}`).join(" ")}
      ORDER BY created_at DESC
    `).all(cutoffSec, nowSec);
  } finally {
    db.close();
  }

  return { rows };
}

async function collectCodexTelemetry({ dbPath, cutoffSec, nowSec, cwdFilter, includeSubagents }) {
  const { rows, reason } = await readCodexThreads({ dbPath, cutoffSec, nowSec, includeSubagents, details: true });
  if (!rows) return { available: false, reason, sessions: [] };
  const filterLower = cwdFilter ? cwdFilter.toLowerCase() : "";
  const matched = rows.filter((r) => !filterLower || stripWinPrefix(r.cwd).toLowerCase().includes(filterLower));
  const sessions = [];
  for (const row of matched) {
    const rolloutPath = stripWinPrefix(row.rollout_path);
    const stats = rolloutPath && fs.existsSync(rolloutPath)
      ? analyzeCodexRollout(fs.readFileSync(rolloutPath, "utf8"))
      : { toolCalls: 0, pollingCalls: 0, oversizedCalls: 0, oversizedBytes: 0, oversizedByTool: {} };
    sessions.push({
      source: "codex",
      id: String(row.id || ""),
      tokens: Number(row.tokens_used) || 0,
      title: sanitizeTitle(row.title),
      ...stats,
    });
  }
  return { available: true, sessions };
}

function collectClaudeTelemetry({ claudeDir, cutoffMs, nowMs, cwdFilter, includeSubagents }) {
  if (!fs.existsSync(claudeDir)) return { available: false, reason: `Claude projects dir not found: ${claudeDir}`, sessions: [] };
  const files = walkJsonlFiles(claudeDir);
  const filterLower = cwdFilter ? cwdFilter.toLowerCase() : "";
  const filterEncoded = filterLower ? filterLower.replace(/[:\\/]/g, "-").replace(/^-+|-+$/g, "") : "";
  const filterBase = filterLower ? (filterLower.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "") : "";
  const sessions = [];
  for (const file of files) {
    if (!includeSubagents && (path.basename(file).startsWith("agent-") || path.relative(claudeDir, file).split(path.sep).includes("subagents"))) continue;
    let stat;
    try { stat = fs.statSync(file); } catch { continue; }
    // NTFS writes can be several milliseconds ahead of Date.now().
    if (stat.mtimeMs < cutoffMs || stat.mtimeMs > nowMs + 1000) continue;
    const lowerFile = file.toLowerCase();
    if (filterLower && !lowerFile.includes(filterLower) && (!filterEncoded || !lowerFile.includes(filterEncoded)) && (!filterBase || !lowerFile.includes(filterBase))) continue;
    let text;
    try { text = fs.readFileSync(file, "utf8"); } catch { continue; }
    const stats = analyzeClaudeSession(text, { includeSubagents });
    sessions.push({
      source: "claude",
      id: path.basename(file, ".jsonl"),
      tokens: stats.tokens,
      title: stats.title,
      toolCalls: stats.toolCalls,
      pollingCalls: stats.pollingCalls,
      oversizedCalls: stats.oversizedCalls,
      oversizedBytes: stats.oversizedBytes,
      oversizedByTool: stats.oversizedByTool,
    });
  }
  return { available: true, sessions };
}

/** Collect read-only session telemetry across Codex and/or Claude Code. */
export async function collectTelemetry({
  source = "auto",
  days = 7,
  cwdFilter = "",
  top = 5,
  includeSubagents = false,
  dbPath = path.join(os.homedir(), ".codex", "state_5.sqlite"),
  claudeDir = path.join(os.homedir(), ".claude", "projects"),
  nowMs = Date.now(),
} = {}) {
  if (!VALID_SOURCES.has(source)) {
    throw new Error(`Invalid --source "${source}". Expected one of: auto, codex, claude.`);
  }
  const windowDays = Math.max(1, Number(days) || 7);
  const cutoffMs = nowMs - windowDays * 86400 * 1000;
  const cutoffSec = Math.floor(cutoffMs / 1000);

  const sourcesUsed = [];
  const notes = [];
  const allSessions = [];

  if (source === "auto" || source === "codex") {
    const res = await collectCodexTelemetry({ dbPath, cutoffSec, nowSec: Math.floor(nowMs / 1000), cwdFilter, includeSubagents });
    if (res.available) { sourcesUsed.push("codex"); allSessions.push(...res.sessions); }
    else if (res.reason) notes.push(res.reason);
  }
  if (source === "auto" || source === "claude") {
    const res = collectClaudeTelemetry({ claudeDir, cutoffMs, nowMs, cwdFilter, includeSubagents });
    if (res.available) { sourcesUsed.push("claude"); allSessions.push(...res.sessions); }
    else if (res.reason) notes.push(res.reason);
  }

  let totalTokens = 0;
  let toolCalls = 0;
  let pollingCalls = 0;
  let oversizedCalls = 0;
  let oversizedBytes = 0;
  const oversizedByTool = {};

  for (const s of allSessions) {
    totalTokens += s.tokens;
    toolCalls += s.toolCalls;
    pollingCalls += s.pollingCalls;
    oversizedCalls += s.oversizedCalls;
    oversizedBytes += s.oversizedBytes;
    for (const [tool, count] of Object.entries(s.oversizedByTool)) {
      oversizedByTool[tool] = (oversizedByTool[tool] ?? 0) + count;
    }
  }

  const topOversizedTools = Object.entries(oversizedByTool)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([tool, count]) => ({ tool, count }));

  const topSessions = [...allSessions]
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, Math.max(1, Number(top) || 5))
    .map(({ source: src, id, tokens, title }) => ({ source: src, id, tokens, title }));

  const report = {
    windowDays,
    cwdFilter,
    sources: sourcesUsed,
    notes,
    sessions: allSessions.length,
    totalTokens,
    avgTokens: allSessions.length ? Math.round(totalTokens / allSessions.length) : 0,
    toolCalls,
    pollingCalls,
    oversizedCalls,
    oversizedKB: Math.round(oversizedBytes / 1024),
    topOversizedTools,
    topSessions,
  };
  report.recommendations = buildTelemetryRecommendations(report);
  return report;
}

export function formatTelemetryReport(report) {
  const mTok = (n) => `${(n / 1e6).toFixed(2)}M`;
  const lines = [
    `Harness Telemetry (last ${report.windowDays}d, cwd~=${report.cwdFilter || "*"}, sources=${report.sources.join(",") || "none"})`,
    `  sessions=${report.sessions} total=${mTok(report.totalTokens)} avg=${mTok(report.avgTokens)}`,
    `  tool_calls=${report.toolCalls} polling_wait=${report.pollingCalls} oversized(>4KB)=${report.oversizedCalls} (${report.oversizedKB} KB)`,
  ];
  if (report.topOversizedTools.length) {
    lines.push(`  oversized_by_tool: ${report.topOversizedTools.map((x) => `${x.tool}=${x.count}`).join(", ")}`);
  }
  if (report.topSessions.length) {
    lines.push("  top_sessions:");
    for (const s of report.topSessions) {
      lines.push(`    ${mTok(s.tokens).padStart(7)}  [${s.source}] ${s.id.slice(0, 8)}  ${s.title}`);
    }
  }
  if (report.recommendations.length) {
    lines.push("  recommendations:");
    for (const r of report.recommendations) lines.push(`    - [${r.signal}] ${r.message}`);
  }
  if (!report.sources.length && report.notes.length) {
    lines.push(`  notes: ${report.notes.join(" | ")}`);
  }
  return lines.join("\n");
}
