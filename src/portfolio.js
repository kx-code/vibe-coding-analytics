import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { collectProjectTelemetry } from "./project-telemetry.js";
import { inspectProject, discoverProjects, nextSteps } from "./project-signals.js";
import { renderPortfolio } from "./portfolio-html.js";

const kinds = ["web", "mobile", "service", "tool", "mixed", "unknown"];
const label = (s) => typeof s === "string" && s.trim() && s.length <= 200 && !/[\x00-\x1f\x7f]/.test(s);
const date = (s) => typeof s === "string" && /^\d{4}-\d\d-\d\d$/.test(s)
  && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;

// Only closed, ordered funnels support comparing adjacent counts. Never infer
// conversion from independent event totals, SDKs, page views or file names.
export function summarizeFunnel({ source, from, to, steps } = {}) {
  if (!label(source) || !date(from) || !date(to) || from > to ||
      !Array.isArray(steps) || steps.length < 2 || steps.length > 20) {
    throw new Error("Expected a funnel source, ISO date range and 2-20 ordered steps.");
  }
  let largestDrop = null;
  const result = steps.map((step, i) => {
    const previous = steps[i - 1]?.users;
    if (!label(step?.name) || !Number.isSafeInteger(step.users) || step.users < 0 ||
        (i && step.users > previous)) {
      throw new Error("Each funnel step needs a name and a non-increasing count of users.");
    }
    const lost = i ? previous - step.users : 0;
    if (lost > (largestDrop?.lost ?? 0)) {
      largestDrop = { from: steps[i - 1].name, to: step.name, lost };
    }
    return { name: step.name, users: step.users, rate: previous ? step.users / previous : null };
  });
  return { source, from, to, steps: result, largestDrop,
    completion: result[0].users ? result.at(-1).users / result[0].users : null };
}

export function importedRuns(runs) {
  if (runs === undefined) return undefined;
  if (!Array.isArray(runs) || runs.length > 20) throw new Error("Expected up to 20 run records.");
  return runs.map((run) => {
    if (!date(run?.date) || !label(run.check) || !label(run.evidence) || !["pass", "fail"].includes(run.result)) {
      throw new Error("Each run needs a date, check, pass/fail result and evidence.");
    }
    return { date: run.date, check: run.check, result: run.result, evidence: run.evidence };
  });
}

function readProjects(file) {
  const base = path.dirname(path.resolve(file));
  if (!fs.statSync(file).isFile() || fs.statSync(file).size > 2 ** 20) throw new Error("Expected a project list up to 1 MiB.");
  let entries;
  try { entries = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")); }
  catch { throw new Error("Cannot read project list as JSON."); }
  return parseProjects(entries, base);
}

function parseProjects(entries, base) {
  if (!Array.isArray(entries) || !entries.length) throw new Error("Expected a nonempty JSON array of projects.");
  const directory = (p) => typeof p === "string" && p.trim() && p.length <= 4096 && !/[\x00-\x1f\x7f]/.test(p);
  const resolve = (p) => path.resolve(base, p);
  return entries.map((entry, i) => {
    const p = typeof entry === "string" ? { path: entry } : entry;
    if (!directory(p?.path) || (p.kind !== undefined && !kinds.includes(p.kind)) ||
        ["name", "goal", "group"].some((k) => p[k] !== undefined && !label(p[k])) ||
        (p.aliases !== undefined && (!Array.isArray(p.aliases) || !p.aliases.every(directory)))) {
      throw new Error("Invalid project at position " + (i + 1));
    }
    return { root: resolve(p.path), aliases: (p.aliases ?? []).map(resolve),
      name: p.name ?? path.basename(resolve(p.path)), group: p.group, kind: p.kind, goal: p.goal,
      runs: importedRuns(p.runs),
      funnel: p.funnel === undefined ? undefined : summarizeFunnel(p.funnel) };
  });
}

function attribution(entries) {
  const roots = [];
  const owners = [];
  const seen = new Set();
  entries.forEach(({ root, aliases }, i) => {
    for (const dir of [root, ...aliases]) {
      const key = process.platform === "win32" ? dir.toLowerCase() : dir;
      if (seen.has(key)) throw new Error("Duplicate project or telemetry alias at position " + (i + 1));
      seen.add(key);
      roots.push(dir);
      owners.push(i);
    }
  });
  return { roots, owners };
}

export async function collectPortfolio({
  cwd, projects, depth = 3, telemetry = false, days = 7, source = "auto", includeNames, excludedRoots = [],
}) {
  if (projects && cwd) throw new Error("Choose either --projects or --cwd.");
  if (!Array.isArray(excludedRoots)) throw new Error("Expected an array of excluded roots.");
  if (!Number.isInteger(depth) || depth < 0 || depth > 8) throw new Error("Expected --depth from 0 to 8.");
  if (!Number.isSafeInteger(days) || days < 1 || days > 3650) throw new Error("Expected --days from 1 to 3650.");
  const notes = [];
  const catalog = Array.isArray(projects) ? parseProjects(projects, process.cwd())
    : projects ? readProjects(projects) : discoverProjects(path.resolve(cwd ?? "."), depth, notes);
  const entries = includeNames ? catalog.filter((e) => includeNames.includes(e.name)) : catalog;
  if (includeNames && (entries.length !== includeNames.length || new Set(entries.map((e) => e.name)).size !== entries.length)) {
    throw new Error("Active projects must match unique names in the approved local catalog.");
  }
  if (!entries.length) throw new Error("No project roots found. Check --cwd and --depth or use --projects.");
  const { roots, owners } = attribution(entries);
  const scanBoundaries = [...entries.map((p) => p.root), ...excludedRoots];
  const report = { generatedAt: new Date().toISOString(), notes, projects: [] };
  for (const { name, root, kind, group, goal, funnel, runs } of entries) {
    const signals = inspectProject(root, kind, scanBoundaries);
    report.projects.push({ name, group, goal, ...signals, funnel, runs });
  }

  if (telemetry) {
    const stats = await collectProjectTelemetry({ roots, excludedRoots, days, source });
    report.telemetry = { days, sources: stats.sources };
    notes.push(...stats.notes);
    stats.projects.forEach((data, i) => {
      const row = report.projects[owners[i]];
      row.usage ??= {};
      for (const [key, value] of Object.entries(data)) row.usage[key] = (row.usage[key] ?? 0) + value;
    });
  }
  for (const row of report.projects) row.actions = nextSteps(row);
  return summarizePortfolio(report);
}

export function summarizePortfolio(report) {
  report.projects.sort((a, b) => (b.usage?.totalTokens ?? 0) - (a.usage?.totalTokens ?? 0)
    || Number(!!b.funnel) - Number(!!a.funnel) || a.name.localeCompare(b.name, "en"));
  const rows = report.projects;
  report.summary = {
    projects: rows.length, unavailable: rows.filter((p) => p.unavailable).length,
    partial: rows.filter((p) => p.partial).length,
    withValidation: rows.filter((p) => p.signals?.validation).length,
    withTests: rows.filter((p) => p.signals?.tests).length,
    withWorkflow: rows.filter((p) => p.signals?.workflow).length,
    withCI: rows.filter((p) => p.signals?.ci).length,
    withFunnel: rows.filter((p) => p.funnel).length,
    withRuns: rows.filter((p) => p.runs?.length).length,
  };
  if (report.telemetry) {
    for (const key of ["sessions", "totalTokens", "toolCalls", "pollingCalls", "oversizedCalls", "oversizedKB", "skippedRollouts",
      "breakdownSessions", "uncachedInput", "cacheReads", "outputTokens"]) {
      report.summary[key] = rows.reduce((sum, p) => sum + p.usage[key], 0);
    }
  }
  return report;
}

export function formatPortfolio(report) {
  const { summary: s, projects, notes } = report;
  const lines = [
    s.projects + " projects | " + s.unavailable + " unavailable | " + s.partial + " partial",
    "Static hints only (no commands executed): validation " + s.withValidation + ", tests " + s.withTests + ", workflows " + s.withWorkflow + ", CI check references " + s.withCI,
    "Imported funnels: " + s.withFunnel,
  ];
  if (report.telemetry) lines.push(s.sessions + " matched sessions (" + report.telemetry.days + "d), " + s.totalTokens + " reported tokens. Not a bill.");
  if (s.breakdownSessions) lines.push("Breakdown for " + s.breakdownSessions + " sessions: " + s.uncachedInput +
    " non-cached input, " + s.cacheReads + " cache reads, " + s.outputTokens + " output tokens.");
  for (const p of projects) {
    lines.push("", p.name + " [" + [p.group, p.kind].filter(Boolean).join(" / ") + "]" + (p.partial ? " (partial)" : ""));
    if (p.goal) lines.push("  " + p.goal);
    for (const run of p.runs ?? []) lines.push("  Imported " + run.date + " " + run.result + " | " + run.check + " | " + run.evidence);
    if (p.signals) lines.push("  " + (Object.entries(p.signals).map(([k,v]) => k + "=" + v).join(", ") || "No matching markers"));
    if (p.usage?.sessions) lines.push("  " + p.usage.sessions + " sessions, " + p.usage.totalTokens + " tokens, " + p.usage.oversizedCalls + " large outputs, " + p.usage.skippedRollouts + " logs skipped");
    if (p.funnel) lines.push("  " + p.funnel.source + " " + p.funnel.from + " to " + p.funnel.to + " | " + p.funnel.steps.map((x) => x.name + " " + x.users).join(" → "));
    for (const action of p.actions) lines.push("  - " + action);
  }
  return lines.concat(notes).join("\n");
}

export async function runPortfolio(args) {
  const string = { type: "string" };
  const { values: v } = parseArgs({ args, options: {
    cwd: string, projects: string, depth: string, format: string, report: { type: "string", multiple: true },
    telemetry: { type: "boolean" }, days: string, source: string,
  } });
  if (!["text", "brief", "json", "html"].includes(v.format ?? "text")) throw new Error("Expected --format text, brief, json or html.");
  if (!v.telemetry && (v.days !== undefined || v.source !== undefined)) throw new Error("--days and --source require --telemetry.");
  if (v.projects === "" || v.cwd === "" || v.depth === "") throw new Error("Expected a nonempty option value.");
  let report;
  if (v.report) {
    if (Object.keys(v).some((key) => !["report", "format"].includes(key))) {
      throw new Error("--report merges snapshots offline. Only --format can be combined with it.");
    }
    const { mergePortfolios } = await import("./merge-portfolios.js");
    const inputs = v.report.map((spec) => {
      const index = spec.indexOf("=");
      if (index < 1 || index === spec.length - 1) throw new Error("Expected --report device=path.json.");
      const file = spec.slice(index + 1);
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw new Error("Expected a JSON snapshot up to 16 MiB.");
      let data;
      try { data = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")); }
      catch { throw new Error("Invalid portfolio JSON snapshot."); }
      return { device: spec.slice(0, index), report: data };
    });
    report = summarizePortfolio(mergePortfolios(inputs));
  } else {
    report = await collectPortfolio({ ...v, depth: Number(v.depth ?? 3), days: Number(v.days ?? 7) });
  }
  if (v.format === "brief") {
    const { summary, notes, telemetry } = report;
    const focus = report.projects.filter((p) => p.usage?.sessions || p.funnel || p.runs?.length).slice(0, 10)
      .map((p) => ({ name: p.name, group: p.group, sessions: p.usage?.sessions, tokens: p.usage?.totalTokens,
        uncachedInput: p.usage?.breakdownSessions ? p.usage.uncachedInput : undefined, next: p.actions[0] }));
    return JSON.stringify({ summary, notes, telemetry, focus });
  }
  if (v.format === "json") return JSON.stringify(report, null, 2);
  if (v.format === "html") return renderPortfolio(report);
  return formatPortfolio(report);
}
