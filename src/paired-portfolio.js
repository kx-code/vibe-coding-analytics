import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { mergePortfolios } from "./merge-portfolios.js";
import { summarizePortfolio } from "./portfolio.js";
import { renderPortfolio } from "./portfolio-html.js";
import { linkRepositories } from "./repository-links.js";

const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const count = (n) => Number.isSafeInteger(n) && n >= 0;
const stamp = (s) => typeof s === "string" && Number.isFinite(Date.parse(s))
  && new Date(s).toISOString() === s;
const maxAge = 30 * 60 * 1000;

export function checkActivity(input, devices, now = Date.now()) {
  if (devices.length !== 2 || devices.some((d) => typeof d !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(d)
      || /^(portfolio|t3-active|sync-pending|con|prn|aux|nul|com\d|lpt\d)$/i.test(d))
      || new Set(devices.map((d) => d.toLowerCase())).size !== 2) throw new Error("Expected two distinct devices.");
  const { capturedAt, days, projects, deviceCounts } = input ?? {};
  const age = now - Date.parse(capturedAt);
  if (!stamp(capturedAt) || age < -60000 || age > maxAge || days !== 7
      || !Array.isArray(projects) || (!projects.length && !deviceCounts)) throw new Error("Stale or incomplete activity.");
  const keys = new Set();
  const rows = projects.map(({ device, name, projectThreads, latest, activeWithin7d, repositoryGroup }) => {
    const key = JSON.stringify([device, name]);
    if (!devices.includes(device) || typeof name !== "string" || !name.trim() || name !== name.trim()
        || name.length > 200 || /[\\/\x00-\x1f\x7f]/.test(name) || keys.has(key)
        || !count(projectThreads) || !count(activeWithin7d) || activeWithin7d > projectThreads
        || (projectThreads ? !stamp(latest) : latest !== null)) throw new Error("Invalid or duplicate activity row.");
    keys.add(key);
    const row = { device, name, projectThreads, latest, activeWithin7d };
    if (repositoryGroup !== undefined) {
      if (!count(repositoryGroup) || !repositoryGroup) throw new Error("Invalid repository group.");
      row.repositoryGroup = repositoryGroup;
    }
    return row;
  });
  // An explicit count distinguishes an empty T3 workspace from a lost device.
  if (deviceCounts !== undefined) {
    if (!Array.isArray(deviceCounts) || deviceCounts.length !== 2 ||
        devices.some((d, i) => deviceCounts[i] !== rows.filter((r) => r.device === d).length)) {
      throw new Error("Missing or inconsistent device inventory.");
    }
    return { capturedAt, days, projects: rows, deviceCounts };
  }
  if (devices.some((d) => !rows.some((r) => d === r.device))) throw new Error("Missing device activity.");
  return { capturedAt, days, projects: rows };
}

// Reuse the report allowlist. Exclude source notes, actions, paths and derived totals.
export function snapshot(device, raw, activity) {
  const names = new Set(activity.projects.filter((r) => r.device === device).map((r) => r.name));
  if (activity.deviceCounts && !names.size && Array.isArray(raw?.projects) && !raw.projects.length &&
      stamp(raw.generatedAt) && Math.abs(Date.parse(raw.generatedAt) - Date.parse(activity.capturedAt)) <= maxAge) {
    return { generatedAt: raw.generatedAt, telemetry: { days: activity.days, sources: [] }, projects: [] };
  }
  const clean = mergePortfolios([{ device, report: raw }]);
  if (Math.abs(Date.parse(raw.generatedAt) - Date.parse(activity.capturedAt)) > maxAge ||
      !clean.telemetry || clean.telemetry.days !== activity.days || names.size !== clean.projects.length
      || clean.projects.some((p) => !names.has(p.name) || (!activity.deviceCounts && (p.partial || p.unavailable)))) {
    throw new Error("Incomplete, stale or mismatched device snapshot.");
  }
  return { generatedAt: raw.generatedAt, telemetry: clean.telemetry,
    projects: clean.projects.map(({ actions, collectedAt, group, ...row }) => row) };
}

// Stable project order lets unchanged metadata travel as a checksum on subsequent runs.
function metadata(device, raw) {
  if (!raw || raw.projects?.length === 0) return [];
  const { projects } = mergePortfolios([{ device, report: raw }]);
  return projects.map(({ actions, collectedAt, group, usage, ...row }) => row)
    .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

export function baseline(device, raw) {
  return digest(metadata(device, raw));
}

export function rowDigests(device, raw) {
  return metadata(device, raw).map(digest);
}

const metrics = ["sessions", "totalTokens", "toolCalls", "pollingCalls", "oversizedCalls", "oversizedKB",
  "skippedRollouts", "breakdownSessions", "uncachedInput", "cacheReads", "outputTokens"];

export function packSnapshot(device, raw, previousHash) {
  const rows = metadata(device, raw);
  const usage = new Map(raw.projects.map((p) => [p.name, p.usage]));
  const stats = rows.map(({ name }) => metrics.map((k) => usage.get(name)[k]));
  const result = { generatedAt: raw.generatedAt, sources: raw.telemetry.sources, stats };
  if (Array.isArray(previousHash)) {
    // On additions or renames only transmit changed rows. All counters stay live.
    const index = new Map(previousHash.map((hash, i) => [hash, i]));
    result.rows = rows.map((row) => index.get(digest(row)) ?? row);
  } else if (digest(rows) !== previousHash) result.rows = rows;
  return result;
}

export function unpackSnapshot(device, packet, previous, activity) {
  const prior = metadata(device, previous);
  const rows = packet.rows ?? prior;
  if (!Array.isArray(rows) || !Array.isArray(packet.stats) || rows.length !== packet.stats.length) {
    throw new Error("Missing local baseline or mismatched usage data.");
  }
  const projects = rows.map((row, i) => {
    if (typeof row === "number") {
      if (!count(row) || !prior[row]) throw new Error("Unknown baseline row.");
      row = prior[row];
    }
    const values = packet.stats[i];
    if (!Array.isArray(values) || values.length !== metrics.length) throw new Error("Invalid usage row.");
    return { ...row, usage: Object.fromEntries(metrics.map((k, j) => [k, values[j]])) };
  });
  return snapshot(device, { generatedAt: packet.generatedAt, telemetry: { days: activity.days, sources: packet.sources },
    projects }, activity);
}

export function preparePair(devices, activity, reports, expected, now = Date.now()) {
  const t3 = checkActivity(activity, devices, now);
  const inputs = devices.map((device, i) => ({ device, report: snapshot(device, reports[i], t3) }));
  const populated = inputs.filter((i) => i.report.projects.length);
  const combined = populated.length ? mergePortfolios(populated) : { projects: [], notes: [] };
  if (populated.length && !combined.telemetry) throw new Error("Inconsistent UTC dates or incomplete coverage. Retry with fresh snapshots.");
  combined.generatedAt = inputs.map((i) => i.report.generatedAt).sort().at(-1);
  const report = summarizePortfolio(combined);
  for (const p of report.projects) {
    const row = t3.projects.find((x) => x.device === p.group && x.name === p.name);
    p.t3 = { capturedAt: t3.capturedAt, days: t3.days, updated: row.activeWithin7d,
      userThreads: row.projectThreads, latest: row.latest };
    if (row.repositoryGroup !== undefined) p.t3.repositoryGroup = row.repositoryGroup;
  }
  linkRepositories(report);
  if (t3.deviceCounts) report.notes.unshift("T3 动态发现 · " +
    devices.map((d, i) => d + " " + t3.deviceCounts[i] + " 项").join(" / ") + " · 共 " +
    report.summary.sharedRepositories + " 个跨设备仓库，按仓库关联后为 " + report.summary.distinctProjects +
    " 项。用量按设备保留，未能识别仓库的项目独立统计。");
  const active = report.projects.filter((p) => p.t3.updated > 0).length;
  report.notes.unshift("双机快照 " + t3.capturedAt + " · " + report.projects.length + " 个项目，近七天 " +
    active + " 个有用户主线程更新。验证记录和漏斗保留各自日期，同步不会重跑测试或查询 GA4。");
  const html = renderPortfolio({ ...report, projects: report.projects.map((p) => ({
    ...p, goal: [p.t3.peers && "同一仓库 " + p.t3.peers.map((r) => r.device + " / " + r.name).join("、"),
      "近七天有更新的 T3 用户主线程 " + p.t3.updated + " 个", p.goal].filter(Boolean).join(" · "),
  })) });
  const checksum = digest({ report, html });
  if (expected !== undefined && checksum !== expected) throw new Error("Peer checksum mismatch. Kept the last report.");
  return { checksum, report, html, t3, inputs };
}

export function withPortfolioLock(dir, operation) {
  const lock = path.join(dir, ".portfolio-write.lock");
  const fd = fs.openSync(lock, "wx", 0o600);
  try { return operation(); }
  finally {
    try { fs.closeSync(fd); }
    finally { fs.unlinkSync(lock); }
  }
}

// A delayed collector cannot replace a newer in-flight exchange. Serialize the
// pending file with publication, including the final receipt's removal of it.
export function stageRequest(dir, request) {
  return withPortfolioLock(dir, () => {
    const pending = path.join(dir, "sync-pending.json");
    const current = path.join(dir, "t3-active.json");
    const captured = Date.parse(request.activity.capturedAt);
    for (const file of [pending, current]) {
      if (!fs.existsSync(file)) continue;
      const saved = JSON.parse(fs.readFileSync(file, "utf8"));
      const time = Date.parse((file === pending ? saved.activity : saved).capturedAt);
      if (!Number.isFinite(time) || time >= captured) throw new Error("Stale or duplicate sync request.");
    }
    const temp = pending + "." + randomUUID();
    try {
      fs.writeFileSync(temp, JSON.stringify(request), { flag: "wx", mode: 0o600 });
      fs.renameSync(temp, pending);
    } finally { fs.rmSync(temp, { force: true }); }
  });
}

// Compare and consume the same pending request under a single writer lock.
export function publishPair(dir, pair, catalog, pendingRequest) {
  return withPortfolioLock(dir, () => {
    const pending = pendingRequest && path.join(dir, "sync-pending.json");
    if (pending && digest(JSON.parse(fs.readFileSync(pending, "utf8"))) !== digest(pendingRequest)) {
      throw new Error("A newer request replaced this exchange. Kept the pending request.");
    }
    replaceFiles(dir, pair, catalog, pending);
  });
}

// Stage complete files in the target directory and restore prior bytes on a
// write error. The dashboard is the last file to be replaced.
function replaceFiles(dir, pair, catalog, pending) {
  const json = (data) => JSON.stringify(data, null, 2) + "\n";
  const outputs = [...pair.inputs.map(({ device, report }) => [device + ".json", json(report)]),
    ["t3-active.json", json(pair.t3)], ["portfolio.json", json(pair.report)], ["portfolio.html", pair.html]];
  const staged = [], changed = [];
  try {
    if (catalog) {
      const saved = readLocalCatalog(dir);
      if (catalog.before !== digest(saved)) throw new Error("Local project catalog changed during sync. Retry.");
      outputs.unshift(["projects.local.json", json(catalog.projects)], ["projects.inactive.local.json", json(catalog.inactive)]);
    }
    const existing = path.join(dir, "t3-active.json");
    if (fs.existsSync(existing) && Date.parse(JSON.parse(fs.readFileSync(existing, "utf8")).capturedAt)
        > Date.parse(pair.t3.capturedAt)) throw new Error("Refusing to replace a newer report.");
    for (const [name, content] of outputs) {
      const dest = path.join(dir, name);
      const temp = dest + "." + randomUUID();
      const old = fs.existsSync(dest) ? fs.readFileSync(dest) : null;
      staged.push({ dest, temp, old });
      fs.writeFileSync(temp, content, { flag: "wx", mode: 0o600 });
    }
    if (catalog && catalog.before !== digest(readLocalCatalog(dir))) {
      throw new Error("Local project catalog changed while staging. Retry.");
    }
    for (const file of staged) {
      fs.renameSync(file.temp, file.dest);
      changed.push(file);
    }
    if (pending) fs.unlinkSync(pending);
  } catch (error) {
    for (const { dest, temp, old } of changed.reverse()) {
      if (old === null) fs.unlinkSync(dest);
      else {
        fs.writeFileSync(temp, old, { flag: "wx", mode: 0o600 });
        fs.renameSync(temp, dest);
      }
    }
    throw error;
  } finally {
    for (const { temp } of staged) fs.rmSync(temp, { force: true });
  }
}

export function readLocalCatalog(dir) {
  const read = (name) => {
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) return [];
    if (!fs.lstatSync(file).isFile() || fs.statSync(file).size > 8 * 1024 * 1024) throw new Error("Invalid local catalog.");
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  };
  return { previous: read("projects.local.json"), inactive: read("projects.inactive.local.json") };
}

export const catalogDigest = digest;
