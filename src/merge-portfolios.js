import { importedRuns, summarizeFunnel } from "./portfolio.js";
import { nextSteps } from "./project-signals.js";

const markers = ["validation", "fast", "tests", "workflow", "ci", "design", "visual",
  "accessibility", "measurement", "performance", "safety"];
const counters = ["sessions", "totalTokens", "toolCalls", "pollingCalls", "oversizedCalls", "oversizedKB",
  "skippedRollouts", "breakdownSessions", "uncachedInput", "cacheReads", "outputTokens"];

function label(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 512 || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error("Invalid device, project label or marker.");
  }
  return value.trim();
}

function count(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("Expected a non-negative integer counter.");
  return value;
}

function validTimestamp(value) {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return false;
  const iso = new Date(value).toISOString();
  return value === iso || value === iso.replace(/\.000Z$/, "Z");
}

function readUsage(raw) {
  const u = Object.fromEntries(counters.map((k) => [k, count(raw[k])]));
  if (u.breakdownSessions > u.sessions || u.uncachedInput + u.cacheReads + u.outputTokens > u.totalTokens) {
    throw new Error("Inconsistent session breakdown.");
  }
  return u;
}

// Project files are never opened here. Keep only public report fields and
// recompute derived values instead of importing arbitrary actions or totals.
function projectRow(p, group, collectedAt) {
  if (!["web", "mobile", "mixed", "tool", "service", "unknown"].includes(p?.kind)
      || [p.unavailable, p.partial].some((v) => v !== undefined && typeof v !== "boolean")) {
    throw new Error("Invalid project kind or scan status.");
  }
  const row = { name: label(p.name), group, collectedAt, kind: p.kind };
  if (p.goal !== undefined) row.goal = label(p.goal);
  if (p.unavailable) row.unavailable = true;
  else {
    if (!p.signals || typeof p.signals !== "object" || Array.isArray(p.signals)) throw new Error("Missing project signals.");
    row.signals = {};
    for (const k of markers) if (Object.hasOwn(p.signals, k)) row.signals[k] = label(p.signals[k]);
    row.instructionBytes = count(p.instructionBytes);
    row.partial = p.partial ?? false;
  }
  if (p.funnel !== undefined) row.funnel = summarizeFunnel(p.funnel);
  if (p.runs !== undefined) row.runs = importedRuns(p.runs);
  return row;
}

export function mergePortfolios(reports) {
  if (!Array.isArray(reports) || !reports.length) throw new Error("Expected at least one device report.");
  const result = { generatedAt: new Date().toISOString(), projects: [], notes: [] };
  const devices = new Set();
  const windows = new Set();
  const sources = new Set();
  let complete = true;
  let days;
  for (const entry of reports) {
    const device = label(entry?.device);
    if (devices.has(device.toLowerCase())) throw new Error("Duplicate device.");
    devices.add(device.toLowerCase());
    const { generatedAt, projects, telemetry, notes = [] } = entry.report ?? {};
    if (!validTimestamp(generatedAt) || !Array.isArray(projects) || !projects.length || !Array.isArray(notes)) {
      throw new Error("Expected an ISO UTC timestamp and a nonempty project report.");
    }
    if (telemetry !== undefined) {
      if (!telemetry || !Number.isInteger(telemetry.days) || telemetry.days < 1 || telemetry.days > 3650 ||
          !Array.isArray(telemetry.sources) || telemetry.sources.some((s) => !["codex", "claude"].includes(s))) {
        throw new Error("Invalid telemetry window or sources.");
      }
      days = telemetry.days;
      windows.add(generatedAt.slice(0, 10) + "/" + days);
      for (const source of telemetry.sources) sources.add(source);
    }
    const available = Boolean(telemetry?.sources.length);
    const names = new Set();
    let matched = 0;
    for (const p of projects) {
      const row = projectRow(p, device, generatedAt);
      if (names.has(row.name)) throw new Error("Duplicate project on a device.");
      names.add(row.name);
      if (available && p.usage !== undefined) {
        row.usage = readUsage(p.usage);
        matched++;
      }
      row.actions = nextSteps(row);
      result.projects.push(row);
    }
    complete &&= matched === projects.length;
    const scope = available ? telemetry.days + "d " + telemetry.sources.join("+") + " · " + matched + "/" + projects.length + " rows"
      : "no telemetry available";
    // Notes may contain local details from older exporters. Only carry the count.
    result.notes.push(device + " · " + generatedAt + " · " + scope + (notes.length ? " · source notes: " + notes.length : ""));
  }
  if (complete && windows.size === 1) result.telemetry = { days, sources: [...sources].sort() };
  else if (windows.size) result.notes.push("No combined usage totals. Telemetry coverage, window length or UTC snapshot dates differ.");
  return result;
}
