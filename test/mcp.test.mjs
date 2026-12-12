import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { access } from "node:fs/promises";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ProgressNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { setTimeout as delay } from "node:timers/promises";
import { fixture, waitForMarker, assertExited } from "./helpers.mjs";

async function connect(t, configuration = {}, fixtureConfiguration = {}) {
  const { binary, directory } = await fixture(t, fixtureConfiguration);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve("dist/index.js")],
    env: {
      ...configuration,
      PATH: process.env.PATH,
      CLAUDE_BIN: binary,
      ANTHROPIC_API_KEY: "synthetic-forbidden-secret",
      SYNTHETIC_SECRET: "synthetic-forbidden-secret",
    },
    stderr: "pipe",
  });
  let diagnostics = "";
  transport.stderr.on("data", (chunk) => { diagnostics += chunk; });
  const client = new Client({ name: "synthetic-test-client", version: "1.0.0" });
  t.after(async () => {
    await client.close();
    assert.doesNotMatch(diagnostics, /synthetic-forbidden-secret|synthetic-sensitive/);
  });
  await client.connect(transport);
  return { client, transport, directory };
}

function evidence(model, effort, requestedModelMatch, requestedEffortMatched) {
  return {
    scope: "cli_applied_session", status: "verified",
    before: { model, effort }, after: { model, effort }, answerModelIds: [model],
    sessionCorrelated: true, requestedModelMatch, requestedEffortMatched,
    providerAttested: false, reasoningAllocationVerified: false,
  };
}

test("stdio MCP preserves a complete 200000-byte Unicode prompt and rejects oversized input", async t => {
  const { client, directory } = await connect(t);
  const { tools } = await client.listTools();
  assert.equal(tools.find(tool => tool.name === "ask_claude").inputSchema.properties.prompt.maxLength,
    2_000_000);
  const prompt = "한".repeat(66_666) + "ab";
  assert.equal(Buffer.byteLength(prompt, "utf8"), 200_000);
  const result = await client.callTool({ name: "ask_claude", arguments: {
    prompt, model: "opus", effort: "xhigh",
  } });
  assert.ok(!result.isError);
  assert.equal(result.content[0].text, prompt);
  assert.equal(result.structuredContent.answer, prompt);
  assert.equal(result.structuredContent.metadata.requestedModel, "opus");
  assert.equal(result.structuredContent.metadata.requestedEffort, "xhigh");
  assert.equal(result.structuredContent.metadata.settingsEvidence.status, "verified");
  // Trace would be created by the fixture only if an invalid prompt reached its process.
  const trace = resolve(directory, "must-not-exist");
  const request = { scenario: "inspect", trace, payload: "" };
  const overhead = Buffer.byteLength(JSON.stringify(request), "utf8");
  request.payload = "x".repeat(2_000_001 - overhead);
  const oversized = JSON.stringify(request);
  assert.equal(Buffer.byteLength(oversized, "utf8"), 2_000_001);
  const rejected = await client.callTool({ name: "ask_claude", arguments: { prompt: oversized } });
  assert.equal(rejected.isError, true);
  assert.equal(rejected.structuredContent, undefined);
  await assert.rejects(access(trace), { code: "ENOENT" });
  const next = await client.callTool({ name: "ask_claude", arguments: { prompt: "still usable" } });
  assert.equal(next.content[0].text, "still usable");
});

test("stdio MCP forwards 2000000-byte Unicode and escaped prompts without enlarging output", async t => {
  const { client } = await connect(t, {}, { digestPrompt: true });
  for (const prompt of ["한".repeat(666_666) + "ab", "\0".repeat(2_000_000)]) {
    assert.equal(Buffer.byteLength(prompt, "utf8"), 2_000_000);
    const result = await client.callTool({ name: "ask_claude", arguments: {
      prompt, model: "opus", effort: "xhigh",
    } });
    assert.ok(!result.isError);
    const expected = {
      promptBytes: 2_000_000,
      promptSha256: createHash("sha256").update(prompt, "utf8").digest("hex"),
    };
    assert.deepEqual(JSON.parse(result.content[0].text), expected);
    assert.deepEqual(JSON.parse(result.structuredContent.answer), expected);
    assert.equal(result.structuredContent.metadata.requestedModel, "opus");
    assert.equal(result.structuredContent.metadata.requestedEffort, "xhigh");
    assert.equal(result.structuredContent.metadata.settingsEvidence.status, "verified");
  }
});

test("stdio MCP rejects input frames over 16 MiB without executing the CLI", async t => {
  const { client, directory } = await connect(t);
  const trace = resolve(directory, "must-not-exist");
  const prompt = JSON.stringify({ scenario: "inspect", trace,
    payload: "x".repeat(16 * 1024 * 1024) });
  // An SDK transport error can drop the frame without closing the process;
  // keep the client's resulting timeout bounded instead of changing that behavior.
  await assert.rejects(client.callTool({ name: "ask_claude", arguments: { prompt } },
    undefined, { timeout: 3_000 }), error => [-32000, -32001].includes(error.code));
  await assert.rejects(access(trace), { code: "ENOENT" });
});

test("MCP error diagnostics distinguish parse failures from declared CLI failures without leaking bodies", async t => {
  const { client } = await connect(t);
  const cases = [
    { request: {scenario:"invalid"}, reason:"invalid_json", subtype:null },
    { request: {scenario:"invalid-utf8"}, reason:"invalid_utf8", subtype:null },
    { request: {scenario:"invalid-frame"}, reason:"invalid_frame", subtype:null },
    { request: {scenario:"empty"}, reason:"invalid_result_shape", subtype:null },
    ...["success", "error_during_execution", "error_max_turns", "error_max_budget_usd",
      "error_max_structured_output_retries"].map(subtype => ({
      request: {scenario:"result-frame", chunked:true, frame: {
        type:"result", subtype, is_error:true, errors:["synthetic-sensitive-error"],
        result:"synthetic-sensitive-partial-answer", session_id:"synthetic-sensitive-session",
        settings:{token:"synthetic-sensitive-token"},
      }}, reason:"cli_error_result", subtype,
    })),
    { request: {scenario:"result-frame", frame: {type:"result", subtype:"synthetic-sensitive-unknown",
      is_error:true, result:"synthetic-sensitive-result"}}, reason:"invalid_result_shape", subtype:null },
    { request: {scenario:"result-frame", frame: {type:"result", subtype:"error_max_turns",
      is_error:false}}, reason:"invalid_result_shape", subtype:null },
  ];
  for (const {request, reason, subtype} of cases) {
    const result = await client.callTool({ name:"ask_claude", arguments: {
      prompt:JSON.stringify(request), model:"opus", effort:"xhigh",
    } });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent, undefined);
    const diagnostics = JSON.parse(result.content[1].text.split("\n").slice(1).join("\n"));
    assert.equal(diagnostics.failureCategory, "invalid_result");
    assert.equal(diagnostics.failureReason, reason);
    assert.equal(diagnostics.cliResultSubtype, subtype);
    assert.equal(diagnostics.phase, "inference");
    assert.equal(diagnostics.cleanupStatus, "close_observed");
    assert.doesNotMatch(JSON.stringify(result), /synthetic-sensitive|effectiveModelVerified|effectiveEffortVerified/);
    if (subtype) assert.ok(result.content[0].text.startsWith(
      `Claude Code reported an unsuccessful result (${subtype}).\n`));
  }
  const success = await client.callTool({name:"ask_claude",arguments:{prompt:"still usable"}});
  assert.equal(success.content[0].text, "still usable");
  assert.equal(success.structuredContent.metadata.settingsEvidence.status, "verified");
  assert.doesNotMatch(JSON.stringify(success), /failureReason|cliResultSubtype/);
});

const progressPattern = /^phase=(initialize|settings_before|inference|settings_after|closing) elapsedMs=\d+ responseEvents=\d+ lastResponseAgeMs=(\d+|none_observed) retryEvents=\d+$/;

test("MCP projects safe error observations and unavailable states without assessments", async t => {
  const { client } = await connect(t);
  const cases = [
    { category: "rate_limit", status: 429, expectedCategory: "rate_limit",
      categoryState: "reported", expectedStatus: 429, statusState: "reported", chunked: true },
    { category: "authentication_failed", status: 401, expectedCategory: "authentication_failed",
      categoryState: "reported", expectedStatus: 401, statusState: "reported" },
    { category: "synthetic-sensitive-category", status: { token: "synthetic-sensitive" },
      expectedCategory: null, categoryState: "unrecognized", expectedStatus: null, statusState: "invalid" },
    { category: "billing_error", status: null, parent: "synthetic-sensitive-auxiliary",
      expectedCategory: null, categoryState: "not_observed", expectedStatus: null, statusState: "explicit_null" },
  ];
  await Promise.all(cases.map(async item => {
    const result = await client.callTool({ name: "ask_claude", arguments: {
      model: "opus", effort: "xhigh", prompt: JSON.stringify({ scenario: "progress",
        chunked: item.chunked, frames: [
          { type: "assistant", parent_tool_use_id: item.parent ?? null, error: item.category,
            message: { role: "assistant", model: "<synthetic>",
              content: [{ type: "text", text: "synthetic-sensitive-error-body" }] } },
          { type: "result", subtype: "success", is_error: true, api_error_status: item.status,
            result: "synthetic-sensitive-result", request_id: "synthetic-sensitive-request" },
        ] }),
    } });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent, undefined);
    const d = JSON.parse(result.content[1].text.split("\n").slice(1).join("\n"));
    assert.equal(d.cliApiErrorStatus, item.expectedStatus);
    assert.equal(d.cliApiErrorStatusState, item.statusState);
    assert.equal(d.cliPrecedingAssistantError, item.expectedCategory);
    assert.equal(d.cliPrecedingAssistantErrorState, item.categoryState);
    assert.equal(d.failureReason, "cli_error_result");
    assert.equal(d.cleanupStatus, "close_observed");
    assert.doesNotMatch(JSON.stringify(result),
      /synthetic-sensitive|<synthetic>|effectiveModelVerified|effectiveEffortVerified|session_id|request_id/);
    if (item.expectedCategory) assert.match(result.content[0].text,
      new RegExp(`cliPrecedingAssistantError=${item.expectedCategory}`));
  }));
  const success = await client.callTool({ name: "ask_claude", arguments: { prompt: "usable" } });
  assert.equal(success.content[0].text, "usable");
  assert.equal(success.structuredContent.metadata.settingsEvidence.status, "verified");
  assert.doesNotMatch(JSON.stringify(success), /cliApiError|cliPreceding/);
});

test("SDK onprogress receives safe live observations before a verified answer", async t => {
  const { client } = await connect(t, {}, { afterDelayMs: 1300 });
  const updates = [];
  let complete = false;
  const result = await client.callTool({ name: "ask_claude", arguments: {
    prompt: JSON.stringify({ scenario: "progress", delayMs: 1300, chunked: true, frames: [
      { type: "system", subtype: "api_retry", attempt: 1, max_retries: 2,
        retry_delay_ms: 100, error_status: 529, error: "synthetic-sensitive-error" },
      { type: "system", subtype: "api_retry", attempt: 2, max_retries: 2,
        retry_delay_ms: 100, error_status: null, no_response: { secret: "synthetic-sensitive" } },
      { type: "system", subtype: "api_retry", attempt: "synthetic-sensitive-invalid" },
      { type: "unknown", text: "synthetic-sensitive-unknown" },
      { type: "stream_event", event: { delta: { text: "synthetic-sensitive-delta" } } },
    ] }), model: "opus", effort: "high",
  } }, undefined, { onprogress: value => {
    assert.equal(complete, false);
    updates.push({ ...value, receivedAt: performance.now() });
  } });
  complete = true;
  assert.ok(!result.isError);
  assert.equal(result.content[0].text, "progress answer");
  assert.equal(result.structuredContent.metadata.settingsEvidence.status, "verified");
  assert.ok(updates.length >= 3);
  for (const [i, update] of updates.entries()) {
    assert.equal(update.total, undefined);
    assert.match(update.message, progressPattern);
    assert.doesNotMatch(update.message, /synthetic-sensitive|stalled|thinking|secret/);
    if (i > 0) {
      assert.ok(update.progress > updates[i - 1].progress);
      assert.ok(update.receivedAt - updates[i - 1].receivedAt >= 950);
    }
  }
  assert.ok(updates.some(value => /phase=inference .*responseEvents=0 .*retryEvents=2$/.test(value.message)));
  assert.ok(updates.some(value => /phase=settings_after .*responseEvents=2 .*lastResponseAgeMs=\d+ retryEvents=2$/.test(value.message)));
  const count = updates.length;
  await delay(1100);
  assert.equal(updates.length, count);
});

test("zero and empty-string tokens stay isolated while an absent token sends none", async t => {
  const { client } = await connect(t, { CLAUDE_TIMEOUT_MS: "1200000" });
  const notifications = [];
  client.setNotificationHandler(ProgressNotificationSchema,
    notification => { notifications.push(notification.params); });
  const results = await Promise.all([0, "", undefined].map(token => client.callTool({
    name: "ask_claude", arguments: { prompt: JSON.stringify({ scenario: "progress", delayMs: 1200 }) },
    ...(token === undefined ? {} : { _meta: { progressToken: token } }),
  }, undefined, { timeout: 10000 })));
  assert.ok(results.every(result => !result.isError));
  for (const token of [0, ""]) {
    const selected = notifications.filter(value => value.progressToken === token);
    assert.ok(selected.length >= 2);
    assert.equal(selected[0].progress, 1);
    assert.ok(selected.every(value => progressPattern.test(value.message)));
    assert.ok(selected.slice(1).every((value, i) => value.progress > selected[i].progress));
  }
  assert.ok(notifications.every(value => value.progressToken === 0 || value.progressToken === ""));
  const count = notifications.length;
  await delay(1100);
  assert.equal(notifications.length, count);
});

test("silent inference emits a timing tick without changing the absolute timeout", async t => {
  const { client } = await connect(t, { CLAUDE_TIMEOUT_MS: "10500" });
  const updates = [];
  const result = await client.callTool({ name: "ask_claude", arguments: {
    prompt: JSON.stringify({ scenario: "progress", hang: true }),
  } }, undefined, { timeout: 15000, onprogress: value => { updates.push(value); } });
  assert.equal(result.isError, true);
  const diagnostics = JSON.parse(result.content[1].text.split("\n").slice(1).join("\n"));
  assert.equal(diagnostics.timeoutMs, 10500);
  assert.ok(diagnostics.elapsedMs >= 10500 && diagnostics.elapsedMs < 11500);
  assert.equal(diagnostics.responseEventCount, 0);
  assert.equal(diagnostics.lastResponseEventAgeMs, null);
  assert.equal(diagnostics.retryEventCount, 0);
  assert.ok(updates.some(value => /elapsedMs=10\d{3} responseEvents=0 lastResponseAgeMs=none_observed/.test(value.message)));
  assert.doesNotMatch(JSON.stringify(updates), /stalled|thinking|synthetic-sensitive/);
  const count = updates.length;
  await delay(1100);
  assert.equal(updates.length, count);
});

test("MCP cancellation stops notifications and leaves the connection usable", async t => {
  const { client, directory } = await connect(t);
  const controller = new AbortController();
  const updates = [];
  const marker = resolve(directory, "ready");
  const request = client.callTool({ name: "ask_claude", arguments: {
    prompt: JSON.stringify({ scenario: "progress", hang: true, marker }),
  } }, undefined, { signal: controller.signal, onprogress: value => { updates.push(value); } });
  const rejected = assert.rejects(request);
  const pid = await waitForMarker(marker);
  controller.abort();
  await rejected;
  const count = updates.length;
  await delay(1600);
  assert.equal(updates.length, count);
  assertExited(assert, pid);
  const result = await client.callTool({ name: "ask_claude", arguments: { prompt: "usable" } });
  assert.equal(result.content[0].text, "usable");
});

for (const [fault, status] of [
  ["before-missing", "unavailable"], ["before-error", "unavailable"],
  ["after-missing", "unavailable"], ["after-error", "unavailable"],
  ["assistant-session-mismatch", "mismatch"], ["multiple-models", "mismatch"],
  ["missing-assistant-session", "unavailable"], ["auxiliary-only", "unavailable"],
  ["missing-assistant-parent", "unavailable"], ["missing-assistant-role", "unavailable"],
  ["wrong-assistant-role", "invalid"], ["missing-assistant-content", "unavailable"],
  ["scalar-assistant-content", "invalid"], ["empty-assistant-content", "invalid"],
  ["thinking-only", "unavailable"],
]) {
  test(`MCP ${fault} keeps the answer explicitly unverified without leaking evidence`, async (t) => {
    const { client } = await connect(t, {}, { fault });
    const result = await client.callTool({ name: "ask_claude", arguments: {
      prompt: JSON.stringify({ scenario: "metadata", fields: {
        effectiveModelVerified: true, effectiveEffortVerified: true,
        settings: { secret: "synthetic-sensitive" },
      } }), model: "opus", effort: "high",
    } });
    assert.ok(!result.isError);
    assert.equal(result.content[0].text, "metadata answer");
    assert.equal(result.structuredContent.answer, result.content[0].text);
    assert.equal(result.structuredContent.metadata.settingsEvidence.status, status);
    assert.equal(result.structuredContent.metadata.effectiveModelVerified, false);
    assert.equal(result.structuredContent.metadata.effectiveEffortVerified, false);
    assert.match(result.content[1].text, new RegExp("CLI-applied settings " + status));
    assert.deepEqual(JSON.parse(result.content[1].text.split("\n").slice(1).join("\n")),
      result.structuredContent.metadata);
    assert.doesNotMatch(JSON.stringify(result), /synthetic-sensitive|session_id|secret/);
  });
}

test("stdio MCP handshake, tool discovery, and full consultation flow", async (t) => {
  const { client } = await connect(t);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name), ["ask_claude"]);
  assert.deepEqual(tools[0].inputSchema.required, ["prompt"]);
  assert.deepEqual(tools[0].inputSchema.properties.effort.enum,
    ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(tools[0].inputSchema.properties.model.default, undefined);
  assert.equal(tools[0].inputSchema.properties.effort.default, undefined);
  assert.equal(tools[0].inputSchema.properties.fast_mode.type, "boolean");
  assert.equal(tools[0].outputSchema.properties.metadata.properties.requestedFastMode.type, "boolean");
  assert.equal(tools[0].annotations.readOnlyHint, true);
  assert.equal(tools[0].annotations.destructiveHint, false);
  assert.equal(tools[0].annotations.openWorldHint, true);
  assert.deepEqual(tools[0].outputSchema.required, ["answer", "metadata"]);
  const prompt = JSON.stringify({ scenario: "inspect" });
  const result = await client.callTool({ name: "ask_claude", arguments: {
    prompt, model: "claude-fable-5-1", effort: "xhigh",
  } });
  assert.ok(!result.isError);
  const inspected = JSON.parse(result.content[0].text);
  assert.equal(inspected.prompt, prompt);
  assert.equal(inspected.apiKeyPassed, false);
  assert.equal(inspected.unrelatedSecretPassed, false);
  const flag = (name) => inspected.args[inspected.args.indexOf(name) + 1];
  assert.equal(flag("--model"), "claude-fable-5-1");
  assert.equal(flag("--effort"), "xhigh");
  assert.equal(flag("--tools"), "");
  assert.equal(flag("--disallowedTools"), "*");
  assert.deepEqual(JSON.parse(flag("--mcp-config")), { mcpServers: {} });
  assert.equal(result.structuredContent.answer, result.content[0].text);
  assert.deepEqual(result.structuredContent.metadata, {
    requestedModel: "claude-fable-5-1",
    requestedEffort: "xhigh",
    requestedFastMode: false,
    cliReportedModelIds: [],
    modelUsageStatus: "unavailable",
    effectiveModelVerified: true,
    effectiveEffortVerified: true,
    settingsEvidence: evidence("claude-fable-5-1", "xhigh", "exact", true),
  });
  assert.deepEqual(JSON.parse(result.content[1].text.split("\n").slice(1).join("\n")),
    result.structuredContent.metadata);
});

test("stdio MCP forwards Opus fast mode and preserves the default normal-speed path", async t => {
  const { client } = await connect(t);
  for (const fast_mode of [true, false, undefined]) {
    const result = await client.callTool({ name: "ask_claude", arguments: {
      prompt: JSON.stringify({ scenario: "inspect" }), model: "opus", effort: "high",
      ...(fast_mode === undefined ? {} : { fast_mode }),
    } });
    assert.ok(!result.isError);
    const inspected = JSON.parse(result.content[0].text);
    const flag = name => inspected.args[inspected.args.indexOf(name) + 1];
    assert.deepEqual(JSON.parse(flag("--settings")), {
      disableAllHooks: true, fastMode: fast_mode ?? false,
    });
    assert.equal(flag("--model"), "opus");
    assert.equal(flag("--effort"), "high");
    assert.equal(result.structuredContent.metadata.requestedFastMode, fast_mode ?? false);
    assert.deepEqual(JSON.parse(result.content[1].text.split("\n").slice(1).join("\n")),
      result.structuredContent.metadata);
  }
});

test("stdio MCP rejects non-Opus fast mode without starting Claude and remains reusable", async t => {
  const { client, directory } = await connect(t);
  const trace = resolve(directory, "must-not-exist");
  for (const input of [{ model: "fable", fast_mode: true }, { fast_mode: true },
    { model: "opus", fast_mode: "true" }]) {
    const result = await client.callTool({ name: "ask_claude", arguments: {
      prompt: JSON.stringify({ scenario: "inspect", trace }), ...input,
    } });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent, undefined);
    await assert.rejects(access(trace), { code: "ENOENT" });
  }
  const next = await client.callTool({ name: "ask_claude", arguments: {
    prompt: "still usable", model: "opus", fast_mode: true,
  } });
  assert.ok(!next.isError);
  assert.equal(next.content[0].text, "still usable");
});

test("stdio MCP usage exhaustion returns a clear warning and safe structured failure", async t => {
  const { client } = await connect(t);
  const result = await client.callTool({ name: "ask_claude", arguments: {
    model: "opus", fast_mode: true,
    prompt: JSON.stringify({ scenario: "progress", hang: true, frames: [
      { type: "rate_limit_event", rate_limit_info: { status: "rejected",
        errorCode: "credits_required", resetsAt: 2_000_000_000,
        hasChargeableSavedPaymentMethod: "synthetic-sensitive" } },
      { type: "assistant", parent_tool_use_id: null, error: "rate_limit",
        message: { role: "assistant", content: [{ type: "text", text: "synthetic-sensitive" }] } },
      { type: "result", subtype: "success", is_error: true, api_error_status: 429,
        result: "synthetic-sensitive" },
    ] }),
  } });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent, undefined);
  assert.match(result.content[0].text, /included usage is exhausted/);
  assert.match(result.content[0].text, /No assessment was returned/);
  const diagnostics = JSON.parse(result.content[1].text.split("\n").slice(1).join("\n"));
  assert.equal(diagnostics.failureReason, "cli_error_result");
  assert.equal(diagnostics.cliApiErrorStatus, 429);
  assert.equal(diagnostics.usageLimitWarning.code, "usage_credits_required");
  assert.equal(diagnostics.usageLimitWarning.resetsAt, 2_000_000_000);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-sensitive|PaymentMethod|session_id/);
});

test("stdio MCP does not attach usage warnings to an unrelated terminal session", async t => {
  const { client } = await connect(t);
  const result = await client.callTool({ name: "ask_claude", arguments: {
    prompt: JSON.stringify({ scenario: "progress", hang: true, frames: [
      { type: "rate_limit_event", rate_limit_info: { status: "rejected",
        errorCode: "credits_required" } },
      { type: "result", subtype: "success", is_error: true,
        session_id: "synthetic-sensitive-other-session", api_error_status: 429,
        result: "synthetic-sensitive" },
    ] }),
  } });
  assert.equal(result.isError, true);
  const diagnostics = JSON.parse(result.content[1].text.split("\n").slice(1).join("\n"));
  assert.equal(diagnostics.usageLimitWarning, undefined);
  assert.equal(diagnostics.cliApiErrorStatus, 429);
  assert.doesNotMatch(result.content[0].text, /usage|credits|Claude reported a rate limit/);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-sensitive|suppressUsageLimitWarning/);
});

test("stdio MCP retains failed and post-result fast-mode notices without returning an assessment", async t => {
  const { client } = await connect(t, { CLAUDE_TIMEOUT_MS: "1000" });
  const failed = await client.callTool({ name: "ask_claude", arguments: {
    model: "opus", fast_mode: true,
    prompt: JSON.stringify({ scenario: "progress", hang: true, frames: [
      { type: "result", subtype: "success", is_error: true,
        api_error_status: 429, fast_mode_state: "cooldown" },
    ] }),
  } });
  assert.equal(failed.isError, true);
  assert.equal(failed.structuredContent, undefined);
  assert.match(failed.content[0].text, /^Claude reported a rate limit/);
  assert.match(failed.content[0].text, /\nClaude fast-mode warning:/);
  const first = JSON.parse(failed.content[1].text.split("\n").slice(1).join("\n"));
  assert.equal(first.fastModeWarning.code, "fast_mode_cooldown");
  assert.match(first.fastModeWarning.message, /No assessment was returned/);
  const timed = await client.callTool({ name: "ask_claude", arguments: {
    model: "opus", fast_mode: true,
    prompt: JSON.stringify({ scenario: "progress", delayMs: 0, fault: "after-hang",
      fields: { fast_mode_state: "off", fast_mode_disabled_reason: "extra_usage_disabled" } }),
  } });
  assert.equal(timed.isError, true);
  assert.equal(timed.structuredContent, undefined);
  assert.match(timed.content[0].text, /^Claude request timed out/);
  const second = JSON.parse(timed.content[1].text.split("\n").slice(1).join("\n"));
  assert.equal(second.phase, "settings_after");
  assert.equal(second.fastModeWarning.code, "fast_mode_unavailable");
  assert.match(second.fastModeWarning.message, /No assessment was returned/);
});

test("stdio MCP preserves a validated usage observation alongside a local parse failure", async t => {
  const { client } = await connect(t);
  for (const terminal of [{ type: "result", subtype: "not_a_result", is_error: true },
    { type: null }]) {
    const result = await client.callTool({ name: "ask_claude", arguments: {
      prompt: JSON.stringify({ scenario: "progress", hang: true, frames: [
        { type: "rate_limit_event", rate_limit_info: { status: "rejected",
          errorCode: "credits_required", resetsAt: 2_000_000_000 } }, terminal,
      ] }),
    } });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /^Claude Code returned an invalid/);
    assert.match(result.content[0].text, /\nClaude usage warning:/);
    const diagnostics = JSON.parse(result.content[1].text.split("\n").slice(1).join("\n"));
    assert.equal(diagnostics.usageLimitWarning.code, "usage_credits_required");
    assert.equal(diagnostics.usageLimitWarning.resetsAt, 2_000_000_000);
  }
});

test("stdio MCP advertises the configured Opus fast preference before a call", async t => {
  for (const [value, expected] of [["true", "enabled"], ["false", "disabled"],
    [undefined, "unset (off)"]]) {
    const configuration = value === undefined ? {} : { CLAUDE_OPUS_FAST_MODE: value };
    const { client } = await connect(t, configuration);
    const { tools } = await client.listTools();
    const tool = tools.find(item => item.name === "ask_claude");
    const advertised = /Configured Opus fast-mode preference: ([^.]+)\./.exec(tool.description);
    assert.equal(advertised?.[1], expected);
    for (const guidance of [tool.description, tool.inputSchema.properties.fast_mode.description]) {
      assert.match(guidance, /without valid paid opt-in[^.]*fast_mode: false/i);
      assert.match(guidance, /even when the model is omitted/i);
    }
    // A schema default would replace omission and prevent the saved preference from applying.
    assert.equal(tool.inputSchema.properties.fast_mode.default, undefined);
    const result = await client.callTool({ name: "ask_claude", arguments: {
      prompt: JSON.stringify({ scenario: "inspect" }), model: "opus",
    } });
    assert.ok(!result.isError);
    assert.equal(result.structuredContent.metadata.requestedFastMode, expected === "enabled");
  }
});

test("stdio MCP persistent Opus preference applies across calls with explicit false override", async t => {
  const { client } = await connect(t, { CLAUDE_OPUS_FAST_MODE: "true" });
  for (const input of [{ model: "opus" }, { model: "fable" }, {},
    { model: "opus", fast_mode: false }, { model: "opus" }]) {
    const result = await client.callTool({ name: "ask_claude", arguments: {
      prompt: JSON.stringify({ scenario: "inspect" }), ...input,
    } });
    assert.ok(!result.isError);
    const inspected = JSON.parse(result.content[0].text);
    const settings = JSON.parse(inspected.args[inspected.args.indexOf("--settings") + 1]);
    const expected = input.fast_mode ?? (input.model === "opus");
    assert.equal(settings.fastMode, expected);
    assert.equal(result.structuredContent.metadata.requestedFastMode, expected);
  }
  const { client: configured } = await connect(t, {
    CLAUDE_OPUS_FAST_MODE: "true", CLAUDE_DEFAULT_MODEL: "claude-opus-5-5",
  });
  // A client without paid approval must override even an implicit Opus selection.
  for (const [input, expected] of [[{}, true], [{ fast_mode: false }, false],
    [{ fast_mode: false }, false], [{ model: "fable" }, false], [{}, true]]) {
    const selected = await configured.callTool({ name: "ask_claude", arguments: {
      prompt: JSON.stringify({ scenario: "inspect" }), ...input,
    } });
    assert.ok(!selected.isError);
    const { args } = JSON.parse(selected.content[0].text);
    assert.equal(JSON.parse(args[args.indexOf("--settings") + 1]).fastMode, expected);
    assert.equal(selected.structuredContent.metadata.requestedModel, input.model ?? "claude-opus-5-5");
    assert.equal(selected.structuredContent.metadata.requestedFastMode, expected);
  }
});

test("stdio MCP keeps a usage rejection through assistant text until a final outcome", async t => {
  const { client } = await connect(t, { CLAUDE_TIMEOUT_MS: "1000" });
  const result = await client.callTool({ name: "ask_claude", arguments: {
    model: "opus",
    prompt: JSON.stringify({ scenario: "progress", hang: true, frames: [
      { type: "rate_limit_event", rate_limit_info: { status: "rejected",
        errorCode: "credits_required", resetsAt: 2_000_000_000 } },
      { type: "assistant", parent_tool_use_id: null, message: { role: "assistant",
        model: "claude-opus-5-5", content: [{ type: "text", text: "intermediate text" }] } },
    ] }),
  } });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent, undefined);
  assert.match(result.content[0].text, /^Claude request timed out/);
  const d = JSON.parse(result.content[1].text.split("\n").slice(1).join("\n"));
  assert.equal(d.failureCategory, "timeout");
  assert.equal(d.phase, "inference");
  assert.equal(d.usageLimitWarning.code, "usage_credits_required");
  assert.equal(d.usageLimitWarning.resetsAt, 2_000_000_000);
});

test("stdio MCP preserves successful answers with usage or fast-mode fallback warnings", async t => {
  const { client } = await connect(t);
  for (const input of [
    { fields: { fast_mode_state: "cooldown" }, code: "fast_mode_cooldown" },
    { fields: { fast_mode_state: "off", fast_mode_disabled_reason: "extra_usage_disabled" },
      code: "fast_mode_unavailable" },
    { frames: [{ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning" } }],
      code: "usage_limit_warning" },
  ]) {
    const result = await client.callTool({ name: "ask_claude", arguments: {
      model: "opus", fast_mode: true,
      prompt: JSON.stringify({ scenario: "progress", delayMs: 0,
        fields: input.fields, frames: input.frames }),
    } });
    assert.ok(!result.isError);
    assert.equal(result.content[0].text, "progress answer");
    assert.equal(result.structuredContent.answer, "progress answer");
    assert.equal(result.structuredContent.metadata.warnings[0].code, input.code);
    assert.match(result.content[2].text, /^Claude warning:/);
    assert.match(result.content[2].text, /An assessment was returned/);
  }
});

test("stdio MCP reports an observed usage limit on timeout and isolates concurrent calls", async t => {
  const { client } = await connect(t, { CLAUDE_TIMEOUT_MS: "1000" });
  const [limited, normal] = await Promise.all([
    client.callTool({ name: "ask_claude", arguments: {
      prompt: JSON.stringify({ scenario: "progress", hang: true, frames: [
        { type: "rate_limit_event", rate_limit_info: { status: "rejected" } },
      ] }),
    } }),
    client.callTool({ name: "ask_claude", arguments: { prompt: "normal answer" } }),
  ]);
  assert.ok(!normal.isError);
  assert.equal(normal.content[0].text, "normal answer");
  assert.equal(normal.structuredContent.metadata.warnings, undefined);
  assert.equal(limited.isError, true);
  assert.match(limited.content[0].text, /usage limit was reached/);
  assert.match(limited.content[0].text, /Claude request timed out/);
  const diagnostics = JSON.parse(limited.content[1].text.split("\n").slice(1).join("\n"));
  assert.equal(diagnostics.failureCategory, "timeout");
  assert.equal(diagnostics.usageLimitWarning.code, "usage_limit");
  assert.equal(diagnostics.usageLimitWarning.resetsAt, null);
});

test("stdio MCP does not classify or export free-text credit notifications", async t => {
  const { client } = await connect(t);
  const result = await client.callTool({ name: "ask_claude", arguments: {
    model: "opus", fast_mode: true,
    prompt: JSON.stringify({ scenario: "progress", delayMs: 0, frames: [
      { type: "system", subtype: "notification",
        message: "Fast mode disabled - Out of usage credits synthetic-sensitive" },
    ] }),
  } });
  assert.ok(!result.isError);
  assert.equal(result.structuredContent.metadata.warnings, undefined);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-sensitive|Out of usage credits/);
});

for (const [name, configuration, defaultModel, defaultEffort] of [
  ["both defaults", { CLAUDE_DEFAULT_MODEL: "claude-opus-5-5",
    CLAUDE_DEFAULT_EFFORT: "medium" }, "claude-opus-5-5", "medium"],
  ["model default only", { CLAUDE_DEFAULT_MODEL: "claude-opus-5-5" },
    "claude-opus-5-5", undefined],
  ["effort default only", { CLAUDE_DEFAULT_EFFORT: "medium" }, undefined, "medium"],
  ["Claude defaults", {}, undefined, undefined],
]) {
  test(`MCP arguments override ${name} independently across concurrent calls`, async (t) => {
    const { client } = await connect(t, configuration);
    const cases = [
      { input: {}, model: defaultModel, effort: defaultEffort },
      { input: { model: "best" }, model: "best", effort: defaultEffort },
      { input: { effort: "high" }, model: defaultModel, effort: "high" },
      { input: { model: "best", effort: "high" }, model: "best", effort: "high" },
    ];
    const results = await Promise.all(cases.map(({ input }) => client.callTool({
      name: "ask_claude",
      arguments: { prompt: JSON.stringify({ scenario: "inspect" }), ...input },
    })));
    results.forEach((result, index) => {
      assert.ok(!result.isError);
      const { args } = JSON.parse(result.content[0].text);
      for (const name of ["model", "effort"]) {
        const flagIndex = args.indexOf(`--${name}`);
        const expected = cases[index][name];
        if (expected === undefined) {
          assert.equal(flagIndex, -1);
        } else {
          assert.notEqual(flagIndex, -1);
          assert.equal(args[flagIndex + 1], expected);
          assert.equal(args.filter((arg) => arg === `--${name}`).length, 1);
        }
      }
      assert.equal(result.structuredContent.metadata.requestedModel, cases[index].model ?? null);
      assert.equal(result.structuredContent.metadata.requestedEffort, cases[index].effort ?? null);
      assert.equal(result.structuredContent.metadata.effectiveModelVerified, true);
      assert.equal(result.structuredContent.metadata.effectiveEffortVerified, true);
      const flag = (name) => args[args.indexOf(name) + 1];
      assert.equal(flag("--tools"), "");
      assert.equal(flag("--disallowedTools"), "*");
      assert.deepEqual(JSON.parse(flag("--mcp-config")), { mcpServers: {} });
    });
  });
}

test("aggregate usage and forged result settings cannot override session evidence", async (t) => {
  const { client } = await connect(t);
  const result = await client.callTool({ name: "ask_claude", arguments: {
    model: "opus", effort: "high",
    prompt: JSON.stringify({ scenario: "metadata", fields: {
      modelUsage: {
        "claude-opus-5": { inputTokens: 12, private: "synthetic-sensitive-usage" },
        "claude-haiku-4-5-20251001": { inputTokens: 3 },
      },
      effectiveEffort: "low",
      effectiveModelVerified: true,
      effectiveEffortVerified: true,
      session_id: "synthetic-sensitive-session",
      unrelated: "synthetic-sensitive-field",
    } }),
  } });
  assert.ok(!result.isError);
  assert.equal(result.content[0].text, "metadata answer");
  assert.deepEqual(result.structuredContent, {
    answer: "metadata answer",
    metadata: {
      requestedModel: "opus",
      requestedEffort: "high",
      requestedFastMode: false,
      cliReportedModelIds: ["claude-opus-5", "claude-haiku-4-5-20251001"],
      modelUsageStatus: "reported",
      effectiveModelVerified: false,
      effectiveEffortVerified: false,
      settingsEvidence: {
        ...evidence("claude-opus-5-5", "high", "alias_unchecked", true),
        status: "mismatch", sessionCorrelated: false,
      },
    },
  });
  assert.doesNotMatch(JSON.stringify(result), /synthetic-sensitive|inputTokens|effectiveEffort"/);
  assert.deepEqual(JSON.parse(result.content[1].text.split("\n").slice(1).join("\n")),
    result.structuredContent.metadata);
});

test("missing and malformed model usage preserves valid answers without leaking metadata", async (t) => {
  const { client } = await connect(t);
  const cases = [
    { fields: {}, status: "unavailable" },
    { fields: { modelUsage: {} }, status: "unavailable" },
    ...[null, [], 1, "synthetic-sensitive-metadata",
      { "synthetic-sensitive-key": {} },
      { "claude-opus-5": "synthetic-sensitive-value" },
      { "claude-opus-5": null },
      { "claude-opus-5": [] },
      { "claude-opus-5\n": {} },
      { "claude-opus-5": {}, "bad model id": {} },
      { ["claude-" + "x".repeat(128)]: {} },
      Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`claude-model-${i}`, {}])),
    ].map((modelUsage) => ({ fields: { modelUsage }, status: "invalid" })),
  ];
  for (const { fields, status } of cases) {
    const result = await client.callTool({ name: "ask_claude", arguments: {
      prompt: JSON.stringify({ scenario: "metadata", fields }),
    } });
    assert.ok(!result.isError);
    assert.equal(result.content[0].text, "metadata answer");
    assert.deepEqual(result.structuredContent.metadata, {
      requestedModel: null,
      requestedEffort: null,
      requestedFastMode: false,
      cliReportedModelIds: [],
      modelUsageStatus: status,
      effectiveModelVerified: true,
      effectiveEffortVerified: true,
      settingsEvidence: evidence("claude-opus-5-5", "medium", "cli_default", null),
    });
    assert.doesNotMatch(JSON.stringify(result), /synthetic-sensitive|bad model id/);
  }
});

test("concurrent calls keep CLI model usage and request settings separate", async (t) => {
  const { client } = await connect(t);
  const calls = [
    { model: "opus", effort: "high", id: "claude-opus-5" },
    { model: "sonnet", effort: "medium", id: "claude-sonnet-4-5" },
  ];
  const results = await Promise.all(calls.map(({ model, effort, id }) => client.callTool({
    name: "ask_claude", arguments: {
      model, effort,
      prompt: JSON.stringify({ scenario: "metadata", fields: { modelUsage: { [id]: {} } } }),
    },
  })));
  results.forEach((result, i) => {
    assert.ok(!result.isError);
    assert.equal(result.structuredContent.metadata.requestedModel, calls[i].model);
    assert.equal(result.structuredContent.metadata.requestedEffort, calls[i].effort);
    assert.deepEqual(result.structuredContent.metadata.cliReportedModelIds, [calls[i].id]);
  });
});

test("MCP rejects invalid input and surfaces sanitized CLI errors", async (t) => {
  const { client } = await connect(t, {
    CLAUDE_DEFAULT_MODEL: "claude-opus-5-5", CLAUDE_DEFAULT_EFFORT: "medium",
  });
  const invalid = await client.callTool({ name: "ask_claude", arguments: { prompt: " " } });
  assert.equal(invalid.isError, true);
  const invalidEffort = await client.callTool({ name: "ask_claude", arguments: {
    prompt: "review", effort: "--tools",
  } });
  assert.equal(invalidEffort.isError, true);
  assert.match(invalidEffort.content[0].text, /effort/);
  const invalidModel = await client.callTool({ name: "ask_claude", arguments: {
    prompt: "review", model: "--tools",
  } });
  assert.equal(invalidModel.isError, true);
  assert.match(invalidModel.content[0].text, /model/);
  const result = await client.callTool({ name: "ask_claude", arguments: {
    prompt: JSON.stringify({ scenario: "error" }),
  } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Claude Code failed/);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-sensitive|partial answer/);
  assert.equal(result.structuredContent, undefined);
  assert.equal(result.content.length, 2);
  const diagnostics = JSON.parse(result.content[1].text.split("\n").slice(1).join("\n"));
  assert.equal(diagnostics.failureCategory, "cli_exit");
  assert.equal(diagnostics.exitObserved, true);
  assert.equal(diagnostics.exitCode, 1);
  assert.equal(diagnostics.exitSignal, null);
  assert.equal(diagnostics.closeObserved, true);
  assert.equal(diagnostics.cleanupStatus, "close_observed");
});

test("MCP failures report per-call deadlines and never return partial assessments", async (t) => {
  const { client } = await connect(t, { CLAUDE_TIMEOUT_MS: "1000" });
  const scenarios = ["hang", "output-hang", "descendant"];
  const results = await Promise.all(scenarios.map((scenario) => client.callTool({
    name: "ask_claude", arguments: {
      prompt: JSON.stringify({ scenario }), model: "opus", effort: "high",
    },
  })));
  results.forEach((result, i) => {
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text.split("\n")[0], "Claude request timed out.");
    assert.match(result.content[0].text.split("\n")[1],
      /^phase=inference elapsedMs=\d+ responseEvents=\d+ lastResponseAgeMs=(\d+|none_observed) retryEvents=0 exit=(yes|no) close=no cleanup=close_observed$/);
    assert.equal(result.structuredContent, undefined);
    assert.equal(result.content.length, 2);
    assert.doesNotMatch(JSON.stringify(result), /synthetic-sensitive|partial answer|answer before/);
    const diagnostics = JSON.parse(result.content[1].text.split("\n").slice(1).join("\n"));
    assert.deepEqual(Object.keys(diagnostics).sort(), [
      "failureCategory", "phase", "elapsedMs", "timeoutMs", "firstStdoutMs", "stdoutBytes",
      "stderrBytes", "exitObserved", "exitCode", "exitSignal", "closeObserved", "cleanupStatus",
      "responseEventCount", "lastResponseEventAgeMs", "retryEventCount",
      "failureReason", "cliResultSubtype",
      "cliApiErrorStatus", "cliApiErrorStatusState",
      "cliPrecedingAssistantError", "cliPrecedingAssistantErrorState",
    ].sort());
    assert.equal(diagnostics.failureCategory, "timeout");
    assert.equal(diagnostics.failureReason, null);
    assert.equal(diagnostics.cliResultSubtype, null);
    assert.equal(diagnostics.cliApiErrorStatus, null);
    assert.equal(diagnostics.cliApiErrorStatusState, "not_applicable");
    assert.equal(diagnostics.cliPrecedingAssistantError, null);
    assert.equal(diagnostics.cliPrecedingAssistantErrorState, "not_applicable");
    assert.equal(diagnostics.timeoutMs, 1_000);
    assert.ok(diagnostics.elapsedMs >= 1_000);
    assert.equal(diagnostics.closeObserved, false);
    assert.equal(diagnostics.cleanupStatus, "close_observed");
    assert.equal(diagnostics.exitObserved, scenarios[i] === "descendant");
    assert.equal(diagnostics.exitCode, scenarios[i] === "descendant" ? 0 : null);
    assert.equal(diagnostics.exitSignal, null);
    assert.ok(diagnostics.stdoutBytes > 0);
    assert.equal(diagnostics.phase, "inference");
    assert.equal(diagnostics.stderrBytes > 0, scenarios[i] === "output-hang");
    assert.equal(diagnostics.responseEventCount, scenarios[i] === "hang" ? 0 : 1);
    assert.equal(diagnostics.retryEventCount, 0);
    if (scenarios[i] === "hang") assert.equal(diagnostics.lastResponseEventAgeMs, null);
    else assert.ok(diagnostics.lastResponseEventAgeMs > 0);
  });
  const success = await client.callTool({ name: "ask_claude", arguments: { prompt: "still usable" } });
  assert.equal(success.content[0].text, "still usable");
  assert.equal(success.structuredContent.metadata.effectiveModelVerified, true);
  assert.equal(success.structuredContent.metadata.effectiveEffortVerified, true);
  assert.doesNotMatch(JSON.stringify(success), /failureCategory|cleanupStatus/);
});

test("invalid configured defaults prevent MCP startup without exposing their values", async (t) => {
  for (const field of ["CLAUDE_DEFAULT_MODEL", "CLAUDE_DEFAULT_EFFORT", "CLAUDE_OPUS_FAST_MODE"]) {
    await assert.rejects(connect(t, { [field]: "synthetic-sensitive invalid value" }));
  }
});

test("startup guidance names the Opus preference without echoing its invalid value", async t => {
  const child = spawn(process.execPath, [resolve("dist/index.js")], {
    env: { CLAUDE_OPUS_FAST_MODE: "synthetic-sensitive" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
  let stderr = "";
  child.stderr.on("data", data => { stderr += data; });
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject); child.once("close", resolve);
  });
  assert.equal(code, 1);
  assert.match(stderr, /CLAUDE_OPUS_FAST_MODE/);
  assert.doesNotMatch(stderr, /synthetic-sensitive/);
});

test("MCP cancellation notification cleans up the CLI child", async (t) => {
  const { client, directory } = await connect(t);
  const marker = resolve(directory, "ready");
  const controller = new AbortController();
  const request = client.callTool({ name: "ask_claude", arguments: {
    prompt: JSON.stringify({ scenario: "ignore-term", marker }),
  } }, undefined, { signal: controller.signal });
  const rejected = assert.rejects(request);
  const pid = await waitForMarker(marker);
  controller.abort();
  await rejected;
  await client.close();
  assertExited(assert, pid);
});

for (const [first, second] of [
  ["SIGINT", "SIGTERM"], ["SIGTERM", "SIGINT"],
  ["SIGINT", "SIGINT"], ["SIGTERM", "SIGTERM"],
]) {
  test(`${first} then ${second} waits for in-flight CLI cleanup`, async (t) => {
    const { client, transport, directory } = await connect(t);
    const marker = resolve(directory, "ready");
    const termMarker = resolve(directory, "terminating");
    const request = client.callTool({ name: "ask_claude", arguments: {
      prompt: JSON.stringify({ scenario: "ignore-term", marker, termMarker }),
    } });
    const rejected = assert.rejects(request);
    const childPid = await waitForMarker(marker);
    const serverPid = transport.pid;
    assert.equal(typeof serverPid, "number");
    try {
      process.kill(serverPid, first);
      // The fixture acknowledges SIGTERM only after server cleanup has begun.
      // Send the second signal while that cleanup is waiting for SIGKILL.
      await waitForMarker(termMarker);
      process.kill(serverPid, second);
      await rejected;
      assertExited(assert, childPid);
      assertExited(assert, serverPid);
    } finally {
      // Do not leave the synthetic process group running if a regression fails.
      try { process.kill(-childPid, "SIGKILL"); }
      catch (error) { if (error.code !== "ESRCH") throw error; }
    }
  });
}
