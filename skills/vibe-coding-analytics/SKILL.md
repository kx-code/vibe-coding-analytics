---
name: vibe-coding-analytics
description: Audit, initialize or evolve an AI coding harness. Use for agent instructions, project memory, validation, CI, reviewers, skills, slash commands and recurring improvement loops across Codex, Claude Code, Cursor, Kiro and Copilot.
---

# Vibe Coding Analytics

## Find the relevant context

Check repository instructions and git status. Open known files and tests directly.
For an unfamiliar area, use the project index, `rg -m 20` or the project's
`doc:query` script. Read only the relevant contract, workflow and decision.
Skip unchanged material in the same session. Keep temporary status separate
from durable rules. Never copy another project's business rules or secrets.

## Choose the requested operation

- **Compare projects** with `vca portfolio --cwd <folder> --format brief`
  or `--projects <private-list>`. Static signals need verification. Keep
  project lists, snapshots, imported business metrics and reports private.
  Only include `--telemetry` for an authorized review. Compare token totals
  over the same time window and check coverage before drawing conclusions.
- **Audit** with `vca scan --format summary` (`analytics` is an alias).
  Inspect a gap with `vca scan --area "Tests"`, substituting its exact name.
  For several checks, send one name per line to `vca scan --session`.
  Send `refresh` after edits. The session otherwise keeps the same snapshot.
  Reserve `--format json` for inventory requests. It includes paths and scripts.
  Verify important findings against actual files. Scores and links are hints.
- **Initialize** with `vca init`. Preview proposed files and name the changes
  before editing. Use `--write` only when the user requests changes.
  Keep `AGENTS.md` concise. Put workflows and review criteria in `.ai/`,
  decisions in `docs/decisions/` and recurring issues in `docs/knowledge-base/`.
  Keep native adapters thin. Confirm generated commands work in this project.
- **Evolve** with `vca evolve`. Inspect recent fixes, repeated corrections,
  review feedback and failed checks. Use `--ci-failures` for CI history when
  appropriate. For `/loop 30m /evolve`, select at most three changes per pass.
  Turn bugs into regression tests, repeated commands into scripts, recurring
  procedures into skills and recurring review risks into reviewer checks.
  Link each lesson to a test or task report. Recheck the original failure.

## Verify and report

For mature repositories, check document size, TOC coverage and import
boundaries. The detailed `vca telemetry` report can include session IDs and titles.
Keep logs private. Address polling loops and oversized successful tool output.

Use affected tests or `verify:fast` for quick feedback. Run full validation
for unknown scope and in CI. Check that CI actually exercises the relevant
tests, lint, types, architecture and build. Flag unguarded production access,
missing post-deploy checks, absent monitoring and rules without enforcement.
For high-risk work, independently review evidence for the exact commit and
tree. Invalidate stale evidence after edits.

For audits, report maturity, observed gaps, priorities and required decisions.
For changes, list the assets changed, tests run, residual risks and any
unverified assumptions. Never present a simulated check as executed.
