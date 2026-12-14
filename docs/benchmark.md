# Measuring audit cost

Run from the analyzer checkout with `TARGET` set to a fixed project directory.
Record Node and Git versions, target revision, submodule state and local edits.
Keep both CLI versions outside the target so their files cannot affect the scan.

```sh
baseline=$(mktemp -d)
git archive 5d734a2 | tar -x -C "$baseline"
cli=bin/vibe-coding-analytics.js
node "$baseline/$cli" scan --cwd "$TARGET" --format json > "$baseline/before.json"
node "$cli" scan --cwd "$TARGET" --format json > "$baseline/after.json"
node "$baseline/$cli" scan --cwd "$TARGET" > "$baseline/text"
node "$cli" scan --cwd "$TARGET" --format summary > "$baseline/summary"
npm run ci > "$baseline/ci"
CI=true npm run verify:fast > "$baseline/fast"
```

- **Cold process.** Alternate the two full JSON commands for 11 pairs. Time
  process start through exit, consume stdout, and compare median wall times.
  Review changed checks and compare file inventories before reporting speedups.
- **Repeated reads.** Cycle through `Tests`, `CI`, `Typecheck`, `Agent instructions`,
  `Architecture sensors`, `Reusable skills`, `Cross-session memory`, `Rule sensors`
  25 times. Time 200 separate `scan --area` calls, then 9 runs of `scan --session`
  including startup and shutdown. Wait for each JSON line before sending the
  next name. Compare each parsed reply to the corresponding baseline check.
  Report the median session total. Keep the target unchanged throughout.
- **Output tokens.** Count each saved file separately, including newlines, with
  `tiktoken.get_encoding("o200k_base").encode_ordinary(text)`. Summary omits
  inventory and passing checks. Compare CI logs only for successful full runs.
  These counts exclude prompts, reasoning and other model traffic.
- **Size.** Run `wc -lc bin/*.js src/*.js scripts/*.js test/*.js` in each
  checkout. Include new modules, test fixtures and validators.

Remove the temporary baseline directory when finished. Full reports may
contain private paths and package scripts.
