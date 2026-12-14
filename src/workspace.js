import fs from "node:fs";
import path from "node:path";

export function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

export function collectAllScripts(cwd, allFiles, rootPkg, members) {
  const flat = { ...rootPkg?.scripts };
  const byName = {}, byDir = {}, all = {};
  const manifests = new Map(members.map(({ dir, pkg }) => [path.relative(cwd, dir).split(path.sep).join("/"), pkg]));
  for (const [dir, pkg] of manifests) {
    if (!pkg.scripts) continue;
    if (typeof pkg.name === "string" && pkg.name) byName[pkg.name] = pkg.scripts;
    if (dir) byName[dir] = pkg.scripts;
  }
  for (const file of allFiles) {
    if (!file.endsWith("/package.json")) continue;
    const dir = path.posix.dirname(file);
    const pkg = manifests.get(dir) ?? readJson(path.join(cwd, file));
    if (!pkg?.scripts) continue;
    byDir[normalizeWorkspaceKey(dir)] = pkg.scripts;
    Object.assign(all, pkg.scripts);
  }
  return { flat, byName, byDir, all: Object.assign(all, flat) };
}

/** Normalize a `--workspace`/`--filter` selector value for `byName` lookup. */
export function normalizeWorkspaceKey(sel) {
  return String(sel || "")
    .replace(/^\.\/+/, "")
    .replace(/\^?\.\.\.$/, "") // trailing `...` (pkg + deps) or `^...` (direct deps)
    .replace(/^\.\.\./, ""); //  leading `...` (pkg + dependents)
}

/** Detect whether the project declares prettier + eslint as dependencies, so we
 *  only scaffold Node edit-time hooks where they can actually run. Without this
 *  gate, a Python/Go/Rust Claude project would invoke undeclared prettier/eslint
 *  (via npx) on every Edit/Write. */
function hasNodeFormatters(packageJson) {
  const deps = { ...packageJson?.dependencies, ...packageJson?.devDependencies };
  return Boolean(deps?.prettier) && Boolean(deps?.eslint);
}

/** Resolve the npm workspace `packages` globs (array form or
 *  `{ packages: [...] }`) from a root manifest. Returns [] when the root is not
 *  a workspace root. */
function workspacePatterns(pkg) {
  const w = pkg?.workspaces;
  if (Array.isArray(w)) return w;
  if (w && Array.isArray(w.packages)) return w.packages;
  return [];
}

/** Expand brace alternatives in a workspace glob so `{packages,apps}/*` resolves
 *  to BOTH `packages/*` and `apps/*` instead of being treated as a literal
 *  directory named `{packages,apps}`. */
function expandBraces(pattern) {
  const s = String(pattern ?? "");
  const start = s.indexOf("{");
  if (start === -1) return [s];
  const end = s.indexOf("}", start);
  if (end === -1) return [s]; // unmatched brace: leave literal, do not drop it
  const prefix = s.slice(0, start);
  const body = s.slice(start + 1, end);
  const suffix = s.slice(end + 1);
  const out = [];
  for (const opt of body.split(",")) {
    for (const expanded of expandBraces(`${prefix}${opt}${suffix}`)) out.push(expanded);
  }
  return out;
}

/** Immediate subdirectories of `dir`, skipping node_modules/.git. */
function listChildDirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !["node_modules", ".git"].includes(e.name))
      .map((e) => path.join(dir, e.name));
  } catch {
    return [];
  }
}

/** `dir` itself plus every descendant directory (BFS), skipping node_modules/.git.
 *  Used to expand `**` in workspace globs. */
function listAllDirs(dir) {
  const out = [dir];
  for (let i = 0; i < out.length; i++) out.push(...listChildDirs(out[i]));
  return out;
}

/** Convert a single workspace-glob segment (no slash) into an anchored regex
 *  where a star matches any run of non-slash characters. Regex metacharacters
 *  are escaped first so literal dots and plus signs stay literal; only the star
 *  is special. This lets a partial-wildcard segment such as `*-app` match only
 *  members with that suffix, instead of every child of the parent directory. */
function globSegmentToRegex(seg) {
  const body = seg.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*");
  return new RegExp(`^${body}$`);
}

/** Resolve a workspace glob against `root` to the concrete member directories it
 *  matches. */
function resolveWorkspacePattern(root, pattern) {
  const segs = String(pattern ?? "").split("/").map((s) => s.trim()).filter(Boolean);
  let dirs = [root];
  for (const seg of segs) {
    const next = [];
    if (seg === "**") {
      for (const d of dirs) next.push(...listAllDirs(d));
    } else if (seg.includes("*")) {
      const segRe = globSegmentToRegex(seg);
      for (const d of dirs) {
        for (const child of listChildDirs(d)) {
          if (segRe.test(path.basename(child))) next.push(child);
        }
      }
    } else {
      for (const d of dirs) {
        const child = path.join(d, seg);
        try {
          if (fs.statSync(child).isDirectory()) next.push(child);
        } catch {
          /* segment doesn't exist */
        }
      }
    }
    dirs = next;
    if (dirs.length === 0) break;
  }
  return dirs;
}

/** Read the `packages` workspace globs from a root-level `pnpm-workspace.yaml`. */
function pnpmWorkspacePatterns(root) {
  let text;
  try {
    text = fs.readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8");
  } catch {
    return [];
  }
  const clean = (v) => v.replace(/#.*$/, "").trim().replace(/^["']|["']$/g, "");
  const patterns = [];
  // Inline form: `packages: ['a', 'b']` / `packages: [a, b]`.
  const inline = text.match(/^packages\s*:\s*\[([^\]]*)\]/m);
  if (inline) {
    for (const part of inline[1].split(",")) {
      const v = clean(part);
      if (v) patterns.push(v);
    }
    return patterns;
  }
  // Block form: `packages:` followed by indented `- glob` items.
  let inPackages = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, "");
    if (!inPackages) {
      if (/^packages\s*:\s*$/.test(line)) inPackages = true;
      continue;
    }
    const item = line.match(/^\s*-\s+(.+)$/);
    if (item) {
      const v = clean(item[1]);
      if (v) patterns.push(v);
    } else if (line.trim() !== "" && !line.trim().startsWith("#") && /^\S/.test(line)) {
      break; // a dedented key marks the end of the packages list
    }
  }
  return patterns;
}

/** Read the DECLARED workspace members under `root` as `{ dir, pkg }` pairs by
 *  resolving each workspace pattern (npm `workspaces` or pnpm-workspace.yaml,
 *  brace-expanded, literal/`*`/`**`/partial-wildcard) to its concrete directories. */
export function readDeclaredWorkspaceMembers(root, pkg) {
  const patterns = [...workspacePatterns(pkg), ...pnpmWorkspacePatterns(root)];
  const included = new Set();
  for (const pat of patterns) {
    const raw = String(pat).trim();
    const isNeg = raw.startsWith("!");
    const glob = isNeg ? raw.slice(1).trim() : raw;
    if (!glob) continue;
    for (const p of expandBraces(glob)) {
      const t = p.trim();
      if (!t) continue;
      for (const dir of resolveWorkspacePattern(root, t)) {
        if (isNeg) included.delete(dir);
        else included.add(dir);
      }
    }
  }
  const members = [];
  for (const dir of included) {
    const memberPkg = readJson(path.join(dir, "package.json"));
    if (memberPkg) members.push({ dir, pkg: memberPkg });
  }
  return members;
}

/** True when `cwd` is governed by Yarn Berry (v2+). */
function isYarnBerry(cwd, packageJson) {
  if (packageJson?.packageManager) {
    const m = String(packageJson.packageManager).match(/^yarn@(\d+)/);
    if (m && Number(m[1]) >= 2) return true;
  }
  let dir = cwd;
  while (true) {
    try {
      if (fs.existsSync(path.join(dir, ".yarnrc.yml"))) return true;
    } catch {
      /* ignore fs errors */
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return false;
}

/** Hooks are scaffolded at the PRIMARY root (roots[0], where settings.json is
 *  written) and run the package-manager executor from there, so only formatters
 *  RESOLVABLE from that root count: its own manifest plus its npm workspace
 *  members. */
export function hasNodeFormattersAnywhere(primary, pkg, members) {
  if (hasNodeFormatters(pkg)) return true;
  if (!members.length) return false;
  const pm = detectPackageManager(primary, pkg);
  if (pm === "pnpm" || (pm === "yarn" && isYarnBerry(primary, pkg))) return false;
  const packages = [pkg, ...members.map(member => member.pkg)];
  return ["prettier", "eslint"].every(name =>
    packages.some(manifest => manifest?.dependencies?.[name] || manifest?.devDependencies?.[name]));
}

export function detectPackageManager(cwd, packageJson) {
  // Explicit packageManager field wins; otherwise infer from lockfile.
  if (packageJson && packageJson.packageManager) {
    const pm = String(packageJson.packageManager).split("@")[0].trim();
    if (pm === "npm" || pm === "pnpm" || pm === "yarn" || pm === "bun") return pm;
  }
  let dir = cwd;
  while (true) {
    if (dir !== cwd) {
      const ancestorPkg = readJson(path.join(dir, "package.json"));
      if (ancestorPkg && ancestorPkg.packageManager) {
        const pm = String(ancestorPkg.packageManager).split("@")[0].trim();
        if (pm === "npm" || pm === "pnpm" || pm === "yarn" || pm === "bun") return pm;
      }
    }
    try {
      if (fs.existsSync(path.join(dir, "package-lock.json"))) return "npm";
      if (fs.existsSync(path.join(dir, "pnpm-lock.yaml"))) return "pnpm";
      if (fs.existsSync(path.join(dir, "yarn.lock"))) return "yarn";
      if (fs.existsSync(path.join(dir, "bun.lockb")) || fs.existsSync(path.join(dir, "bun.lock"))) return "bun";
    } catch {
      /* ignore fs errors (e.g. permission) */
    }
    const parent = path.dirname(dir);
    if (parent === dir) break; // filesystem root reached
    dir = parent;
  }
  return "npm";
}
