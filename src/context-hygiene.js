import fs from "node:fs";
import path from "node:path";

const OVERSIZED_DOC_BYTES = 50 * 1024;
const BLOATED_INSTRUCTION_LINES = 250;
const DOC_SPRAWL_THRESHOLD = 150;

function isArchivedPath(rel) {
  return /(?:^|\/)archive\//i.test(rel);
}

/**
 * Audit context hygiene & progressive disclosure:
 * - Large active Markdown docs (>50KB) without a TOC.md index
 * - Bloated root instruction files (AGENTS.md / CLAUDE.md > 250 lines)
 * - Doc sprawl (>150 active docs/*.md without archive/ + .rgignore)
 */
export function analyzeContextHygiene(cwd, allFiles) {
  const fileList = [...allFiles];
  const hasRgignore = fileList.some((f) => f === ".rgignore" || f.endsWith("/.rgignore"));
  const hasArchive = fileList.some((f) => /^docs\/archive\//i.test(f));
  const tocFiles = fileList.filter((f) => /(?:^|\/)toc\.md$/i.test(f));
  const tocCorpus = tocFiles.map((f) => {
    try { return fs.readFileSync(path.join(cwd, f), "utf8"); } catch { return ""; }
  }).join("\n");
  const hasToc = tocFiles.length > 0;

  const oversizedDocs = [];
  const bloatedInstructions = [];
  let activeDocsCount = 0;

  for (const rel of fileList) {
    if (!rel.endsWith(".md")) continue;
    const abs = path.join(cwd, rel);
    let stat;
    try { stat = fs.statSync(abs); } catch { continue; }
    if (!stat.isFile()) continue;

    if (rel === "AGENTS.md" || rel === "CLAUDE.md") {
      try {
        const lines = fs.readFileSync(abs, "utf8").split(/\r?\n/).length;
        if (lines > BLOATED_INSTRUCTION_LINES) {
          bloatedInstructions.push({ file: rel, lines });
        }
      } catch {
        // ignore unreadable instruction files
      }
    }

    if (isArchivedPath(rel)) continue;
    if (rel.startsWith("docs/")) activeDocsCount += 1;
    if (stat.size > OVERSIZED_DOC_BYTES && !tocCorpus.includes(path.basename(rel))) {
      oversizedDocs.push({ file: rel, kb: Math.round(stat.size / 1024) });
    }
  }

  const issues = [];
  if (bloatedInstructions.length) {
    const list = bloatedInstructions.map((b) => `${b.file} (${b.lines} lines)`).join(", ");
    issues.push(`Keep root instructions concise (<=250 lines) and move details to linked docs/skills: ${list}`);
  }
  if (oversizedDocs.length) {
    const top = oversizedDocs.sort((a, b) => b.kb - a.kb).slice(0, 3).map((d) => `${d.file} (${d.kb}KB)`).join(", ");
    issues.push(`Add a TOC.md index for narrow-read lookup of >50KB docs: ${top}`);
  }
  if (activeDocsCount > DOC_SPRAWL_THRESHOLD && (!hasArchive || !hasRgignore)) {
    const missing = [!hasArchive && "docs/archive/ monthly archiving", !hasRgignore && ".rgignore"].filter(Boolean).join(" + ");
    issues.push(`Found ${activeDocsCount} active docs/*.md; add ${missing} so routine search stays fast and low-noise`);
  }

  return {
    ok: issues.length === 0,
    oversizedDocs,
    bloatedInstructions,
    activeDocsCount,
    hasRgignore,
    hasArchive,
    hasToc,
    issues,
    action: issues.length
      ? `${issues.join("; ")}.`
      : "Keep root instructions concise, index >50KB docs with TOC.md, and archive old dated docs behind .rgignore.",
  };
}

/** Recognize non-Claude equivalent danger-command guards (git hooks, pi extensions, Codex rules). */
export function detectMultiHostDangerGuard(cwd, allFiles) {
  const GATE_CONTENT_RE = /(?:rm\s+-rf|reset\s+--hard|push\s+-f|push\s+--force|DROP\s+TABLE|containsGitPush|harness-gate|verify-stamp|block.*push|reject.*push|permissions\.deny)/i;
  const mechanisms = [];
  for (const f of allFiles) {
    const isCandidate =
      /^\.pi\/extensions\/.*(?:gate|guard)/i.test(f) ||
      /^(?:\.husky|\.githooks)\/pre-push$/i.test(f) ||
      /^scripts\/(?:install-pre-push|harness-gate)\.[cm]?js$/i.test(f) ||
      /^\.codex\/rules/i.test(f);
    if (!isCandidate) continue;
    try {
      const content = fs.readFileSync(path.join(cwd, f), "utf8");
      if (GATE_CONTENT_RE.test(content)) mechanisms.push(f);
    } catch {
      // ignore unreadable candidate gate files
    }
  }
  return { present: mechanisms.length > 0, mechanisms: [...new Set(mechanisms)] };
}

/** Check whether ESLint config enforces import-direction boundaries (zero-dependency architecture guard). */
export function detectImportBoundarySensor(cwd, allFiles) {
  const eslintFiles = [...allFiles].filter((f) => /(?:^|\/)(?:eslint\.config\.[cm]?[jt]s|\.eslintrc(?:\.(?:json|js|cjs|yml|yaml))?)$/i.test(f));
  if (!eslintFiles.length) return { hasEslint: false, hasBoundaryRule: false };
  const BOUNDARY_RE = /no-restricted-imports|import\/no-restricted-paths|boundaries\/element-types/;
  for (const rel of eslintFiles) {
    try {
      const text = fs.readFileSync(path.join(cwd, rel), "utf8");
      if (BOUNDARY_RE.test(text)) return { hasEslint: true, hasBoundaryRule: true };
    } catch {
      // ignore unreadable eslint configs
    }
  }
  return { hasEslint: true, hasBoundaryRule: false };
}
