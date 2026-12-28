# vibe-coding-analytics

[![npm version][npm-version-img]][npm-link]
[![npm downloads][npm-downloads-img]][npm-link]
[![CI][ci-img]][ci-link]
[![License: MIT][license-img]][license-link]
[![Node][node-img]][npm-link]
[![GitHub stars][stars-img]][repo-link]

> Initialize, audit, and evolve project harnesses for modern AI coding agents.

`vibe-coding-analytics` treats vibe coding as an engineering loop — clear
instructions, scoped memory, repeatable checks, reviewer roles, reusable
skills, and recurring improvement. It ships as a single npm package with a
zero-config CLI and native adapters for Codex, Claude Code, Cursor, Kiro, and
GitHub Copilot.

## ✨ Features

- **Audit** a project for AI coding readiness across agents, memory, skills,
  tests, CI, and deploy hooks.
- **Compare** multiple local projects with `portfolio`. Inspect validation,
  design, accessibility, safety and performance markers alongside optional
  session aggregates, dated check results and ordered user funnels.
- **Scaffold** baseline harness files (`AGENTS.md`, `.ai/workflows`,
  `.ai/reviewers`, knowledge base, ADR decision log, CI, validator script, and
  native adapters for Codex, Claude Code, Cursor, Kiro, and Copilot).
- **Evolve** a concrete improvement plan: maps detected analytics gaps to
  promotion targets (tests, validators, CI, skills, rules) and surfaces recent
  git fix hotspots as regression-test candidates.
- **Monorepo-aware** — git submodules, npm workspaces, polyglot stacks, and
  fractal per-directory docs are detected automatically.
- **Read-only by default** — every command is safe to dry-run; pass `--write`
  to materialize changes.

## 📦 Installation

Run without installing:

```bash
npx vibe-coding-analytics analytics
```

Or install globally:

```bash
npm install -g vibe-coding-analytics
```

Requires Node.js `>= 18`.

## 🚀 Usage

```bash
# One-off, no install
npx vibe-coding-analytics scan            # audit (alias: analytics)
npx vibe-coding-analytics init --write    # scaffold missing harness files
npx vibe-coding-analytics evolve --write  # evolve harness from recent fixes
```

`vca` is also exposed as a CLI alias. With `npx`, use `--package` so npm
installs the `vibe-coding-analytics` package and then runs its `vca` binary:

```bash
npx --package vibe-coding-analytics vca scan
```

With a global install:

```bash
vibe-coding-analytics scan
vibe-coding-analytics init --write
vibe-coding-analytics evolve --write

# or the short alias
vca scan
vca init --write
vca evolve --write
```

Commands are read-only by default. Add `--write` to create missing harness
files.

> The npm package and CLI are the same package — there is no separate CLI
> package to publish or install.

## Commands

| Command | Purpose |
| --- | --- |
| `scan` | Audit the current project for AI coding readiness (`analytics` is an alias). |
| `portfolio` | Find project roots or read a private list and report static evidence, gaps and next checks. Supports text, brief JSON, full JSON and offline HTML. |
| `init` | Propose or create a minimum viable harness: `AGENTS.md`, `.ai/workflows`, `.ai/reviewers`, knowledge base, ADR decision log, CI, validator script, plus native adapters — only for the AI tools detected in the project (`--tools` to override). |
| `evolve` | Propose or create self-evolution loop files for repeated improvements; also backfills hooks + deny list when missing. |
| `telemetry` | Read-only analysis of local Codex (`~/.codex/state_5.sqlite` + rollouts) and Claude Code (`~/.claude/projects/**/*.jsonl`) sessions for token usage, polling/wait waste, >4KB tool outputs, and harness optimization recommendations. |

### Focused audits

Use `vca scan --format summary` for the score, applicable gaps and warning
codes. Run `vca scan --area "Tests"` for one check and its action. Both
perform the same read-only scan. `--format json` includes the entire file
inventory and package scripts, so review it before sharing.

For repeated questions about one revision, keep `vca scan --session` open.
Send one line per request. Each reply is a single JSON line.

```sh
printf 'summary\nTests\nAgent hooks\n' | vca scan --session
```

The first request scans the working directory. Subsequent requests reuse that
in-memory snapshot. Send `refresh` after edits to rescan and return the updated
summary. Close stdin to exit. There is no disk cache or file watcher. Use a
fresh scan or `refresh` before reporting verification results.

For local development, `npm run verify:fast` runs structural checks for
documentation-only edits. Code, templates, deletions, unknown scope and CI
fall back to `npm run ci`. CI records the validated commit and tree.

## Inspecting a portfolio

From a checkout, replace `vca` with `node bin/vibe-coding-analytics.js`.
Use a parent folder without its own project manifest for discovery.

```bash
vca portfolio --cwd ../projects --depth 3
vca portfolio --projects ../projects.local.json --format html > ../portfolio.html
vca portfolio --projects ../projects.local.json --telemetry --days 7 --format brief
vca scan --cwd ../projects/site --format brief
```

### Multiple devices and T3 projects

For T3, list the projects in each linked environment. Collect all pages,
exclude archived and deleted entries and the built-in scratch workspace,
then use the resulting workspace roots in one private list per device.
An unarchived project can be quiet. Report recent thread activity separately.
Add explicit T3 worktree folders as aliases only for their owning project.

```bash
# On each machine, using its own list and a unique output filename
vca portfolio --projects ../active.local.json --telemetry --days 7 --format json > ../laptop.json
# Once the resulting snapshots are together
vca portfolio --report laptop=../laptop.json --report desktop=../desktop.json --format html > ../team.html
```

Use one snapshot per device. Repeated `--report` merges only the saved
data, without running checks or opening session logs. It uses device labels
as filter groups. Same-named checkouts on different devices stay separate.
Confirm repository identity before reporting unique product counts. Usage
totals require the same UTC collection date, window length and available
telemetry for every source report. Compare source timestamps and coverage.
This merge runs locally. For an optional two-device refresh, use the exchange
below with a trusted transport.

### Refreshing two local dashboards

Keep paired reports, catalogs, temporary requests and receipts outside
version control. They can contain internal project names, usage totals and
business metrics. The npm package lists individual public files. When
adding a runtime file, update that list and inspect `npm pack --dry-run`.

Use a separate, private output directory on each device. Give each machine
its own approved project list with explicit names. The coordinator supplies
an activity JSON object with UTC `capturedAt` (ISO with milliseconds), `days`
set to 7, and `projects` rows containing `device`, `name`, `projectThreads`,
`activeWithin7d` and `latest` (UTC or null for zero threads). Only matching
names are inspected. New project names require local approval in that list.

#### Optional T3 discovery

For an automated refresh add `--discover` to **all three phases** below
and omit `--projects`. Keep the exchange directory private. Each machine
independently lists its own T3 projects, excluding the built-in scratch
workspace, archived/deleted entries, and private system folders. A quiet
project still belongs in the inventory. Use the same deterministic display
names on both sides. Only scan a local workspace root returned by T3.

* Start receives `{activity,localProjects}`. Each local entry has `id`,
  `name`, `title` and an absolute `path`. Activity can include explicit
  `deviceCounts` in coordinator/peer order, including zero, and positive
  `repositoryGroup` numbers on rows sharing the same canonical repository
  across the two devices. Never pair by title. Report each device's usage
  separately. The exchange includes project and device labels, activity
  timestamps, evidence filenames, usage totals and any imported goals,
  run evidence and funnel fields. Review these fields before pairing.
  The scheduled coordinator also supplies `peerInventory` using only each
  remote registration's `id`, sorted `ids`, display `name` and canonical
  `repo`. Only a capture-specific digest of this inventory enters the
  request. The peer checks it against its fresh local list, rejecting a
  replacement project even if the title and inventory count are unchanged.
* Reply takes `{request,localProjects}`, using the compressed start result
  as `request` and its **own** T3 inventory as `localProjects`. Finish takes
  the receipt. Compression is for size only. Use an authenticated channel.
* The local `projects.local.json` is reconciled by T3 ID. A legacy entry
  without an ID is adopted only by unambiguous directory match. Moved roots
  remain telemetry aliases when unclaimed. New projects infer their kind.
  Removed rows stay in `projects.inactive.local.json` for restoration.
  Both lists and the pending exchange contain private paths. Never send them.
  Catalogs publish with the corresponding report. Manual edits made during
  an exchange cause a retry instead of being overwritten.
  Separate nested projects are scan boundaries. Archived descendants and
  disputed aliases cannot contribute to a parent's session counts. Live
  primary roots take precedence over saved historical aliases.
* Staging and publishing share one local writer lock. A delayed request
  cannot evict a newer one. Finishing an exchange consumes only the pending
  request used to verify that receipt. After an interrupted exchange, start
  a fresh collection on both devices.
* The static mode below still rejects partial scans. A dynamic inventory
  with explicit device counts keeps unavailable or partial projects marked
  as such. Missing or inconsistent inventories still stop the exchange.

```bash
# Desktop, with fresh activity on stdin
node scripts/sync-portfolio.js start --local desktop --peer laptop --dir ./private --projects ./desktop.local.json --write < activity.json > request.json
# Laptop, with the request received through a private transport
node scripts/sync-portfolio.js reply --local laptop --peer desktop --dir ./private --projects ./laptop.local.json --write < request.json > receipt.json
# Desktop, with the receipt returned by the laptop
node scripts/sync-portfolio.js finish --local desktop --peer laptop --dir ./private --write < receipt.json
```

The helper itself writes only with `--write`. Shell redirection creates files
independently. Both collectors read local seven-day telemetry. Exchange only
the request and receipt. They contain aggregate counts, evidence filenames,
labels and imported goals, runs and funnels. Keep those fields free of
private text. Never exchange the local catalog, logs, or session identifiers.
Unchanged peer metadata is reused by checksum. A receipt binds the resulting
JSON and HTML to one collection. Use a trusted transport for authentication.

In static mode, unknown projects, incomplete scans, conflicting UTC dates, a missing peer
or activity older than 30 minutes stop publication. Each device stages its
files locally, with the HTML replaced last. If a receipt is lost, the laptop
can be one refresh ahead. Retry the whole exchange. No project code, test
suite or external analytics query runs during a refresh.

`portfolio` never executes project code. It stops at the first repository or
manifest in each branch. It skips nested worktree pointers, symlink entries,
hidden folders, dependencies and common build or archive folders. The default
depth is 3 (0–8). Discovery considers at most 5,000 directories. Project
inspection samples conventional source and check folders up to five levels
deep, capped at 600 directories per root. Large or malformed manifests and
read failures can give partial results. A missing marker means unknown.
Use `scan` for a deeper, single-repository harness review.

A private JSON list may mix directories and objects. Relative paths and
aliases resolve against the list file. Each path must have one owner. Keep
the list and exported reports outside shared repos. A report includes
project labels, evidence filenames and selected imported values.

```json
[
  "./tools",
  {
    "path": "./site",
    "name": "Website",
    "kind": "web",
    "group": "Active",
    "aliases": ["../worktrees/site"],
    "goal": "Complete a first export on a phone",
    "runs": [
      {"date": "2026-11-30", "check": "mobile smoke", "result": "pass", "evidence": "Build 17, export opened"}
    ],
    "funnel": {
      "source": "Example ordered funnel",
      "from": "2026-11-01",
      "to": "2026-11-30",
      "steps": [{"name": "Start", "users": 50}, {"name": "Export", "users": 20}]
    }
  }
]
```

- Only `path` is required. Set `kind` to `web`, `mobile`, `mixed`, `service`,
  `tool` or `unknown` to override a heuristic. `aliases` affect attribution only.
- Import only aggregate counts of users reaching successive steps in a
  closed, ordered funnel with the same cohort and dates. Independent event
  totals are unsuitable. Rates with zero denominators are unknown. Largest
  drop is an absolute user count. Check tracking and eligibility before
  inferring a cause. VCA never requests analytics credentials or refreshes
  these snapshots. Dated `runs` accept `pass` or `fail` with evidence. They
  describe historical checks, independent of current static markers.
- `withWorkflow` means a configuration was found. `withCI` means it contains
  a recognizable check command reference. Neither proves execution or success.
  Design files, accessibility libraries and performance tools indicate where
  to inspect. Verify real states, keyboard focus and same-device timings.
- `--telemetry` opts into local session aggregates. Choose `--source auto`,
  `codex` or `claude`. Codex requires a Node build with `node:sqlite`.
  The window selects whole sessions by Codex creation time or Claude file
  modification time. Sessions map to the longest matching directory boundary.
  Child agents are excluded by default. Unmatched sessions are omitted.
  Missing usage is unknown. Totals may include cache reads. Do not treat
  tokens as an invoice or all waits as waste. Review logs skipped above
  128 MiB each or 2 GiB per source. Codex database totals remain available
  without rollouts. Claude requires a readable session with a recorded cwd.
  The telemetry collector omits session IDs, prompts, titles, tool output
  and absolute roots from portfolio reports. Project labels and imported
  text are included as provided. They are not automatically redacted.
  `breakdownSessions` counts sessions with positive, reconciled token details.
  Only these contribute to `uncachedInput` (including Claude cache creation),
  `cacheReads` and `outputTokens`. For Codex the latest cumulative input
  already contains cache reads. For Claude repeated records with the same
  message ID contribute their largest usage once.
- `--format brief` keeps the single-project score, missing areas and warning
  codes. For a portfolio it returns totals and up to ten projects with
  matched sessions or imported evidence, ordered by reported tokens.

When developing VCA itself, `npm run test:brief` uses Node's dot reporter
for quick iteration. Keep `npm run ci` for final validation and full output.

## Compatibility Model

`vca init --write` uses a multi-entry, single-source model:

- `AGENTS.md` is the canonical durable-rule file for project facts, commands,
  and stable agent rules.
- `.ai/workflows/*` and `.ai/reviewers/*` are portable source material for
  reusable workflows and reviewer criteria.
- Tool-native files are intentionally thin adapters:
  - Codex reads `AGENTS.md`.
  - Claude Code reads `CLAUDE.md`, `.claude/commands/*`, and
    `.claude/settings*.json`.
  - Cursor reads `.cursor/rules/*.mdc`.
  - Kiro reads `.kiro/steering/*.md`.
  - GitHub Copilot reads `.github/copilot-instructions.md`.

The adapter files point back to `AGENTS.md` and `.ai/` instead of duplicating
long-lived rules, so a project can be opened with multiple AI CLIs or IDEs
without maintaining several copies of the same guidance.

### Tool Detection

Adapters are scaffolded **only for AI tools the project already uses**, so a
single-tool project is not littered with directories no tool reads:

- Claude Code — detected from `CLAUDE.md`, `.claude/settings*.json`,
  user-authored `.claude/agents|skills|commands|rules/`.
- Cursor — detected from any `.cursor/` config.
- Kiro — detected from any `.kiro/` config.
- GitHub Copilot — detected from `.github/copilot-instructions.md`.

A Claude-only project keeps `.claude/commands/` as its workflow home and skips
the `.ai/` layer entirely (no duplication); `.ai/` is written when two or more
tools are in use, or when Codex/other CLIs are the only readers. Force a
tool set with `--tools claude,cursor` or `--tools all`.

Adapters are intentionally plain files rather than symlinks: symlinks do not
survive a default Git checkout on Windows, while a thin pointer file keeps the
single-source behavior for every collaborator.

## Integrations

### Claude Code Slash Commands

The generated project templates support:

```text
/analytics
/init
/evolve
/steer
```

The `evolve` and `steer` commands are designed to pair with local loops:

```text
/loop 30m /evolve
/loop 30m /steer   # after each bug fix: add the smallest sensor that would have caught it
```

`.ai/workflows/ralph-loop.md` is an optional bounded autonomous-loop card for
tasks with machine-checkable acceptance (task card, round budget, hard stops,
universal no-go zones).

Use it to extract repeated user corrections, failed checks, review feedback,
and repeated command sequences into durable tests, validators, rules,
commands, skills, or reviewer agents.

### Codex Skill

This repository includes a distributable skill at:

```text
skills/vibe-coding-analytics/SKILL.md
```

The skill triggers when initializing a new project, auditing an existing
repository for AI coding readiness, adding agent rules, or improving a
project's vibe coding harness.

### Codex Plugin

The repository includes a Codex plugin manifest:

```text
.codex-plugin/plugin.json
```

It points Codex at the included skills directory and can be used as the base
for marketplace submission.

## What It Checks

- `AGENTS.md`, `CLAUDE.md`, Cursor rules, Kiro steering, and Copilot instructions
- Project memory such as PRDs, constraints, patterns, known issues, or fractal
  per-directory `CLAUDE.md`
- Reusable skills, slash commands, specialist reviewers (`.claude/agents/`,
  reviewer skills, or plugin agents)
- Tests, typecheck, lint, architecture validators, and CI
- Rule-to-sensor coverage: prose rules in `CLAUDE.md`/`AGENTS.md` backed by
  computational sensors (tests, lint, validators), not prose-only
- Harness doc link integrity: the generated validator checks that every local
  markdown link and heading anchor in the harness docs resolves, with no
  absolute local paths and nothing escaping the repository
- Steering loop: either numbered rules (`Rule N`) in `CLAUDE.md`/`AGENTS.md`,
  or 5+ numbered `D…`/`ADR-…` decision entries backed by a promotion policy or
  cross-document references. Requiring evidence of active use prevents a stale
  ADR directory, changelog, or release notes from creating false confidence.
  A third option is two
  distinct existing records linked from `process-lessons.md`, `lessons-learned.md`
  or `known-issues.md` under `docs/`. Link to test files or Markdown in
  `tasks/`, `assessments/` or `postmortems/`. Links indicate traceability
  only. A passing test or review still requires separate verification.
- Failure observability: monitoring, alerting, or error counters so critical-path
  failures surface instead of failing silently
- Deploy and post-deploy verification hooks
- Agent hooks: `PostToolUse` on `Edit|Write` running eslint + prettier
  (format-on-save + lint-on-edit at edit time), plus a `permissions.deny`
  list blocking irreversible commands (`rm -rf`, `git push -f`, `git reset --hard`,
  `curl | sh`, `psql -c 'DROP TABLE …'`, …). `vca init --write` scaffolds both for Claude Code projects;
  the deny list gains destructive-SQL entries (`psql *-c *DROP TABLE*`,
  `mysql *-e *TRUNCATE*`, …) on database projects — matched inside the client
  invocation, since the real command never starts with the bare keyword
- Cross-session memory: ADR decisions, agent memory, or a decisions log
- Self-evolution loops that promote repeated work into durable harness assets
- Minimum viable harness generation: project facts, validation command, CI,
  `.ai/workflows`, `.ai/reviewers`, knowledge base, decision memory,
  architecture validator, and native AI tool adapters
- Depth hints on passing checks (test-file / instruction-line / skill counts) so a stub is distinguishable from a mature project at the same score
- False-safety warnings when checks are partially present (tests without CI, agent rules without enforcement, no single validation command)

## Monorepo & Non-Standard Conventions

The analyzer is aware of common repository shapes and does not assume a flat
single-package Node project:

- **Git submodules** — when `.gitmodules` is present, every check runs against
  the root plus each submodule root, so tests, scripts, and harness files
  living one level down are still detected.
- **npm workspaces** — detected from the root `package.json` `workspaces`
  field.
- **Polyglot stacks** — `package.json` scripts are merged from every
  subpackage; Go (`go.mod`), Flutter (`pubspec.yaml`), and TypeScript
  (`tsconfig.json`) are recognized as typecheck signals; test files are
  detected by convention (`*_test.go`, `*_test.dart`, `*.test.{js,ts}`,
  `test_*.py`, …).
- **Fractal docs** — two or more `CLAUDE.md`/`AGENTS.md` files count as
  project memory, matching the per-directory documentation pattern.
- **Architecture sensors** — any `scripts/*validate*`, `*verify*`, `*check*`,
  or `*lint*` file counts, not just `scripts/validate-architecture`.

The report prints the detected `Project shape` and how many roots were
scanned.

## 🤝 Contributing

Contributions are welcome! Please open an
[issue](https://github.com/kx-code/vibe-coding-analytics/issues) or submit a
[pull request](https://github.com/kx-code/vibe-coding-analytics/pulls).

## 📄 License

[MIT](./LICENSE) © 2026 [kx-code](https://github.com/kx-code)

<!-- badge references -->
[npm-version-img]: https://img.shields.io/npm/v/vibe-coding-analytics.svg
[npm-downloads-img]: https://img.shields.io/npm/dm/vibe-coding-analytics.svg
[ci-img]: https://github.com/kx-code/vibe-coding-analytics/actions/workflows/release.yml/badge.svg
[license-img]: https://img.shields.io/badge/license-MIT-blue.svg
[node-img]: https://img.shields.io/node/v/vibe-coding-analytics.svg
[stars-img]: https://img.shields.io/github/stars/kx-code/vibe-coding-analytics.svg
[npm-link]: https://www.npmjs.com/package/vibe-coding-analytics
[ci-link]: https://github.com/kx-code/vibe-coding-analytics/actions/workflows/release.yml
[license-link]: ./LICENSE
[repo-link]: https://github.com/kx-code/vibe-coding-analytics
