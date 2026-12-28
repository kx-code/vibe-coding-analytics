import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { collectProjectTelemetry } from "../src/project-telemetry.js";
import { collectTelemetry } from "../src/telemetry.js";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vca-project-telemetry-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeSession(dir, name, rows) {
  const file = path.join(dir, name + ".jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n"));
  return file;
}

const empty = { sessions: 0, totalTokens: 0, toolCalls: 0, pollingCalls: 0, oversizedCalls: 0, oversizedKB: 0, skippedRollouts: 0,
  breakdownSessions: 0, uncachedInput: 0, cacheReads: 0, outputTokens: 0 };

test("Claude matches the longest actual cwd, ignores lossy folder collisions and excludes sidechains", async (t) => {
  const claudeDir = fixture(t);
  const message = {
    type: "assistant", message: {
      id: "private-message",
      usage: { input_tokens: 30, output_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5 },
      content: [{ type: "tool_use", name: "Bash", input: { command: "sleep 1" } }],
    },
  };
  writeSession(claudeDir, "Z--Fixtures-App-web/private-session", [
    null, { type: "user", cwd: "\\\\?\\Z:\\FIXTURES\\app\\web\\src", message: { content: "private-title" } },
    message, { ...message, message: { ...message.message, content: [] } },
    { isSidechain: true, usage: { input_tokens: 1000 } },
    { type: "user", message: { content: [{ type: "tool_result", content: "x".repeat(5200) }] } },
  ]);
  for (const name of ["subagents/a", "agent-123"]) {
    writeSession(claudeDir, "Z--Fixtures-App-web/" + name, [{ cwd: "Z:/fixtures/app/web" }, message]);
  }
  writeSession(claudeDir, "Z--Fixtures-App-web/other", [{ cwd: "Z:/fixtures/app-web" }, message]);
  writeSession(claudeDir, "Z--fixtures-app/parent", [{ cwd: "Z:/fixtures/app/web/../other", usage: { input_tokens: 2 } }]);
  writeSession(claudeDir, "Z--fixtures-app/unknown", [message]);
  writeSession(claudeDir, "Z--fixtures-other/unrelated", [message]);
  const old = writeSession(claudeDir, "Z--fixtures-app/old", [{ cwd: "Z:/fixtures/app" }, message]);
  fs.utimesSync(old, 0, 0);
  const future = writeSession(claudeDir, "Z--fixtures-app/future", [{ cwd: "Z:/fixtures/app" }, message]);
  fs.utimesSync(future, 0, new Date(Date.now() + 86400000));
  const result = await collectProjectTelemetry({
    roots: ["Z:\\Fixtures\\app\\", "z:/fixtures/app/web", "Z:/Fixtures/app/web"], source: "claude", claudeDir,
  });
  assert.deepEqual(result.sources, ["claude"]);
  assert.deepEqual(result.projects, [
    { ...empty, sessions: 1, totalTokens: 2 },
    { ...empty, sessions: 1, totalTokens: 145, toolCalls: 1, pollingCalls: 1, oversizedCalls: 1, oversizedKB: 5,
      breakdownSessions: 1, uncachedInput: 35, cacheReads: 100, outputTokens: 10 },
    empty,
  ]);
  assert.equal(result.notes.length, 1);
  assert.match(result.notes[0], /: 1$/);
  assert.doesNotMatch(JSON.stringify(result), /private|fixtures|bash|sleep|temp/i);
});

test("POSIX case, path boundaries and ambiguous encodings are resolved by cwd", async (t) => {
  const claudeDir = fixture(t);
  for (const [i, cwd] of ["/p/a-b", "/p/a/b", "/p/a/b/sub", "/p/A/b", "/p/a-b-2"].entries()) {
    writeSession(claudeDir, "-p-a-b/" + i, [{ cwd, usage: { input_tokens: 1 } }]);
  }
  const result = await collectProjectTelemetry({ roots: ["/p/a/b", "/p/a-b"], claudeDir, source: "claude" });
  assert.deepEqual(result.projects.map((p) => p.sessions), [2, 1]);
});

test("excluded roots block parent attribution while deeper active roots still own their sessions", async (t) => {
  const claudeDir = fixture(t);
  for (const [cwd, tokens] of [
    ["/team", 1], ["/team/retired", 2], ["/team/retired/app", 4], ["/team/retired-app", 8],
    ["/team/retired/live/src", 16], ["/team/blocked/app", 32],
  ]) {
    writeSession(claudeDir, cwd.replaceAll("/", "-") + "/" + tokens, [{ cwd, usage: { input_tokens: tokens } }]);
  }
  // An excluded root outside the active tree must not expand Claude's search scope.
  writeSession(claudeDir, "-outside/private", [{ noCwd: true }]);
  const options = { roots: ["/team", "/team/blocked", "/team/retired/live"], claudeDir, source: "claude" };
  assert.deepEqual((await collectProjectTelemetry(options)).projects.map((p) => p.totalTokens), [15, 32, 16]);
  const result = await collectProjectTelemetry({
    ...options, excludedRoots: ["/team/retired/", "/team/blocked/.", "/outside"],
  });
  assert.deepEqual(result.projects.map((p) => [p.sessions, p.totalTokens]), [[2, 9], [0, 0], [1, 16]]);
  assert.deepEqual(result.notes, []);
  await assert.rejects(collectProjectTelemetry({ ...options, excludedRoots: ["relative"] }), /absolute/);
});

test("Codex uses database totals even without rollouts, and excludes children with NULL roles", async (t) => {
  const sqlite = await import("node:sqlite").catch(() => null);
  if (!sqlite) return t.skip("node:sqlite unavailable");
  const dir = fixture(t);
  const rollout = writeSession(dir, "private-rollout", [
    ...[35, 80].map((input_tokens) => ({ type: "event_msg", payload: { type: "token_count",
      info: { total_token_usage: { input_tokens, cached_input_tokens: 30, output_tokens: 20 } } } })),
    { type: "response_item", payload: { type: "function_call", name: "write_stdin" } },
    { type: "response_item", payload: { type: "function_call_output", output: "x".repeat(5000) } },
  ]);
  const dbPath = path.join(dir, "private.db");
  const db = new sqlite.DatabaseSync(dbPath);
  const now = Math.floor(Date.now() / 1000);
  try {
    db.exec("CREATE TABLE threads (id, title, cwd, created_at, rollout_path, tokens_used, agent_role, source, agent_path)");
    const insert = db.prepare("INSERT INTO threads VALUES ('private-id', 'private-title', ?, ?, ?, ?, ?, ?, ?)");
    insert.run("C:/App", now, path.join(dir, "missing.jsonl"), 50, null, null, null);
    insert.run("\\\\?\\C:\\App\\Web\\foo", now, rollout, 100, "", "cli", "/root");
    insert.run("C:/App-copy", now, "", 1000, null, "cli", null);
    insert.run("C:/App", now - 864000, rollout, 1000, null, "cli", null);
    insert.run("C:/App", now + 864000, rollout, 1000, null, "cli", null);
    insert.run("C:/App", now, rollout, 1000, "review", null, null);
    insert.run("C:/App", now, rollout, 1000, null, '{"subagent":{"thread_spawn":{}}}', null);
    insert.run("C:/App", now, rollout, 1000, null, "thread:SubAgent", null);
    insert.run("C:/App", now, rollout, 1000, null, null, "/root/reviewer");
  } finally { db.close(); }
  const result = await collectProjectTelemetry({ roots: ["c:/app/web", "C:/App"], dbPath, source: "codex" });
  assert.deepEqual(result.projects, [
    { ...empty, sessions: 1, totalTokens: 100, toolCalls: 1, pollingCalls: 1, oversizedCalls: 1, oversizedKB: 5,
      breakdownSessions: 1, uncachedInput: 50, cacheReads: 30, outputTokens: 20 },
    { ...empty, sessions: 1, totalTokens: 50, skippedRollouts: 1 },
  ]);
  assert.deepEqual(result.sources, ["codex"]);
  assert.equal(result.notes.length, 1);
  assert.match(result.notes[0], /: 1$/);
  assert.doesNotMatch(JSON.stringify(result), /private|c:|temp|write_stdin/i);
  const filtered = await collectProjectTelemetry({
    roots: ["c:/app", "C:/App/Web/foo"], excludedRoots: ["C:\\APP", "c:/app/web"], dbPath, source: "codex",
  });
  assert.deepEqual(filtered.projects, [empty, result.projects[0]]);
  assert.deepEqual(filtered.notes, []);
  const options = { dbPath, source: "codex" };
  assert.equal((await collectTelemetry(options)).sessions, 3);
  assert.equal((await collectTelemetry({ ...options, includeSubagents: true })).sessions, 7);
});

test("No fallback to personal logs on a bad source, empty roots or unavailable stores", async (t) => {
  const dir = fixture(t);
  const dbPath = path.join(dir, "private.db");
  fs.writeFileSync(dbPath, "not sqlite");
  const options = { dbPath, claudeDir: path.join(dir, "private"), roots: ["/p/a"] };
  const result = await collectProjectTelemetry(options);
  assert.deepEqual(result.projects, [empty]);
  assert.deepEqual(result.sources, []);
  assert.equal(result.notes.length, 2);
  assert.doesNotMatch(JSON.stringify(result), /private|temp/i);
  assert.deepEqual(await collectProjectTelemetry({ roots: [] }), { projects: [], sources: [], notes: [] });
  await assert.rejects(collectProjectTelemetry({ roots: ["relative"] }), /absolute/);
  await assert.rejects(collectProjectTelemetry({ ...options, source: "other" }), /source/);
  await assert.rejects(collectProjectTelemetry({ ...options, days: -1 }), /days/);
});
