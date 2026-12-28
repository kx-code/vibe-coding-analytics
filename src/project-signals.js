import fs from "node:fs";
import path from "node:path";

// Portfolio discovery stops at the first project boundary. A workspace and
// its member packages are one unit unless the user lists them separately.
const marker = /^(?:package\.json|pubspec\.yaml|go\.mod|Cargo\.toml|pyproject\.toml|requirements\.txt|settings\.gradle(?:\.kts)?|pom\.xml|composer\.json|.+\.sln|(?:docker-)?compose\.ya?ml|Dockerfile|project\.godot)$/i;
const skip = /^(?:\.|node_modules$|dist$|build$|vendor$|coverage$|target$|__pycache__$|venv$|out$|exports?$|backups?$|archives?$|worktrees?$|tmp$|artifacts?$|test-results$|playwright-report$|generated$)/i;
const compare = (a, b) => a.name.localeCompare(b.name, "en");
const list = (dir) => fs.readdirSync(dir, { withFileTypes: true }).sort(compare);
const projectDirectoryLimit = 600;

export function discoverProjects(cwd, depth, notes) {
  const result = [];
  const queue = [{ dir: cwd, level: 0 }];
  let unreadable = 0;
  for (let i = 0; i < queue.length && i < 5000; i++) {
    const { dir, level } = queue[i];
    let entries;
    try { entries = list(dir); } catch { unreadable++; continue; }
    const git = entries.find((e) => e.name === ".git");
    if (level && git && !git.isDirectory()) continue;
    if (git || entries.some((e) => e.isFile() && marker.test(e.name))) {
      result.push({ root: dir, name: path.relative(cwd, dir).split(path.sep).join("/") || path.basename(cwd), aliases: [] });
    } else if (level < depth) {
      for (const e of entries) {
        if (e.isDirectory() && !skip.test(e.name)) queue.push({ dir: path.join(dir, e.name), level: level + 1 });
      }
    }
  }
  if (unreadable) notes.push("Discovery skipped unreadable directories: " + unreadable);
  if (queue.length > 5000) notes.push("Discovery stopped at 5000 directories. Use a smaller root or an explicit list.");
  return result;
}

const rootDirs = /^(?:\.github|\.circleci|\.husky|\.githooks|\.maestro|\.storybook|app[s]?|packages|src|lib|web(?:_admin)?|flutter.*|server|frontend|backend|android|ios|workers?|test[s]?|__tests__|e2e|spec|cypress|scripts|tooling|tools|ci|benchmarks?|perf|docs|components|\.gitlab|services|.*-novel)$/i;
const types = {
  tests: /(?:^|\/)(?:[^/]+\.(?:test|spec)\.[cm]?[jt]sx?|[^/]+_test\.(?:go|py|dart)|test_[^/]+\.py|[^/]+Test\.(?:java|kt)|(?:tests?|__tests__|androidTest|e2e)\/.*\.(?:[jt]sx?|[cm]js|py|go|dart|java|kt|rb|rs))$/i,
  workflow: /^(?:\.github\/workflows\/[^/]+\.ya?ml|\.gitlab-ci\.ya?ml|\.circleci\/config\.yml|azure-pipelines\.yml|Jenkinsfile)$/,
  design: /(?:^|\/)(?:design(?:-system)?\.md|components\.json|tokens\.(?:css|json)|brand-spec\.md|[^/]+\.stories\.[jt]sx?)$/i,
  visual: /(?:^|\/)(?:[^/]*(?:visual|screenshot|snapshot)[-.][^/]*\.(?:[cm]?[jt]sx?|py)|backstop\.json|[^/]+-snapshots\/.*\.png)$/i,
  accessibility: /(?:^|\/)[^/]*(?:a11y|accessibility|axe-core)[^/]*\.(?:[cm]?[jt]sx?|py|ya?ml)$/i,
  measurement: /(?:^|\/)(?:analytics|telemetry|tracking|web-analytics|firebase_analytics|analytics_service|event-tracking)\.(?:[cm]?[jt]sx?|py|kt|dart|go|swift)$/i,
  performance: /(?:^|\/)(?:\.?lighthouserc[^/]*|[^/]*(?:\.bench\.|_bench\.|web-vitals|latency_check|perf-budget|benchmark|lighthouse)[^/]*\.(?:[cm]?[jt]sx?|py|go|json|ya?ml|kt))$/i,
  safety: /(?:^|\/)(?:\.github\/dependabot\.ya?ml|\.secretlintrc[^/]*|\.gitleaks\.toml|renovate\.json|\.githooks\/pre-push|\.husky\/pre-push|security\.md|\.github\/workflows\/[^/]*(?:security|codeql)[^/]*)$/i,
};
const clean = (name) => name.replace(/[\x00-\x1f\x7f]/g, "?");
const scriptSignals = {
  performance: /^(?:perf|bench|lighthouse|size-limit|check:size)(?::|$)/,
  measurement: /^(?:analytics:check|check:analytics|test:analytics)$/,
  visual: /^(?:test:visual|visual:test|ui:check|test:screenshots)$/,
  accessibility: /^(?:a11y|test:a11y|axe)(?::|$)/,
  safety: /^(?:audit|secretlint|security:check|check:secrets)$/,
};

function inspectPackage(pkg, root, signals, hints) {
  const scripts = Object.entries(pkg?.scripts ?? {}).filter(([, s]) =>
    typeof s === "string" && s.trim() && !/^(?:true|:|echo(?:\s|$)|exit\s+0$)/i.test(s.trim()));
  const names = new Set(scripts.map(([key]) => key));
  if (root) {
    const entry = ["ci", "validate", "verify", "check"].find((key) => names.has(key));
    if (entry) signals.validation = "package.json#" + entry;
    if (names.has("verify:fast") || names.has("test:affected")) signals.fast = names.has("verify:fast") ? "verify:fast" : "test:affected";
    for (const [key, pattern] of Object.entries(scriptSignals)) {
      const match = [...names].find((n) => pattern.test(n));
      if (match) signals[key] ??= "package.json#" + clean(match);
    }
  }
  const deps = new Set([...Object.keys(pkg?.dependencies ?? {}), ...Object.keys(pkg?.devDependencies ?? {})]);
  hints.web ||= [...deps].some((s) => /^(?:react-dom|next|astro|vue|nuxt|svelte|@angular\/core|@sveltejs\/kit)$/.test(s));
  hints.mobile ||= deps.has("react-native") || deps.has("expo");
  hints.tool ||= !!pkg?.bin;
  for (const [key, depsForKey] of Object.entries({
    measurement: ["@vercel/analytics", "posthog-js", "react-ga4", "@amplitude/analytics-browser"],
    accessibility: ["@axe-core/playwright", "axe-core", "jest-axe"],
    performance: ["web-vitals", "@lhci/cli", "size-limit", "lighthouse"],
    visual: ["@percy/cli", "chromatic", "backstopjs"],
  })) {
    const dep = depsForKey.find((d) => deps.has(d));
    if (dep) signals[key] ??= dep;
  }
}

const directoryKey = (dir) => process.platform === "win32" ? dir.toLowerCase() : dir;

// Inspect conventional source and check directories only. Never import
// project code, resolve dependencies, read env files or run package scripts.
export function inspectProject(root, kind, scanBoundaries = []) {
  const boundaries = new Set(scanBoundaries.map((dir) => directoryKey(path.resolve(dir))));
  const projectRoot = path.resolve(root);
  const signals = {};
  const hints = {};
  const queue = [""];
  let partial = false;
  let instructionBytes = 0;
  for (let i = 0; i < queue.length && i < projectDirectoryLimit; i++) {
    const rel = queue[i];
    const dir = path.join(projectRoot, rel);
    let entries;
    try { entries = list(dir); } catch {
      if (!rel) return { kind: kind ?? "unknown", unavailable: true };
      partial = true;
      continue;
    }
    // Exclude child roots before both recursion and sibling-based hints.
    // Only compare directory entries, so the current root remains eligible.
    if (boundaries.size) {
      entries = entries.filter((e) => !e.isDirectory() || !boundaries.has(directoryKey(path.join(dir, e.name))));
    }
    for (const e of entries) {
      const name = e.name;
      const file = rel ? rel + "/" + name : name;
      if (e.isDirectory()) {
        if (!rel ? rootDirs.test(name) : !skip.test(name) && !/^(?:assets|images|static|public|fixtures?|migrations?|i18n|locales?|archive|data)$/i.test(name)) {
          if (file.split("/").length <= 5 && !/^docs\//.test(file)) queue.push(file);
        }
        continue;
      }
      if (!e.isFile()) continue;
      const abs = path.join(root, file);
      if (file === "AGENTS.md" || file === "CLAUDE.md") {
        try { instructionBytes += fs.statSync(abs).size; } catch { partial = true; }
      }
      if (name === "package.json" || /^(Makefile|scripts\/validate\.py)$/.test(file)) {
        try {
          if (fs.statSync(abs).size > 512 * 1024) { partial = true; continue; }
          if (name === "package.json") {
            inspectPackage(JSON.parse(fs.readFileSync(abs, "utf8").replace(/^\uFEFF/, "")), !rel, signals, hints);
          } else if (file === "Makefile") {
            const target = fs.readFileSync(abs, "utf8").match(/^(ci|validate|verify|check)\s*:/m);
            if (target) signals.validation ??= "Makefile#" + target[1];
          } else signals.validation ??= file;
        } catch { partial = true; }
      }
      if (name === "__init__.py" || name === "conftest.py") continue;
      if (file === "verify_fast.py") signals.fast ??= file;
      if (/^(?:scripts\/test\.sh|Tests\/[^/]+\/run\.sh|Tests\/.*Tests?\.swift)$/.test(file)) signals.tests ??= clean(file);
      if (/^(?:scripts\/(?:verify|validate)\.sh)$/.test(file)) signals.validation ??= clean(file);
      if (/^(?:scripts|Tests)\/.*(?:benchmark|latency|perf)[^/]*\.(?:swift|sh)$/i.test(file)) signals.performance ??= clean(file);
      if (/^(?:Tests|scripts)\/.*(?:screenshot|visual)[^/]*\.(?:swift|sh)$/i.test(file)) signals.visual ??= clean(file);
      if (types.workflow.test(file) && !signals.ci) {
        try {
          if (fs.statSync(abs).size > 512 * 1024) { partial = true; continue; }
          // Retain only the filename. A command reference is still not a run result.
          const lines = fs.readFileSync(abs, "utf8").split(/\r?\n/);
          if (lines.some((line) => !/^\s*#/.test(line) &&
            /\b(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|check|lint|validate|verify|typecheck)|(?:npm|pnpm|yarn|bun)\s+run\s+ci|make\s+(?:test|ci|check|validate)|(?:go|cargo|flutter)\s+test|pytest|node\s+--test|gradlew\s+\S*(?:test|check)|scripts\/validate\.py)\b/i.test(line))) {
            signals.ci = clean(file);
          }
        } catch { partial = true; }
      }
      for (const [key, pattern] of Object.entries(types)) {
        if (!signals[key] && pattern.test(file)) signals[key] = clean(file);
      }
      hints.mobile ||= /^(?:.*\/)?(?:AndroidManifest\.xml|pubspec\.yaml|Podfile|.*\.xcodeproj\/project\.pbxproj)$/.test(file)
        || /^(?:settings\.gradle(?:\.kts)?)$/.test(file) && entries.some((x) => x.name === "app");
      hints.web ||= /(?:^|\/)(?:index\.html|astro\.config\.\w+|next\.config\.\w+)$/.test(file);
      hints.service ||= /(?:^|\/)(?:go\.mod|Dockerfile|server\.py|pom\.xml|wrangler\.jsonc?)$/.test(file);
    }
  }
  return {
    kind: kind ?? (hints.web && hints.mobile ? "mixed" : hints.mobile ? "mobile" : hints.web ? "web"
      : hints.tool ? "tool" : hints.service ? "service" : "unknown"),
    signals, instructionBytes, partial: partial || queue.length > projectDirectoryLimit,
  };
}

export function nextSteps(p) {
  if (p.unavailable) return ["Check the local project path before drawing conclusions."];
  const actions = [];
  if (p.runs?.some((r) => r.result === "fail")) actions.push("Reproduce the recorded failure on the current revision. Verify the fix before relying on the narrower passing checks.");
  const s = p.signals;
  const drop = p.funnel?.largestDrop;
  if (drop) actions.push("Check event order and user eligibility between " + drop.from + " and " + drop.to +
    " (" + drop.lost + " fewer users) before changing the flow.");
  if (!s.tests) actions.push("Reproduce one common failure and add a regression test. Confirm it fails on the old behavior.");
  if (!s.validation) actions.push(s.fast ? "Keep the fast local check for iteration and identify a separate full validation path."
    : "Expose a local validation entry for existing checks. Print a short success summary and preserve failure logs.");
  else if (!s.ci) actions.push("Check whether CI runs the same validation as the local entry. Record its result and revision.");
  if (p.usage?.oversizedCalls || p.instructionBytes > 16384)
    actions.push("Compare output size and tokens on the same accepted task. Read only relevant sections and keep full logs locally.");
  if (p.usage?.pollingCalls >= 10) actions.push("Separate necessary waits from repeated status checks. Prefer completion notifications where available.");
  if (["web", "mobile", "mixed"].includes(p.kind)) {
    if (!s.visual || !s.accessibility) actions.push("Review one core flow at compact and wide sizes, including empty, error, focus and large-text states. Save screenshots.");
    if (!p.funnel) actions.push("Define an activation event and a return or value event. Verify consent, deduplication and an ordered user funnel.");
    if (!s.performance) actions.push(p.kind === "mobile"
      ? "Compare cold start and frame timing on the same device and build type."
      : "Compare mobile and desktop p75 LCP, INP and CLS for the same route and period.");
  } else if (!s.performance) actions.push("Benchmark the same workload before and after. Record correctness, median time and range.");
  if (!s.safety) actions.push("Review minimum permissions for CI and release jobs. Keep production changes behind explicit approval.");
  if (!actions.length) actions.push("Repeat the critical path and its failure case. Attach the result, revision and performance delta.");
  return actions;
}
