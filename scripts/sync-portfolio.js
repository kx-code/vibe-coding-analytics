import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { parseArgs } from "node:util";
import { collectPortfolio } from "../src/portfolio.js";
import { baseline, catalogDigest, checkActivity, packSnapshot, preparePair, publishPair, readLocalCatalog,
  rowDigests, snapshot, stageRequest, unpackSnapshot }
  from "../src/paired-portfolio.js";
import { reconcileCatalog } from "../src/t3-catalog.js";

const str = { type: "string" };
const { values: opts, positionals } = parseArgs({ allowPositionals: true, options: {
  local: str, peer: str, dir: str, projects: str, write: { type: "boolean" }, discover: { type: "boolean" },
} });
const [mode] = positionals;
if (!opts.dir || positionals.length !== 1 || !["start", "reply", "finish"].includes(mode)
    || (mode !== "finish" && !opts.discover && !opts.projects)) {
  throw new Error("Expected start|reply|finish --dir DIR --local NAME --peer NAME [--projects FILE | --discover] [--write], JSON on stdin.");
}
const dir = path.resolve(opts.dir);
const devices = mode === "reply" ? [opts.peer, opts.local] : [opts.local, opts.peer];
const read = (file) => JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
const pending = path.join(dir, "sync-pending.json");
const data = read(0);
if (opts.discover && opts.projects && path.resolve(opts.projects) !== path.join(dir, "projects.local.json")) {
  throw new Error("Discovery uses only the local catalog in the paired directory.");
}

function decode(wire) {
  if (wire?.version !== 2 || typeof wire.payload !== "string" || wire.payload.length > 8 * 1024 * 1024) {
    throw new Error("Expected a compressed discovery request.");
  }
  const body = JSON.parse(gunzipSync(Buffer.from(wire.payload, "base64"), { maxOutputLength: 16 * 1024 * 1024 }));
  if (body.activity?.capturedAt !== wire.capturedAt || !Array.isArray(body.baseline)) throw new Error("Invalid discovery request.");
  return body;
}

const request = mode === "finish" ? read(pending) : opts.discover && mode === "reply" ? decode(data.request) : data;
const activity = checkActivity(mode === "start" && !opts.discover ? data : request.activity, devices);
if (!opts.discover && activity.deviceCounts) throw new Error("Inventory counts require discovery mode.");
if (mode === "finish" && Boolean(request.catalog) !== Boolean(opts.discover)) throw new Error("Wrong pending exchange mode.");
const previous = path.join(dir, opts.peer + ".json");
const prior = () => fs.existsSync(previous) ? read(previous) : undefined;
let catalog;

// Name equality alone cannot detect a T3 project replaced between the
// coordinator's activity query and the peer's local inventory. Only the
// capture-specific digest crosses the wire, never a repository key or ID.
function inventoryDigest(entries) {
  if (!Array.isArray(entries)) throw new Error("Missing peer inventory.");
  const rows = entries.map(({ id, ids = [id], name, repo, titles }) => {
    if (!id || !name || !Array.isArray(ids) || !ids.includes(id)) throw new Error("Invalid peer inventory.");
    const registrations = ids.map((member, index) => [member, titles?.[index] ?? null]);
    registrations.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return [name, id, registrations, repo ?? null];
  }).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return catalogDigest([activity.capturedAt, rows]);
}

// Keep excluded descendants out of enclosing projects. Current primary
// directories take precedence over an older alias or an archived registration.
function excludedRoots({ projects, inactive }) {
  const key = (p) => process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p);
  const active = new Set(projects.map((p) => key(p.path)));
  const roots = new Map();
  const exclude = (p) => { if (p && !active.has(key(p))) roots.set(key(p), p); };
  for (const p of inactive) {
    if (typeof p === "string") exclude(p);
    else {
      exclude(p.path);
      for (const alias of [...(p.aliases ?? []), ...(p.t3AliasHistory ?? [])]) exclude(alias);
    }
  }
  for (const p of projects) for (const alias of p.t3AliasHistory ?? []) exclude(alias);
  return [...roots.values()];
}

function validateWorkspace(root) {
  if (typeof root !== "string" || !path.isAbsolute(root) || /^[\\/]{2}/.test(root)) {
    throw new Error("Expected a local workspace.");
  }
  // A registered folder is the boundary. Don't follow a link into a protected
  // directory, inspect a user's home as a project or traverse T3 scratch data.
  const resolved = fs.existsSync(root) ? fs.realpathSync(root) : path.resolve(root);
  if (!path.relative(os.homedir(), resolved) || path.parse(resolved).root === resolved ||
      /(?:^|[\\/])\.(?:t3|codex|claude|aws|ssh|gnupg|azure|kube|config)(?:[\\/]|$)/i.test(resolved)) {
    throw new Error("Refusing a private, scratch or filesystem root.");
  }
}

async function collect() {
  const includeNames = activity.projects.filter((p) => p.device === opts.local).map((p) => p.name);
  if (opts.discover) {
    // Only consume roots supplied locally by this device's T3 tool. Never take
    // filesystem locations from the compressed request, receipt or activity.
    const saved = readLocalCatalog(dir);
    const active = data.localProjects;
    if (!Array.isArray(active) || active.length !== includeNames.length ||
        active.some((p) => !includeNames.includes(p.name))) throw new Error("T3 inventory changed. Retry.");
    if (mode === "reply" && request.peerDigest !== undefined && request.peerDigest !== inventoryDigest(active)) {
      throw new Error("T3 project identities changed during sync. Retry.");
    }
    for (const project of active) validateWorkspace(project.path);
    catalog = { ...reconcileCatalog({ device: opts.local, active, ...saved }), before: catalogDigest(saved) };
    if (!active.length) return snapshot(opts.local, { generatedAt: new Date().toISOString(), projects: [] }, activity);
  }
  return snapshot(opts.local, await collectPortfolio({
    projects: catalog?.projects ?? opts.projects, includeNames, telemetry: true, days: activity.days,
    excludedRoots: catalog ? excludedRoots(catalog) : [],
  }), activity);
}

if (mode === "start") {
  const envelope = { activity, report: await collect(),
    baseline: opts.discover ? rowDigests(opts.peer, prior()) : baseline(opts.peer, prior()) };
  if (opts.discover && data.peerInventory !== undefined) envelope.peerDigest = inventoryDigest(data.peerInventory);
  if (opts.write) stageRequest(dir, { ...envelope, catalog });
  // Keep the private staged catalog out of the transport.
  const wire = opts.discover ? { version: 2, capturedAt: activity.capturedAt,
    payload: gzipSync(JSON.stringify(envelope)).toString("base64") } : envelope;
  console.log(JSON.stringify(wire));
} else if (mode === "reply") {
  const first = snapshot(opts.peer, request.report, activity);
  const second = await collect();
  const pair = preparePair(devices, activity, [first, second]);
  const packet = packSnapshot(opts.local, second, request.baseline);
  if (opts.write) publishPair(dir, pair, catalog);
  console.log(JSON.stringify({ capturedAt: activity.capturedAt, written: Boolean(opts.write), checksum: pair.checksum, packet }));
} else {
  if (data.written !== true || data.capturedAt !== activity.capturedAt || typeof data.checksum !== "string" ||
      !/^[0-9a-f]{64}$/.test(data.checksum)) {
    throw new Error("Expected a matching peer write receipt.");
  }
  const second = unpackSnapshot(opts.peer, data.packet, prior(), activity);
  const pair = preparePair(devices, activity, [request.report, second], data.checksum);
  if (opts.write) publishPair(dir, pair, request.catalog, request);
  console.log(JSON.stringify({ capturedAt: activity.capturedAt, written: Boolean(opts.write),
    checksum: pair.checksum, summary: pair.report.summary }));
}
