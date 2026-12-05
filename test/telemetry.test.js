import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  analyzeClaudeSession,
  analyzeCodexRollout,
  buildTelemetryRecommendations,
  collectTelemetry,
  formatTelemetryReport,
  sanitizeTitle,
} from "../src/telemetry.js";

test("analyzeCodexRollout counts polling calls and >4KB tool outputs", () => {
  const lines = [
    JSON.stringify({ type: "response_item", payload: { type: "function_call", name: "exec_command", call_id: "c1", arguments: '{"cmd":"npm test"}' } }),
    JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: "x".repeat(5000) } }),
    JSON.stringify({ type: "response_item", payload: { type: "function_call", name: "write_stdin", call_id: "c2", arguments: "{}" } }),
    JSON.stringify({ type: "response_item", payload: { type: "function_call", name: "exec_command", call_id: "c3", arguments: '{"cmd":"sleep 5"}' } }),
    "corrupt-line",
  ].join("\n");

  const res = analyzeCodexRollout(lines);
  assert.equal(res.toolCalls, 3);
  assert.equal(res.pollingCalls, 2);
  assert.equal(res.oversizedCalls, 1);
  assert.equal(res.oversizedByTool.exec_command, 1);
});

test("analyzeClaudeSession parses tokens, polling, and >4KB tool_result blocks", () => {
  const lines = [
    JSON.stringify({ type: "user", message: { content: "Audit this repo\nmore details" } }),
    JSON.stringify({
      type: "assistant",
      message: {
        usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 5000 },
        content: [
          { type: "tool_use", id: "u1", name: "Bash", input: { command: "sleep 10" } },
          { type: "tool_use", id: "u2", name: "Read", input: { file_path: "a.md" } },
        ],
      },
    }),
    JSON.stringify({
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "u2", content: "y".repeat(6000) },
        ],
      },
    }),
  ].join("\n");

  const res = analyzeClaudeSession(lines);
  assert.equal(res.tokens, 6200);
  assert.equal(res.toolCalls, 2);
  assert.equal(res.pollingCalls, 1);
  assert.equal(res.oversizedCalls, 1);
  assert.equal(res.oversizedByTool.Read, 1);
  assert.equal(res.title, "Audit this repo");
});

test("collectTelemetry aggregates Claude JSONL sessions and emits actionable recommendations", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vca-telemetry-"));
  const projDir = path.join(dir, "my-app");
  fs.mkdirSync(projDir, { recursive: true });
  try {
    const sessionFile = path.join(projDir, "sess-1.jsonl");
    const lines = [
      JSON.stringify({ type: "user", message: { content: "Fix flaky tests" } }),
      JSON.stringify({
        type: "assistant",
        message: {
          usage: { input_tokens: 6_000_000, output_tokens: 100_000 },
          content: Array.from({ length: 12 }, (_, i) => ({
            type: "tool_use",
            id: `t${i}`,
            name: "Bash",
            input: { command: "sleep 1" },
          })),
        },
      }),
      JSON.stringify({
        type: "user",
        message: {
          content: Array.from({ length: 4 }, (_, i) => ({
            type: "tool_result",
            tool_use_id: `t${i}`,
            content: "z".repeat(5000),
          })),
        },
      }),
    ].join("\n");
    fs.writeFileSync(sessionFile, lines);

    const report = await collectTelemetry({
      source: "claude",
      days: 7,
      cwdFilter: "my-app",
      claudeDir: dir,
    });
    assert.equal(report.sessions, 1);
    assert.equal(report.pollingCalls, 12);
    assert.equal(report.oversizedCalls, 4);
    assert.deepEqual(
      report.recommendations.map((r) => r.signal).sort(),
      ["high-session-tokens", "oversized-tool-output", "polling-waste"],
    );
    const formatted = formatTelemetryReport(report);
    assert.match(formatted, /Harness Telemetry/);
    assert.match(formatted, /polling-waste/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildTelemetryRecommendations returns empty for zero sessions", () => {
  assert.deepEqual(buildTelemetryRecommendations({ sessions: 0, pollingCalls: 0, toolCalls: 0, oversizedCalls: 0, avgTokens: 0 }), []);
});

test("collectTelemetry rejects invalid --source and matches encoded Claude project dirs", async () => {
  await assert.rejects(() => collectTelemetry({ source: "invalid" }), /Invalid --source/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vca-claude-path-"));
  const projDir = path.join(dir, "D--Workspace-Case-demo-repo");
  fs.mkdirSync(projDir, { recursive: true });
  try {
    fs.writeFileSync(
      path.join(projDir, "s1.jsonl"),
      JSON.stringify({ type: "user", message: { content: "Alert\tfor alice@example.com\nsecond line" } }),
    );
    const report = await collectTelemetry({
      source: "claude",
      days: 7,
      cwdFilter: "D:\\Workspace\\Case\\demo-repo",
      claudeDir: dir,
    });
    assert.equal(report.sessions, 1);
    assert.equal(report.topSessions[0].title, "Alert for [email]");
    assert.equal(sanitizeTitle("a\tb\u0007c"), "a b c");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
