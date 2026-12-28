import os from "node:os";
import path from "node:path";

const label = (value) => typeof value === "string" && value.length > 0 && value.length <= 200
  && value === value.trim() && !/[\x00-\x1f\x7f]/.test(value);

// Importing a Windows catalog on a POSIX host (or vice versa) must not resolve
// paths against the collector's cwd. Compare canonical keys, keep user spelling.
function directory(value) {
  if (typeof value !== "string" || !value || value !== value.trim() || value.length > 4096 ||
      /[\x00-\x1f\x7f]/.test(value)) throw new Error("Expected an absolute catalog directory.");
  const raw = value.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
  const windows = /^[a-z]:[\\/]/i.test(raw) || /^[\\/]{2}/.test(raw);
  const api = windows ? path.win32 : path.posix;
  const normalized = api.normalize(raw);
  const root = api.parse(normalized).root;
  if (!api.isAbsolute(raw) || normalized === root ||
      (windows && (root === "\\" || /^\\\\[.?]\\/.test(normalized)))) {
    throw new Error("Expected an absolute, non-root catalog directory.");
  }
  const key = windows ? normalized.toLowerCase().replace(/\\$/, "") : normalized.replace(/\/$/, "");
  return { api, key };
}

// A display title is never a path. Unsafe titles still have a usable workspace
// root, but do not infer an alias for them.
function worktree(home, api, title) {
  if (!label(title) || /[<>:"/\\|?*]|[.]$/.test(title) ||
      /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(title)) return null;
  const alias = api.join(home, ".t3", "worktrees", title);
  return alias.length <= 4096 ? alias : null;
}

// A workspace can have several registrations. The first ID from the driver
// may change as registrations come and go. Keep one owner, never merge rows.
function savedRegistration(ids, byId, root) {
  const known = [...ids].sort().map((id) => byId.get(id)).filter(Boolean);
  const live = known.filter((record) => record.active);
  const candidates = live.length ? live : known;
  return (candidates.find((record) => record.key === root) ?? candidates[0])?.row;
}

/**
 * Join local metadata by stable T3 ID. Only pre-ID records can be adopted by
 * exact path. Aliases are telemetry-only and never establish project identity.
 */
export function reconcileCatalog({ device, active, previous = [], inactive = [], home = os.homedir() }) {
  if (!label(device) || ![active, previous, inactive].every(Array.isArray)) {
    throw new Error("Expected a device and project arrays.");
  }
  const { api } = directory(home);
  const byId = new Map();
  const byPath = new Map();
  const history = [...previous, ...inactive].map((entry, index) => {
    const row = typeof entry === "string" ? { path: entry } : entry;
    const { key } = directory(row?.path);
    if (row.t3Id !== undefined) {
      if (!label(row.t3Id) || byId.has(row.t3Id)) throw new Error("Invalid or duplicate saved T3 ID.");
      byId.set(row.t3Id, { row, key, active: index < previous.length });
    }
    for (const list of [row.aliases, row.t3AliasHistory]) {
      if (list === undefined) continue;
      if (!Array.isArray(list)) throw new Error("Expected a list of directory aliases.");
      for (const alias of list) directory(alias);
    }
    // Even one competing archived record makes a legacy match ambiguous.
    byPath.set(key, byPath.has(key) ? null : row);
    return { row, entry };
  });

  const ids = new Set();
  const names = new Set();
  const paired = new Set();
  const owners = new Map();
  const current = active.map((entry) => {
    const { id, ids: registrations = [id], name, path: root } = entry ?? {};
    if (!Array.isArray(registrations) || !registrations.includes(id)) throw new Error("Expected active T3 IDs including the primary ID.");
    if (entry.titles !== undefined && (!Array.isArray(entry.titles) || entry.titles.length !== registrations.length ||
        entry.titles.some(title => typeof title !== "string"))) throw new Error("Expected one title per T3 registration.");
    for (const member of registrations) {
      if (!label(member) || ids.has(member)) throw new Error("Invalid or duplicate active T3 ID.");
      ids.add(member);
    }
    if (!label(name) || /[\\/]/.test(name) || names.has(name)) throw new Error("Invalid or duplicate active project name.");
    const { key } = directory(root);
    if (owners.has(key)) throw new Error("Duplicate active project root.");
    names.add(name);
    owners.set(key, null); // No aliases may duplicate a current workspace.
    const legacy = byPath.get(key);
    const saved = savedRegistration(registrations, byId, key) ?? (legacy?.t3Id === undefined ? legacy : null);
    if (saved) paired.add(saved);
    return { entry, saved, key, t3Id: saved?.t3Id ?? id, candidates: new Map() };
  });

  const archived = history.filter(({ row }) => !paired.has(row));
  for (const { row } of archived) {
    // A different ID reusing an archived project's title must not inherit its
    // worktree sessions. Keep the original record intact for reactivation.
    // Once reconciled, aliases and held history contain the original titles.
    // A deduplicated display name can belong to another registration.
    const inferred = row.aliases === undefined ? worktree(home, api, row.name) : null;
    for (const value of [row.path, ...(row.aliases ?? []), ...(row.t3AliasHistory ?? []), inferred]) {
      if (value) owners.set(directory(value).key, null);
    }
  }

  // Resolve collisions for all projects before emitting any aliases. Neither
  // catalog order nor the first project with a shared title wins attribution.
  for (const { entry, saved, key, t3Id, candidates } of current) {
    function claim(value) {
      const alias = directory(value).key;
      if (alias === key || candidates.has(alias)) return;
      candidates.set(alias, value);
      owners.set(alias, owners.has(alias) ? null : t3Id);
    }
    for (const alias of [...(saved?.aliases ?? []), ...(saved?.t3AliasHistory ?? [])]) claim(alias);
    if (saved) claim(saved.path);
    // Only the retained ID can introduce its worktree as a live alias.
    const index = (entry.ids ?? [entry.id]).indexOf(t3Id);
    const title = entry.titles?.[index] ?? (t3Id === entry.id ? entry.title : null);
    const inferred = worktree(home, api, title);
    if (inferred) claim(inferred);
  }

  // An alternate registration can make a title ambiguous even when it
  // doesn't own this catalog row. Persist conflicts on both roots so an
  // eventual rename, split or removal cannot transfer prior sessions.
  const claims = new Map();
  for (const item of current) {
    const { entry, candidates } = item;
    const possible = new Map(candidates);
    for (const title of entry.titles ?? [entry.title]) {
      const value = worktree(home, api, title);
      if (value) possible.set(directory(value).key, value);
    }
    for (const [key, value] of possible) {
      if (!claims.has(key)) claims.set(key, []);
      claims.get(key).push({ candidates, value });
    }
  }
  for (const [key, claimants] of claims) {
    if (claimants.length < 2) continue;
    owners.set(key, null);
    for (const { candidates, value } of claimants) if (!candidates.has(key)) candidates.set(key, value);
  }

  const projects = current.map(({ entry, saved, t3Id, candidates }) => {
    const aliases = [];
    const held = [];
    for (const [key, value] of candidates) {
      if (owners.get(key) === t3Id) aliases.push(value);
      else held.push(value);
    }
    const row = { ...saved, name: entry.name, path: entry.path, group: device, t3Id, aliases };
    // Keep even disputed first-time title guesses. Otherwise a rename or
    // archive would transfer the entire shared worktree history to one owner.
    if (held.length) row.t3AliasHistory = held;
    else delete row.t3AliasHistory;
    return row;
  });
  return { projects, inactive: archived.map(({ entry }) => entry) };
}
