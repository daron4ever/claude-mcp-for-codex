import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { ClaudeExecutionError, ClaudeRunner, inputSchema } from "../dist/claude.js";
import { NativeProtocol } from "../dist/native-protocol.js";
import { readConfig } from "../dist/config.js";
import { fixture, waitForMarker, assertExited } from "./helpers.mjs";

function makeRunner(t, binary, timeoutMs = 5_000) {
  const runner = new ClaudeRunner({ binary, timeoutMs });
  t.after(() => runner.close());
  return runner;
}
const signal = () => new AbortController().signal;

test("configuration defaults and boundary validation", () => {
  assert.deepEqual(readConfig({}), { binary: "claude", timeoutMs: 120_000 });
  assert.deepEqual(readConfig({ CLAUDE_BIN: "/synthetic/claude", CLAUDE_TIMEOUT_MS: "1000" }),
    { binary: "/synthetic/claude", timeoutMs: 1000 });
  for (const value of ["600000", "600001", "1200000"]) {
    assert.equal(readConfig({ CLAUDE_TIMEOUT_MS: value }).timeoutMs, Number(value));
  }
  for (const value of ["", "0", "999", "1200001", "10x", "Infinity"]) {
    assert.throws(() => readConfig({ CLAUDE_TIMEOUT_MS: value }), /Invalid configuration/);
  }
  assert.throws(() => readConfig({ CLAUDE_BIN: " " }), /Invalid configuration/);
});

test("optional configured model and effort defaults validate without echoing invalid values", () => {
  assert.deepEqual(readConfig({
    CLAUDE_DEFAULT_MODEL: "claude-opus-5-5", CLAUDE_DEFAULT_EFFORT: "medium",
  }), {
    binary: "claude", timeoutMs: 120_000,
    defaultModel: "claude-opus-5-5", defaultEffort: "medium",
  });
  assert.equal(readConfig({ CLAUDE_DEFAULT_MODEL: "best" }).defaultEffort, undefined);
  assert.equal(readConfig({ CLAUDE_DEFAULT_EFFORT: "high" }).defaultModel, undefined);
  for (const field of ["CLAUDE_DEFAULT_MODEL", "CLAUDE_DEFAULT_EFFORT"]) {
    for (const value of ["", "--tools", "synthetic-sensitive invalid value"]) {
      assert.throws(() => readConfig({ [field]: value }), (error) => {
        assert.match(error.message, /Invalid configuration/);
        assert.doesNotMatch(error.message, /synthetic-sensitive/);
        return true;
      });
    }
  }
});

test("configured Opus fast-mode preference accepts only explicit boolean strings", () => {
  for (const [raw, expected] of [["true", true], ["false", false]]) {
    assert.equal(readConfig({ CLAUDE_OPUS_FAST_MODE: raw }).defaultOpusFastMode, expected);
  }
  for (const value of ["", "TRUE", "1", "0", true, "synthetic-sensitive"]) {
    assert.throws(() => readConfig({ CLAUDE_OPUS_FAST_MODE: value }), error => {
      assert.match(error.message, /CLAUDE_OPUS_FAST_MODE must be true or false/);
      assert.doesNotMatch(error.message, /synthetic-sensitive/);
      return true;
    });
  }
});

test("tool input limits UTF-8 bytes and rejects empty prompts and flag-like models", () => {
  for (const prompt of ["", " \n\t", "x".repeat(2_000_001), "한".repeat(666_667),
    "🌱".repeat(500_000) + "x"]) {
    assert.equal(inputSchema.safeParse({ prompt }).success, false);
  }
  assert.equal(inputSchema.safeParse({ prompt: "hi", model: "--tools" }).success, false);
  assert.deepEqual(inputSchema.parse({ prompt: "hi" }), { prompt: "hi" });
});

test("complete prompts at the 2000000-byte ASCII and multibyte boundary are accepted", () => {
  for (const prompt of ["x".repeat(2_000_000), "한".repeat(666_666) + "ab",
    "🌱".repeat(500_000)]) {
    assert.equal(Buffer.byteLength(prompt, "utf8"), 2_000_000);
    assert.deepEqual(inputSchema.parse({ prompt, model: "opus", effort: "xhigh" }),
      { prompt, model: "opus", effort: "xhigh" });
  }
});

test("oversized prompts are rejected before the executable can start", async t => {
  const { directory } = await fixture(t);
  const runner = makeRunner(t, resolve(directory, "missing"));
  for (const prompt of ["x".repeat(2_000_001), "한".repeat(666_667)]) {
    await assert.rejects(runner.run({ prompt }, signal()), error => {
      assert.equal(error.name, "ZodError");
      assert.ok(error.issues.some(issue => issue.path.includes("prompt")));
      return true;
    });
  }
});

test("passes literal multiline text through stdin, never through a shell", async (t) => {
  const { binary } = await fixture(t);
  const runner = makeRunner(t, binary);
  const prompt = "Explain 한국어\n$(touch synthetic-file) `whoami` --resume session";
  assert.equal((await runner.run({ prompt }, signal())).answer, prompt);
});

test("launches consultation mode with customizations, tools, MCP and persistence disabled", async (t) => {
  const { binary } = await fixture(t);
  const runner = makeRunner(t, binary);
  const prompt = JSON.stringify({ scenario: "inspect" });
  const inspected = JSON.parse((await runner.run({
    prompt, model: "claude-fable-5-1", effort: "xhigh",
  }, signal())).answer);
  const args = inspected.args;
  const flag = (name) => args[args.indexOf(name) + 1];
  assert.equal(inspected.prompt, prompt);
  assert.ok(args.includes("--safe-mode"));
  assert.ok(!args.includes("--bare"));
  assert.ok(!args.includes("--dangerously-skip-permissions"));
  assert.ok(args.includes("--no-session-persistence"));
  assert.equal(flag("--tools"), "");
  assert.equal(flag("--disallowedTools"), "*");
  assert.equal(flag("--model"), "claude-fable-5-1");
  assert.equal(flag("--effort"), "xhigh");
  assert.equal(flag("--permission-mode"), "default");
  assert.equal(flag("--setting-sources"), "");
  assert.deepEqual(JSON.parse(flag("--mcp-config")), { mcpServers: {} });
  assert.deepEqual(JSON.parse(flag("--settings")), { disableAllHooks: true, fastMode: false });
  assert.equal(inspected.skipHistory, "1");
  assert.equal(flag("--input-format"), "stream-json");
  assert.equal(flag("--output-format"), "stream-json");
  assert.ok(args.includes("--verbose"));
  assert.deepEqual(inspected.initializePayload, { subtype: "initialize", hooks: {}, sdkMcpServers: [] });
  assert.equal(inspected.initialized, 1);
  assert.equal(inspected.userMessages, 1);
  assert.equal(inspected.settingsReads, 1);
});

test("Opus fast mode is opt-in and stays isolated across concurrent calls", async t => {
  const { binary } = await fixture(t);
  const runner = makeRunner(t, binary);
  const cases = [
    { model: "opus" },
    { model: "opus", fast_mode: false },
    { model: "opus", fast_mode: true },
    { model: "claude-opus-5-5", fast_mode: true },
    { model: "claude-opus-5-5-20261101", fast_mode: true },
    { model: "fable", fast_mode: false },
  ];
  const results = await Promise.all(cases.map(input => runner.run({
    prompt: JSON.stringify({ scenario: "inspect" }), effort: "xhigh", ...input,
  }, signal())));
  results.forEach((result, index) => {
    const input = cases[index];
    const inspected = JSON.parse(result.answer);
    const flag = name => inspected.args[inspected.args.indexOf(name) + 1];
    assert.deepEqual(JSON.parse(flag("--settings")), {
      disableAllHooks: true, fastMode: input.fast_mode ?? false,
    });
    assert.equal(inspected.args.filter(arg => arg === "--settings").length, 1);
    assert.equal(flag("--model"), input.model);
    assert.equal(flag("--effort"), "xhigh");
    assert.equal(flag("--tools"), "");
    assert.equal(flag("--disallowedTools"), "*");
    assert.equal(result.metadata.requestedFastMode, input.fast_mode ?? false);
    assert.equal(result.metadata.requestedModel, input.model);
    assert.equal(result.metadata.requestedEffort, "xhigh");
    assert.equal(inspected.userMessages, 1);
  });
});

test("fast mode validates boolean input and explicit Opus selection before spawn", async t => {
  const { directory } = await fixture(t);
  const runner = makeRunner(t, resolve(directory, "missing"));
  for (const fast_mode of ["true", "false", 1, 0, null, {}, []]) {
    await assert.rejects(runner.run({ prompt: "hi", model: "opus", fast_mode }, signal()),
      { name: "ZodError" });
  }
  for (const model of [undefined, "fable", "sonnet", "haiku", "best",
    "opusplan", "claude-fable-5-2", "claude-opus-5-5-extra", "opus:other"]) {
    await assert.rejects(runner.run({ prompt: "hi", model, fast_mode: true }, signal()),
      /Fast mode requires model="opus"/);
  }
});

test("fast mode checks the selected model after configured defaults and argument overrides", async t => {
  const { binary } = await fixture(t);
  for (const defaultModel of ["opus", "fable"]) {
    const runner = new ClaudeRunner({ binary, timeoutMs: 5_000, defaultModel });
    t.after(() => runner.close());
    const result = await runner.run({ prompt: "hi", fast_mode: true,
      ...(defaultModel === "opus" ? {} : { model: "opus" }),
    }, signal());
    assert.equal(result.metadata.requestedFastMode, true);
    assert.equal(result.metadata.requestedModel, "opus");
    await assert.rejects(runner.run({ prompt: "hi", model: "fable", fast_mode: true }, signal()),
      /Fast mode requires model="opus"/);
    if (defaultModel === "fable") {
      await assert.rejects(runner.run({ prompt: "hi", fast_mode: true }, signal()),
        /Fast mode requires model="opus"/);
    }
  }
});

test("persistent Opus default respects per-call overrides and leaves other models normal", async t => {
  const { binary } = await fixture(t);
  for (const defaultModel of [undefined, "opus", "fable"]) {
    const runner = new ClaudeRunner({ binary, timeoutMs: 5_000,
      defaultModel, defaultOpusFastMode: true });
    t.after(() => runner.close());
    const cases = [{}, { model: "opus" }, { model: "claude-opus-5-5" },
      { model: "fable" }, { model: "opus", fast_mode: false }];
    const results = await Promise.all(cases.map(input => runner.run({
      prompt: JSON.stringify({ scenario: "inspect" }), ...input,
    }, signal())));
    results.forEach((result, index) => {
      const input = cases[index];
      const model = input.model ?? defaultModel;
      const expected = input.fast_mode ?? (model === "opus" || model === "claude-opus-5-5");
      const inspected = JSON.parse(result.answer);
      const flag = name => inspected.args[inspected.args.indexOf(name) + 1];
      assert.equal(JSON.parse(flag("--settings")).fastMode, expected);
      assert.equal(result.metadata.requestedFastMode, expected);
      assert.equal(result.metadata.requestedModel, model ?? null);
    });
    await assert.rejects(runner.run({ prompt: "hi", model: "fable", fast_mode: true }, signal()),
      /Fast mode requires model="opus"/);
  }
});

test("concurrent effort selections stay per call and omission delegates to Claude", async (t) => {
  const { binary } = await fixture(t);
  const runner = makeRunner(t, binary);
  const efforts = [undefined, "low", "medium", "high", "xhigh", "max"];
  const results = await Promise.all(efforts.map((effort) => runner.run({
    prompt: JSON.stringify({ scenario: "inspect", effort }),
    model: "claude-fable-5-1",
    ...(effort === undefined ? {} : { effort }),
  }, signal())));
  results.forEach((result, index) => {
    const { args, prompt } = JSON.parse(result.answer);
    const effort = efforts[index];
    assert.equal(JSON.parse(prompt).effort, effort);
    const effortIndex = args.indexOf("--effort");
    if (effort === undefined) {
      assert.equal(effortIndex, -1);
    } else {
      assert.notEqual(effortIndex, -1);
      assert.equal(args[effortIndex + 1], effort);
      assert.equal(args.filter((arg) => arg === "--effort").length, 1);
    }
  });
});

test("invalid effort is rejected before attempting to start Claude Code", async (t) => {
  const { directory } = await fixture(t);
  const runner = makeRunner(t, resolve(directory, "missing"));
  for (const effort of ["", "auto", "ultracode", "--tools", "XHIGH", "xhigh ", null, 1]) {
    await assert.rejects(runner.run({ prompt: "review", effort }, signal()), (error) => {
      assert.equal(error.name, "ZodError");
      assert.ok(error.issues.some((issue) => issue.path.includes("effort")));
      return true;
    });
  }
});

test("missing executable produces a safe actionable failure", async (t) => {
  const { directory } = await fixture(t);
  const runner = makeRunner(t, resolve(directory, "missing"));
  await assert.rejects(runner.run({ prompt: "hi" }, signal()), (error) => {
    assert.match(error.message, /Could not start Claude Code/);
    assert.ok(error instanceof ClaudeExecutionError);
    assert.equal(error.diagnostics.failureCategory, "spawn");
    assert.equal(error.diagnostics.exitObserved, false);
    assert.equal(error.diagnostics.closeObserved, false);
    assert.equal(error.diagnostics.stdoutBytes, 0);
    assert.doesNotMatch(JSON.stringify(error.diagnostics), /missing|synthetic/);
    return true;
  });
});

for (const scenario of ["error", "invalid", "invalid-utf8", "envelope-error", "empty",
  "invalid-frame", "stdout-overflow", "stderr-overflow"]) {
  test(`handles ${scenario} without returning raw diagnostics or partial output`, async (t) => {
    const { binary } = await fixture(t);
    const runner = makeRunner(t, binary);
    await assert.rejects(runner.run({ prompt: JSON.stringify({ scenario }) }, signal()), (error) => {
      assert.match(error.message, /Claude/);
      assert.doesNotMatch(error.message, /synthetic-sensitive|partial answer|xxxx/);
      assert.ok(error instanceof ClaudeExecutionError);
      assert.doesNotMatch(JSON.stringify(error.diagnostics), /synthetic-sensitive|partial answer|xxxx/);
      assert.equal(error.diagnostics.failureCategory,
        scenario === "error" ? "cli_exit" : scenario === "stdout-overflow" ? "stdout_limit" :
          scenario === "stderr-overflow" ? "stderr_limit" : "invalid_result");
      assert.equal(error.diagnostics.failureReason, {
        invalid: "invalid_json", "invalid-utf8": "invalid_utf8", "envelope-error": "cli_error_result",
        empty: "invalid_result_shape", "invalid-frame": "invalid_frame",
      }[scenario] ?? null);
      assert.equal(error.diagnostics.cliResultSubtype,
        scenario === "envelope-error" ? "error_during_execution" : null);
      return true;
    });
    assert.equal((await runner.run({ prompt: "subsequent request works" }, signal())).answer,
      "subsequent request works");
  });
}

test("unexpected receipt exceptions have a safe reason instead of a fabricated parse error", async t => {
  const { binary } = await fixture(t);
  t.mock.method(NativeProtocol.prototype, "receive", () => {
    throw new Error("synthetic-sensitive-internal-error");
  });
  await assert.rejects(makeRunner(t, binary).run({ prompt: "synthetic-sensitive" }, signal()), error => {
    assert.equal(error.diagnostics.failureCategory, "invalid_result");
    assert.equal(error.diagnostics.failureReason, "unexpected_exception");
    assert.equal(error.diagnostics.cliResultSubtype, null);
    assert.doesNotMatch(error.message + JSON.stringify(error.diagnostics), /synthetic-sensitive/);
    assert.equal(error.diagnostics.cleanupStatus, "close_observed");
    return true;
  });
});

test("success-subtype API errors fail privately, clean up and permit the next call", async t => {
  const { binary, directory } = await fixture(t);
  const runner = makeRunner(t, binary);
  const marker = resolve(directory, "ready");
  const request = runner.run({ prompt: JSON.stringify({ scenario: "result-frame", marker,
    frame: { type: "result", subtype: "success", is_error: true,
      result: "synthetic-sensitive-api-error", api_error_status: 401,
      session_id: "synthetic-sensitive-session", settings: { token: "synthetic-sensitive" } },
  }), model: "opus", effort: "xhigh" }, signal());
  const rejected = assert.rejects(request, error => {
    assert.ok(error instanceof ClaudeExecutionError);
    assert.equal(error.diagnostics.failureCategory, "invalid_result");
    assert.equal(error.diagnostics.failureReason, "cli_error_result");
    assert.equal(error.diagnostics.cliResultSubtype, "success");
    assert.equal(error.diagnostics.cliApiErrorStatus, 401);
    assert.equal(error.diagnostics.cliApiErrorStatusState, "reported");
    assert.equal(error.diagnostics.cliPrecedingAssistantError, null);
    assert.equal(error.diagnostics.cliPrecedingAssistantErrorState, "not_observed");
    assert.equal(error.diagnostics.phase, "inference");
    assert.equal(error.diagnostics.cleanupStatus, "close_observed");
    assert.doesNotMatch(error.message + JSON.stringify(error),
      /synthetic-sensitive|effectiveModelVerified|effectiveEffortVerified|api_error_status/);
    return true;
  });
  const pid = await waitForMarker(marker);
  await rejected;
  assertExited(assert, pid);
  assert.equal((await runner.run({ prompt: "next call works" }, signal())).answer, "next call works");
});

function diagnosticFrames(category, status) {
  return [
    { type: "assistant", parent_tool_use_id: null, error: category,
      message: { role: "assistant", model: "<synthetic>",
        content: [{ type: "text", text: "synthetic-sensitive-error-body" }] } },
    { type: "result", subtype: "success", is_error: true, api_error_status: status,
      result: "synthetic-sensitive-terminal-error", settings: { secret: "synthetic-sensitive" } },
  ];
}

test("error observations stay isolated across concurrent and subsequent invocations", async t => {
  const { binary } = await fixture(t);
  const runner = makeRunner(t, binary);
  await Promise.all([["rate_limit", 429], ["authentication_failed", 401]].map(async ([category, status]) => {
    await assert.rejects(runner.run({ model: "opus", effort: "xhigh",
      prompt: JSON.stringify({ scenario: "progress", frames: diagnosticFrames(category, status) }),
    }, signal()), error => {
      assert.equal(error.diagnostics.cliApiErrorStatus, status);
      assert.equal(error.diagnostics.cliApiErrorStatusState, "reported");
      assert.equal(error.diagnostics.cliPrecedingAssistantError, category);
      assert.equal(error.diagnostics.cliPrecedingAssistantErrorState, "reported");
      assert.equal(error.diagnostics.responseEventCount, 0);
      assert.equal(error.diagnostics.retryEventCount, 0);
      assert.equal(error.diagnostics.cleanupStatus, "close_observed");
      assert.doesNotMatch(error.message + JSON.stringify(error), /synthetic-sensitive|<synthetic>/);
      return true;
    });
  }));
  const result = await runner.run({ prompt: "still usable" }, signal());
  assert.equal(result.answer, "still usable");
  assert.equal(result.metadata.settingsEvidence.status, "verified");
  assert.doesNotMatch(JSON.stringify(result), /cliApiError|cliPreceding/);
});

test("cleanup failure, later cancellation and buffered output preserve first error observations", async t => {
  const { binary } = await fixture(t);
  const controller = new AbortController();
  const originalKill = process.kill;
  t.mock.method(process, "kill", function (target, signalName) {
    if (target < 0 && signalName === "SIGTERM") {
      controller.abort();
      throw Object.assign(new Error("synthetic-sensitive-cleanup-error"), { code: "EPERM" });
    }
    return originalKill.call(process, target, signalName);
  });
  const frames = [...diagnosticFrames("rate_limit", 429), ...diagnosticFrames("billing_error", 402)];
  await assert.rejects(makeRunner(t, binary).run({
    prompt: JSON.stringify({ scenario: "progress", frames }),
  }, controller.signal), error => {
    assert.equal(error.message, "Claude process cleanup could not be confirmed.");
    assert.equal(error.diagnostics.failureCategory, "invalid_result");
    assert.equal(error.diagnostics.failureReason, "cli_error_result");
    assert.equal(error.diagnostics.cliApiErrorStatus, 429);
    assert.equal(error.diagnostics.cliPrecedingAssistantError, "rate_limit");
    assert.equal(error.diagnostics.cliApiErrorStatusState, "reported");
    assert.equal(error.diagnostics.cliPrecedingAssistantErrorState, "reported");
    assert.equal(error.diagnostics.cleanupStatus, "unconfirmed");
    assert.doesNotMatch(JSON.stringify(error), /synthetic-sensitive|billing_error/);
    return true;
  });
});

test("cancellation does not promote preceding CLI errors into a terminal cause", async t => {
  const { binary, directory } = await fixture(t);
  const marker = resolve(directory, "ready");
  const controller = new AbortController();
  const request = makeRunner(t, binary).run({ prompt: JSON.stringify({ scenario: "progress",
    frames: diagnosticFrames("rate_limit", 429).slice(0, 1), hang: true, marker,
  }) }, controller.signal);
  const rejected = assert.rejects(request, error => {
    assert.equal(error.diagnostics.failureCategory, "cancelled");
    assert.equal(error.diagnostics.cliApiErrorStatus, null);
    assert.equal(error.diagnostics.cliPrecedingAssistantError, null);
    assert.equal(error.diagnostics.cliApiErrorStatusState, "not_applicable");
    assert.equal(error.diagnostics.cliPrecedingAssistantErrorState, "not_applicable");
    assert.equal(error.diagnostics.cleanupStatus, "close_observed");
    assert.doesNotMatch(JSON.stringify(error), /rate_limit|synthetic-sensitive/);
    return true;
  });
  const pid = await waitForMarker(marker);
  controller.abort();
  await rejected;
  assertExited(assert, pid);
});

test("cleanup errors cannot overwrite the original declared-failure classification", async t => {
  const { binary, directory } = await fixture(t);
  const marker = resolve(directory, "ready");
  const originalKill = process.kill;
  t.mock.method(process, "kill", function (target, signalName) {
    if (target < 0 && signalName === "SIGTERM") {
      throw Object.assign(new Error("synthetic-sensitive-cleanup"), { code: "EPERM" });
    }
    return originalKill.call(process, target, signalName);
  });
  const request = makeRunner(t, binary).run({ prompt: JSON.stringify({ scenario: "result-frame", marker,
    frame: { type: "result", subtype: "error_max_turns", is_error: true,
      errors: ["synthetic-sensitive-cause"], result: "synthetic-sensitive-partial-answer" },
  }) }, signal());
  const rejected = assert.rejects(request, error => {
    assert.equal(error.message, "Claude process cleanup could not be confirmed.");
    assert.equal(error.diagnostics.failureCategory, "invalid_result");
    assert.equal(error.diagnostics.failureReason, "cli_error_result");
    assert.equal(error.diagnostics.cliResultSubtype, "error_max_turns");
    assert.equal(error.diagnostics.phase, "inference");
    assert.equal(error.diagnostics.exitObserved, false);
    assert.equal(error.diagnostics.closeObserved, false);
    assert.equal(error.diagnostics.cleanupStatus, "unconfirmed");
    assert.doesNotMatch(error.message + JSON.stringify(error.diagnostics), /synthetic-sensitive/);
    return true;
  });
  const pid = await waitForMarker(marker);
  await rejected;
  assertExited(assert, pid);
});

test("already cancelled requests do not start the executable", async (t) => {
  const { directory } = await fixture(t);
  const runner = makeRunner(t, resolve(directory, "missing"));
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(runner.run({ prompt: "hi" }, controller.signal), /cancelled/);
});

for (const scenario of ["hang", "ignore-term", "output-hang"]) {
  test(`timeout terminates ${scenario} child before returning`, async (t) => {
    const { binary, directory } = await fixture(t);
    const runner = makeRunner(t, binary, 1_000);
    const marker = resolve(directory, "ready");
    const request = runner.run({ prompt: JSON.stringify({ scenario, marker }) }, signal());
    const rejected = assert.rejects(request, (error) => {
      assert.ok(error instanceof ClaudeExecutionError);
      assert.equal(error.message, "Claude request timed out.");
      const diagnostics = error.diagnostics;
      assert.equal(diagnostics.failureCategory, "timeout");
      assert.equal(diagnostics.timeoutMs, 1_000);
      assert.ok(diagnostics.elapsedMs >= 1_000);
      assert.equal(diagnostics.exitObserved, false);
      assert.equal(diagnostics.exitCode, null);
      assert.equal(diagnostics.exitSignal, null);
      assert.equal(diagnostics.closeObserved, false);
      assert.equal(diagnostics.cleanupStatus, "close_observed");
      if (scenario === "output-hang") {
        assert.ok(diagnostics.stdoutBytes > 0);
        assert.ok(diagnostics.stderrBytes > 0);
        assert.ok(diagnostics.firstStdoutMs >= 0);
        assert.ok(diagnostics.firstStdoutMs <= diagnostics.elapsedMs);
      } else {
        assert.ok(diagnostics.stdoutBytes > 0);
        assert.equal(diagnostics.stderrBytes, 0);
        assert.ok(diagnostics.firstStdoutMs >= 0);
      }
      assert.equal(diagnostics.phase, "inference");
      assert.doesNotMatch(JSON.stringify(diagnostics), /synthetic-sensitive|partial answer/);
      return true;
    });
    const pid = await waitForMarker(marker);
    await rejected;
    assertExited(assert, pid);
  });
}

test("cancellation terminates an active request and leaves other calls usable", async (t) => {
  const { binary, directory } = await fixture(t);
  const runner = makeRunner(t, binary);
  const marker = resolve(directory, "ready");
  const controller = new AbortController();
  const request = runner.run({ prompt: JSON.stringify({ scenario: "ignore-term", marker }) },
    controller.signal);
  const rejected = assert.rejects(request, /cancelled/);
  const pid = await waitForMarker(marker);
  controller.abort();
  await rejected;
  assertExited(assert, pid);
  assert.equal((await runner.run({ prompt: "another request" }, signal())).answer, "another request");
});

test("verified CLI-applied settings bracket one prompt and precede EOF", async (t) => {
  const { binary, directory } = await fixture(t);
  const trace = resolve(directory, "trace");
  const result = await makeRunner(t, binary).run({
    prompt: JSON.stringify({ scenario: "inspect", trace }), model: "opus", effort: "high",
  }, signal());
  assert.equal(result.metadata.effectiveModelVerified, true);
  assert.equal(result.metadata.effectiveEffortVerified, true);
  assert.deepEqual(result.metadata.settingsEvidence, {
    scope: "cli_applied_session", status: "verified",
    before: { model: "claude-opus-5-5", effort: "high" },
    after: { model: "claude-opus-5-5", effort: "high" },
    answerModelIds: ["claude-opus-5-5"], sessionCorrelated: true,
    requestedModelMatch: "alias_unchecked", requestedEffortMatched: true,
    providerAttested: false, reasoningAllocationVerified: false,
  });
  assert.deepEqual(JSON.parse(await readFile(trace, "utf8")), {
    initialized: 1, settingsReads: 2, userMessages: 1,
    initializePayload: { subtype: "initialize", hooks: {}, sdkMcpServers: [] },
  });
  assert.doesNotMatch(JSON.stringify(result.metadata), /synthetic-sensitive|session_id|settings"/);
});

test("incremental UTF-8 and CRLF frames preserve the exact answer", async (t) => {
  const { binary } = await fixture(t, { chunked: true });
  const prompt = JSON.stringify({ text: "한국어 🌱\nsecond line", chunked: true });
  const result = await makeRunner(t, binary).run({ prompt }, signal());
  assert.equal(result.answer, prompt);
  assert.equal(result.metadata.settingsEvidence.status, "verified");
});

for (const fault of ["wrong-id", "duplicate-control", "initialize-error", "result-before-prompt",
  "duplicate-init", "duplicate-result", "late-assistant", "after-exit"]) {
  test(`native protocol ${fault} fails safely and preserves subsequent calls`, async (t) => {
    const { binary } = await fixture(t, { fault });
    await assert.rejects(makeRunner(t, binary).run({ prompt: "synthetic-sensitive answer" }, signal()),
      error => {
        assert.ok(error instanceof ClaudeExecutionError);
        assert.equal(error.diagnostics.failureCategory, "protocol");
        assert.equal(error.diagnostics.cleanupStatus, "close_observed");
        assert.doesNotMatch(error.message + JSON.stringify(error.diagnostics), /synthetic-sensitive/);
        return true;
      });
    const { binary: usable } = await fixture(t);
    assert.equal((await makeRunner(t, usable).run({ prompt: "usable" }, signal())).answer, "usable");
  });
}

for (const [request, options, category, phase] of [
  [{ scenario: "tool-request" }, {}, "protocol", "inference"],
  [{ scenario: "tool-use" }, {}, "protocol", "inference"],
  [{ fault: "result-then-invalid" }, {}, "invalid_result", "settings_after"],
  [{ fault: "truncated-utf8" }, {}, "invalid_result", "closing"],
  [{ fault: "unterminated-line" }, {}, "invalid_result", "closing"],
  [{ scenario: "large-answer" }, {}, "stdout_limit", "inference"],
  [{}, { fault: "before-overflow" }, "stdout_limit", "settings_before"],
  [{ fault: "after-overflow" }, {}, "stdout_limit", "settings_after"],
]) {
  test(`rejects ${request.scenario ?? request.fault ?? options.fault} without releasing an answer`, async (t) => {
    const { binary } = await fixture(t, options);
    const updates = [];
    await assert.rejects(makeRunner(t, binary).run({ prompt: JSON.stringify(request) }, signal(),
      value => { updates.push(value); }),
      error => {
        assert.ok(error instanceof ClaudeExecutionError);
        assert.equal(error.diagnostics.failureCategory, category);
        assert.equal(error.diagnostics.phase, phase);
        assert.equal(error.diagnostics.failureReason, {
          "result-then-invalid": "invalid_json", "truncated-utf8": "invalid_utf8",
          "unterminated-line": "incomplete_frame",
        }[request.fault ?? options.fault] ?? null);
        assert.equal(error.diagnostics.cliResultSubtype, null);
        assert.equal(error.diagnostics.cleanupStatus, "close_observed");
        assert.doesNotMatch(error.message + JSON.stringify(error.diagnostics), /synthetic-sensitive|xxxx/);
        return true;
      });
    const count = updates.length;
    await delay(1100);
    assert.equal(updates.length, count);
  });
}

for (const [fault, phase] of [
  ["initialize-hang", "initialize"], ["before-hang", "settings_before"],
  ["after-hang", "settings_after"], ["closing-hang", "closing"],
]) {
  for (const operation of ["timeout", "cancel"]) {
    test(`${operation} during ${phase} discards answers and cleans its process`, async (t) => {
      const { binary, directory } = await fixture(t, directory => ({
        fault, marker: resolve(directory, "ready"),
      }));
      const controller = new AbortController();
      const runner = makeRunner(t, binary, operation === "timeout" ? 1000 : 5000);
      const updates = [];
      const rejected = assert.rejects(runner.run({ prompt: "synthetic-sensitive answer" },
        controller.signal, value => { updates.push(value); }), error => {
        assert.ok(error instanceof ClaudeExecutionError);
        assert.equal(error.diagnostics.failureCategory, operation === "timeout" ? "timeout" : "cancelled");
        assert.equal(error.diagnostics.phase, phase);
        assert.equal(error.diagnostics.cleanupStatus, "close_observed");
        assert.doesNotMatch(JSON.stringify(error.diagnostics), /synthetic-sensitive|session_id/);
        if (phase === "initialize") {
          assert.equal(error.diagnostics.stdoutBytes, 0);
          assert.equal(error.diagnostics.firstStdoutMs, null);
        } else assert.ok(error.diagnostics.stdoutBytes > 0);
        assert.equal(error.diagnostics.responseEventCount,
          phase === "settings_after" || phase === "closing" ? 2 : 0);
        assert.equal(error.diagnostics.retryEventCount, 0);
        return true;
      });
      const pid = await waitForMarker(resolve(directory, "ready"));
      if (operation === "cancel") controller.abort();
      await rejected;
      assertExited(assert, pid);
      const count = updates.length;
      await delay(1100);
      assert.equal(updates.length, count);
    });
  }
}

test("a descendant holding stdout cannot keep a timed-out request alive", async (t) => {
  const { binary, directory } = await fixture(t);
  const runner = makeRunner(t, binary, 1_000);
  const marker = resolve(directory, "ready");
  const rejected = assert.rejects(runner.run({ prompt: JSON.stringify({
    scenario: "descendant", marker,
  }) }, signal()), (error) => {
    assert.equal(error.message, "Claude request timed out.");
    assert.equal(error.diagnostics.failureCategory, "timeout");
    assert.equal(error.diagnostics.exitObserved, true);
    assert.equal(error.diagnostics.exitCode, 0);
    assert.equal(error.diagnostics.exitSignal, null);
    assert.equal(error.diagnostics.closeObserved, false);
    assert.ok(error.diagnostics.stdoutBytes > 0);
    assert.equal(error.diagnostics.cleanupStatus, "close_observed");
    return true;
  });
  await waitForMarker(marker);
  await rejected;
});

test("cleanup failure retains the initial boundary instead of a wrapper-induced exit", async (t) => {
  const { binary, directory } = await fixture(t);
  const runner = makeRunner(t, binary);
  const marker = resolve(directory, "ready");
  const controller = new AbortController();
  const request = runner.run({ prompt: JSON.stringify({ scenario: "hang", marker }) },
    controller.signal);
  const rejected = assert.rejects(request, (error) => {
    assert.equal(error.message, "Claude process cleanup could not be confirmed.");
    assert.equal(error.diagnostics.failureCategory, "cancelled");
    assert.equal(error.diagnostics.exitObserved, false);
    assert.equal(error.diagnostics.exitSignal, null);
    assert.equal(error.diagnostics.closeObserved, false);
    assert.equal(error.diagnostics.cleanupStatus, "unconfirmed");
    return true;
  });
  const pid = await waitForMarker(marker);
  const originalKill = process.kill;
  const mock = t.mock.method(process, "kill", function (target, signalName) {
    if (target === -pid && signalName === "SIGTERM") {
      throw Object.assign(new Error("synthetic-sensitive failure"), { code: "EPERM" });
    }
    return originalKill.call(process, target, signalName);
  });
  controller.abort();
  mock.mock.restore();
  await rejected;
  assertExited(assert, pid);
});

test("cleanup failure after normal close discards the answer and reports the cleanup boundary", async (t) => {
  const { binary } = await fixture(t);
  const runner = makeRunner(t, binary);
  const originalKill = process.kill;
  t.mock.method(process, "kill", function (target, signalName) {
    if (target < 0 && signalName === "SIGKILL") {
      throw Object.assign(new Error("synthetic-sensitive failure"), { code: "EPERM" });
    }
    return originalKill.call(process, target, signalName);
  });
  await assert.rejects(runner.run({ prompt: "synthetic-sensitive answer" }, signal()), (error) => {
    assert.equal(error.message, "Claude process cleanup could not be confirmed.");
    assert.equal(error.diagnostics.failureCategory, "cleanup");
    assert.equal(error.diagnostics.exitObserved, true);
    assert.equal(error.diagnostics.exitCode, 0);
    assert.equal(error.diagnostics.exitSignal, null);
    assert.equal(error.diagnostics.closeObserved, true);
    assert.equal(error.diagnostics.cleanupStatus, "unconfirmed");
    assert.doesNotMatch(JSON.stringify(error), /synthetic-sensitive/);
    return true;
  });
});

test("concurrent requests keep answers separate", async (t) => {
  const { binary } = await fixture(t);
  const runner = makeRunner(t, binary);
  const results = await Promise.all(["first", "second", "third"].map((prompt) =>
    runner.run({ prompt }, signal())));
  assert.deepEqual(results.map((result) => result.answer), ["first", "second", "third"]);
});

test("shutdown terminates all active children and prevents new calls", async (t) => {
  const { binary, directory } = await fixture(t);
  const runner = makeRunner(t, binary);
  const markers = [resolve(directory, "one"), resolve(directory, "two")];
  const rejected = markers.map((marker) => assert.rejects(runner.run({
    prompt: JSON.stringify({ scenario: "ignore-term", marker }),
  }, signal()), /cancelled/));
  const pids = await Promise.all(markers.map(waitForMarker));
  await runner.close();
  await Promise.all(rejected);
  pids.forEach((pid) => assertExited(assert, pid));
  await assert.rejects(runner.run({ prompt: "hi" }, signal()), /cancelled/);
  await runner.close();
});
