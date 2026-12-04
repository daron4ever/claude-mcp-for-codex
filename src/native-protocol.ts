import { randomUUID } from "node:crypto";
import { z } from "zod";
import { modelSchema, effortSchema } from "./config.js";

const reportedModelIdSchema = modelSchema
  .regex(/^claude-[a-zA-Z0-9][a-zA-Z0-9._:-]*$/)
  .refine((id) => id.trim() === id);
const appliedSchema = z.object({ model: reportedModelIdSchema, effort: effortSchema });
type Applied = z.infer<typeof appliedSchema>;
type Readback = { status: "available"; settings: Applied } |
  { status: "unavailable" | "invalid"; settings: null };

const resetTimeSchema = z.number().int().min(0).max(253_402_300_799);
const warningSchema = z.object({
  code: z.enum(["usage_limit", "usage_credits_required", "usage_limit_warning",
    "rate_limit", "billing_error", "fast_mode_unavailable", "fast_mode_cooldown"]),
  message: z.string().min(1).max(512),
  resetsAt: resetTimeSchema.nullable(),
});
type ClaudeWarning = z.infer<typeof warningSchema>;
const limitStatusSchema = z.enum(["allowed", "allowed_warning", "rejected"]);
type LimitInfo = { status: z.infer<typeof limitStatusSchema>; creditsRequired: boolean;
  resetsAt: number | null; session: string };
const fastModeReasonSchema = z.enum(["free", "preference", "extra_usage_disabled",
  "network_error", "unknown", "not_first_party", "disabled_by_env", "model_not_allowed",
  "sdk_opt_in_required", "pending"]);

export const outputSchema = z.object({
  answer: z.string().min(1),
  metadata: z.object({
    requestedModel: modelSchema.nullable()
      .describe("Model passed to the CLI; null delegates to the CLI default."),
    requestedEffort: effortSchema.nullable()
      .describe("Effort passed to the CLI; null delegates to the CLI default."),
    requestedFastMode: z.boolean()
      .describe("Fast mode requested in CLI settings, not verified activation or speed."),
    warnings: z.array(warningSchema).max(2).optional()
      .describe("Sanitized CLI usage-limit or fast-mode notices; a successful answer remains valid."),
    cliReportedModelIds: z.array(reportedModelIdSchema).max(16)
      .describe("Aggregate modelUsage keys, which may include auxiliary models."),
    modelUsageStatus: z.enum(["reported", "unavailable", "invalid"]),
    effectiveModelVerified: z.boolean()
      .describe("Verified only within settingsEvidence.scope, not provider-attested."),
    effectiveEffortVerified: z.boolean()
      .describe("Verified CLI-applied session effort, not provider reasoning allocation."),
    settingsEvidence: z.object({
      scope: z.literal("cli_applied_session"),
      status: z.enum(["verified", "unavailable", "invalid", "mismatch"]),
      before: appliedSchema.nullable(),
      after: appliedSchema.nullable(),
      answerModelIds: z.array(reportedModelIdSchema).max(16),
      sessionCorrelated: z.boolean(),
      requestedModelMatch: z.enum([
        "exact", "different", "alias_unchecked", "cli_default", "unavailable",
      ]),
      requestedEffortMatched: z.boolean().nullable(),
      providerAttested: z.literal(false),
      reasoningAllocationVerified: z.literal(false),
    }),
  }),
});
export type ClaudeResult = z.infer<typeof outputSchema>;
export type ProtocolPhase = "initialize" | "settings_before" | "inference" |
  "settings_after" | "closing";
export type ProtocolActivity = "response" | "retry";

const cliResultSubtypeSchema = z.enum([
  "success", "error_during_execution", "error_max_turns", "error_max_budget_usd",
  "error_max_structured_output_retries",
]);
export type CliResultSubtype = z.infer<typeof cliResultSubtypeSchema>;
// Published SDK categories only; never classify by searching error text.
const cliAssistantErrorSchema = z.enum([
  "authentication_failed", "oauth_org_not_allowed", "account_on_hold", "verification_required",
  "billing_error", "rate_limit", "overloaded", "invalid_request", "model_not_found",
  "server_error", "unknown", "max_output_tokens", "cloud_credential_error",
]);
type CliAssistantError = z.infer<typeof cliAssistantErrorSchema>;
type AssistantErrorState = "reported" | "not_observed" | "unrecognized" | "invalid" |
  "uncorrelated" | "conflicting" | "superseded";
export type CliErrorEvidence = {
  cliApiErrorStatus: number | null;
  cliApiErrorStatusState: "reported" | "explicit_null" | "missing" | "invalid" | "not_applicable";
  cliPrecedingAssistantError: CliAssistantError | null;
  cliPrecedingAssistantErrorState: AssistantErrorState | "not_applicable";
  usageLimitWarning?: ClaudeWarning;
  fastModeWarning?: ClaudeWarning;
};
export type InvalidResultReason = "invalid_utf8" | "invalid_json" | "invalid_frame" |
  "invalid_result_shape" | "cli_error_result" | "incomplete_frame" | "unexpected_exception";
export type ResultFailureDetails = {
  failureReason: InvalidResultReason;
  cliResultSubtype: CliResultSubtype | null;
  suppressUsageLimitWarning?: boolean;
} & Partial<CliErrorEvidence>;

export class NativeProtocolError extends Error {
  constructor(
    message: string,
    readonly category: "protocol" | "invalid_result" = "protocol",
    readonly details?: ResultFailureDetails,
  ) {
    super(message);
    this.name = "NativeProtocolError";
  }
}

const recordSchema = z.record(z.string(), z.unknown());
const controlSchema = z.object({
  request_id: z.string(), subtype: z.enum(["success", "error"]),
  response: z.unknown().optional(),
});
const resultSchema = z.object({
  type: z.literal("result"), subtype: z.literal("success"),
  is_error: z.literal(false), result: z.string().min(1),
  modelUsage: z.unknown().optional(),
});
const modelUsageSchema = z.record(reportedModelIdSchema, z.object({}))
  .refine((usage) => Object.keys(usage).length <= 16);
const sessionSchema = z.string().min(1).max(256);
const apiErrorStatusSchema = z.number().int().min(100).max(599);
const assistantMessageSchema = z.object({
  role: z.literal("assistant"),
  model: reportedModelIdSchema,
  content: z.array(z.union([
    z.object({ type: z.literal("text"), text: z.string() }),
    z.object({ type: z.literal("thinking"), thinking: z.string() }),
    z.object({ type: z.literal("redacted_thinking"), data: z.string() }),
  ])).min(1),
});
const retrySchema = z.object({
  attempt: z.number().int().min(1),
  max_retries: z.number().int().min(0),
  retry_delay_ms: z.number().int().min(0),
  error_status: z.number().int().min(100).max(599).nullable(),
  session_id: sessionSchema,
});

// Project only applied fields; full settings and error payloads are never retained.
function readback(payload: unknown): Readback {
  const root = recordSchema.safeParse(payload);
  if (payload === undefined) return { status: "unavailable", settings: null };
  if (!root.success) return { status: "invalid", settings: null };
  const value = root.data.applied;
  if (value === undefined) return { status: "unavailable", settings: null };
  const applied = recordSchema.safeParse(value);
  if (!applied.success) return { status: "invalid", settings: null };
  if (applied.data.model === undefined || applied.data.effort === undefined) {
    return { status: "unavailable", settings: null };
  }
  const parsed = appliedSchema.safeParse(value);
  return parsed.success ? { status: "available", settings: parsed.data } :
    { status: "invalid", settings: null };
}

// This object belongs to exactly one invocation. Process lifetime stays in ClaudeRunner.
export class NativeProtocol {
  phase: ProtocolPhase = "initialize";
  private readonly ids = { initialize: randomUUID(), before: randomUUID(), after: randomUUID() };
  private before: Readback = { status: "unavailable", settings: null };
  private after: Readback = { status: "unavailable", settings: null };
  private systemSession: string | undefined;
  private assistantSessions = new Set<string>();
  private resultSession: string | undefined;
  private answerModels = new Set<string>();
  private assistantObserved = false;
  private answerTextObserved = false;
  private initObserved = false;
  private evidenceInvalid = false;
  private evidenceMissing = false;
  // Independent of answer verification; no raw messages or extra session IDs retained.
  private precedingAssistantError: CliAssistantError | null = null;
  private precedingAssistantErrorState: AssistantErrorState = "not_observed";
  private result: {
    answer: string;
    modelIds: string[];
    modelUsageStatus: ClaudeResult["metadata"]["modelUsageStatus"];
    warnings: ClaudeWarning[];
  } | undefined;
  private limitInfo: LimitInfo | undefined;
  private fastFailureWarning: ClaudeWarning | undefined;

  constructor(
    private readonly prompt: string,
    private readonly model: string | undefined,
    private readonly effort: z.infer<typeof effortSchema> | undefined,
    private readonly send: (frame: Record<string, unknown>) => void,
    private readonly endInput: () => void,
    private readonly fastMode = false,
  ) {}

  start(): void {
    this.control(this.ids.initialize, { subtype: "initialize", hooks: {}, sdkMcpServers: [] });
  }

  private control(id: string, request: Record<string, unknown>): void {
    this.send({ type: "control_request", request_id: id, request });
  }

  private session(value: unknown): string | undefined {
    const parsed = sessionSchema.safeParse(value);
    if (parsed.success) return parsed.data;
    if (value === undefined || value === null || value === "") this.evidenceMissing = true;
    else this.evidenceInvalid = true;
    return undefined;
  }

  private hasPendingAssistantError(): boolean {
    return this.precedingAssistantErrorState !== "not_observed" &&
      this.precedingAssistantErrorState !== "superseded";
  }

  private clearAssistantError(state: AssistantErrorState): void {
    this.precedingAssistantError = null;
    this.precedingAssistantErrorState = state;
  }

  private observeLimit(frame: Record<string, unknown>): void {
    if (this.phase !== "inference") return;
    const session = sessionSchema.safeParse(frame.session_id);
    if (!session.success || this.systemSession !== undefined && session.data !== this.systemSession) return;
    const info = recordSchema.safeParse(frame.rate_limit_info);
    const status = limitStatusSchema.safeParse(info.success ? info.data.status : undefined);
    if (!info.success || !status.success) {
      if (this.limitInfo?.session === session.data) this.limitInfo = undefined;
      return;
    }
    const reset = resetTimeSchema.safeParse(info.data.resetsAt);
    this.limitInfo = {
      session: session.data, status: status.data,
      creditsRequired: status.data === "rejected" && info.data.errorCode === "credits_required",
      resetsAt: reset.success ? reset.data : null,
    };
  }

  private limitWarning(session: unknown, succeeded: boolean): ClaudeWarning | undefined {
    const info = this.limitInfo;
    if (info === undefined || info.status === "allowed" || info.session !== this.systemSession ||
      session !== info.session) return;
    const code = info.status === "allowed_warning" ? "usage_limit_warning" :
      info.creditsRequired ? "usage_credits_required" : "usage_limit";
    const notice = info.status === "allowed_warning" ? "Claude reports an approaching usage limit." :
      info.creditsRequired ? "Claude reports that included usage is exhausted and usage credits are required." :
        "Claude reports a usage limit was reached.";
    return {
      code, message: notice + (succeeded ? " An assessment was returned." : " No assessment was returned.") +
        (info.resetsAt === null ? "" : " CLI-reported reset: " +
          new Date(info.resetsAt * 1000).toISOString() + "."),
      resetsAt: info.resetsAt,
    };
  }

  usageLimitWarning(): ClaudeWarning | undefined {
    return this.limitWarning(this.systemSession, false);
  }

  failedFastModeWarning(): ClaudeWarning | undefined {
    return this.fastFailureWarning;
  }

  private fastModeWarning(frame: Record<string, unknown>, succeeded: boolean): ClaudeWarning | undefined {
    if (!this.fastMode || this.systemSession === undefined || frame.session_id !== this.systemSession) return;
    const outcome = succeeded ? "An assessment was returned" : "No assessment was returned";
    if (frame.fast_mode_state === "cooldown") return {
      code: "fast_mode_cooldown", resetsAt: null,
      message: "Fast mode hit its rate limit and is cooling down. " + outcome + "; " +
        "fast execution is not verified.",
    };
    if (frame.fast_mode_state !== undefined && frame.fast_mode_state !== "off") return;
    const reason = fastModeReasonSchema.safeParse(frame.fast_mode_disabled_reason);
    const messages: Record<z.infer<typeof fastModeReasonSchema>, string> = {
      free: "The account does not meet fast-mode eligibility requirements.",
      preference: "Organization policy has disabled fast mode.",
      extra_usage_disabled: "Usage credits are disabled for this account.",
      network_error: "Claude could not check fast-mode availability.",
      unknown: "Claude could not determine fast-mode availability.",
      not_first_party: "The provider does not offer fast mode.",
      disabled_by_env: "Fast mode is disabled by the environment or model region.",
      model_not_allowed: "Fast mode is not allowed for the selected model.",
      sdk_opt_in_required: "The CLI reports that fast mode was not opted into.",
      pending: "The fast-mode availability check is pending.",
    };
    if (!reason.success && frame.fast_mode_state !== "off") return;
    return {
      code: "fast_mode_unavailable", resetsAt: null,
      message: "Fast mode is unavailable. " + (reason.success ? messages[reason.data] :
        "The CLI reports fast mode is off.") + " " + outcome + ".",
    };
  }

  private observeAssistantError(frame: Record<string, unknown>): void {
    const hasError = frame.error !== undefined;
    const pending = this.hasPendingAssistantError();
    if (!hasError && !pending) return;
    if (frame.parent_tool_use_id !== null) {
      // Explicit auxiliary frames do not change main-session evidence.
      if (!sessionSchema.safeParse(frame.parent_tool_use_id).success && (hasError || pending)) {
        this.clearAssistantError("uncorrelated");
      }
      return;
    }
    const session = sessionSchema.safeParse(frame.session_id);
    if (!session.success || this.systemSession === undefined || session.data !== this.systemSession) {
      if (hasError || pending) this.clearAssistantError("uncorrelated");
      return;
    }
    if (!hasError) {
      if (assistantMessageSchema.safeParse(frame.message).success) {
        if (this.precedingAssistantErrorState !== "not_observed") {
          this.clearAssistantError("superseded");
        }
      } else if (pending) this.clearAssistantError("invalid");
      return;
    }
    // Synthetic API-error messages need not carry an ordinary answer-model ID.
    const message = recordSchema.safeParse(frame.message);
    if (!message.success || message.data.role !== "assistant") {
      this.clearAssistantError("invalid");
      return;
    }
    const category = cliAssistantErrorSchema.safeParse(frame.error);
    if (!category.success) {
      this.clearAssistantError(typeof frame.error === "string" ? "unrecognized" : "invalid");
      return;
    }
    if (this.precedingAssistantErrorState === "reported") {
      if (this.precedingAssistantError !== category.data) this.clearAssistantError("conflicting");
    } else if (!pending) {
      this.precedingAssistantError = category.data;
      this.precedingAssistantErrorState = "reported";
    }
    // Ambiguous evidence stays unavailable until a correlated response/retry supersedes it.
  }

  private errorEvidence(frame: Record<string, unknown>, subtype: CliResultSubtype): CliErrorEvidence {
    let cliApiErrorStatus: number | null = null;
    let cliApiErrorStatusState: CliErrorEvidence["cliApiErrorStatusState"] = "not_applicable";
    if (subtype === "success") {
      const status = apiErrorStatusSchema.safeParse(frame.api_error_status);
      if (!Object.hasOwn(frame, "api_error_status")) cliApiErrorStatusState = "missing";
      else if (frame.api_error_status === null) cliApiErrorStatusState = "explicit_null";
      else if (status.success) {
        cliApiErrorStatus = status.data;
        cliApiErrorStatusState = "reported";
      } else cliApiErrorStatusState = "invalid";
    }
    const session = sessionSchema.safeParse(frame.session_id);
    const correlated = session.success && this.systemSession !== undefined &&
      session.data === this.systemSession;
    const cliPrecedingAssistantErrorState = this.precedingAssistantErrorState === "reported" &&
      !correlated ? "uncorrelated" : this.precedingAssistantErrorState;
    const usageLimitWarning = this.limitWarning(frame.session_id, false);
    return {
      cliApiErrorStatus, cliApiErrorStatusState,
      cliPrecedingAssistantError: cliPrecedingAssistantErrorState === "reported" ?
        this.precedingAssistantError : null,
      cliPrecedingAssistantErrorState,
      ...(usageLimitWarning === undefined ? {} : { usageLimitWarning }),
      ...(this.fastFailureWarning === undefined ? {} : { fastModeWarning: this.fastFailureWarning }),
    };
  }

  receive(value: unknown): ProtocolActivity | undefined {
    const parsedFrame = recordSchema.safeParse(value);
    if (!parsedFrame.success || typeof parsedFrame.data.type !== "string") {
      throw new NativeProtocolError("Claude Code returned an invalid stream frame.", "invalid_result",
        { failureReason: "invalid_frame", cliResultSubtype: null });
    }
    const frame = parsedFrame.data;
    if (frame.type === "control_request") {
      throw new NativeProtocolError("Claude Code requested an unsupported operation.");
    }
    if (frame.type === "control_response") {
      const response = controlSchema.safeParse(frame.response);
      const id = this.phase === "initialize" ? this.ids.initialize :
        this.phase === "settings_before" ? this.ids.before :
          this.phase === "settings_after" ? this.ids.after : undefined;
      if (!response.success || id === undefined || response.data.request_id !== id) {
        throw new NativeProtocolError("Claude Code returned an unexpected control response.");
      }
      if (this.phase === "initialize") {
        if (response.data.subtype !== "success") {
          throw new NativeProtocolError("Claude Code could not initialize the native protocol.");
        }
        this.phase = "settings_before";
        this.control(this.ids.before, { subtype: "get_settings" });
      } else if (this.phase === "settings_before") {
        this.before = response.data.subtype === "success" ? readback(response.data.response) :
          { status: "unavailable", settings: null };
        this.phase = "inference";
        this.send({ type: "user", message: { role: "user", content: this.prompt },
          parent_tool_use_id: null });
      } else {
        this.after = response.data.subtype === "success" ? readback(response.data.response) :
          { status: "unavailable", settings: null };
        this.phase = "closing";
        this.endInput();
      }
      return;
    }
    if (frame.type === "rate_limit_event") {
      this.observeLimit(frame);
    } else if (frame.type === "system" && frame.subtype === "init") {
      if (this.phase !== "inference" || this.initObserved) {
        throw new NativeProtocolError("Claude Code returned an unexpected session initialization.");
      }
      this.initObserved = true;
      this.systemSession = this.session(frame.session_id);
    } else if (frame.type === "assistant") {
      if (this.phase !== "inference") {
        throw new NativeProtocolError("Claude Code returned an out-of-order assistant message.");
      }
      const message = recordSchema.safeParse(frame.message);
      if (message.success && Array.isArray(message.data.content) &&
        message.data.content.some((block: unknown) => {
          const parsed = recordSchema.safeParse(block);
          return parsed.success && ["tool_use", "server_tool_use"].includes(String(parsed.data.type));
        })) {
        throw new NativeProtocolError("Claude Code attempted an unsupported tool operation.");
      }
      this.observeAssistantError(frame);
      // Auxiliary messages never establish main-answer evidence.
      if (frame.parent_tool_use_id !== null) {
        if (frame.parent_tool_use_id === undefined) this.evidenceMissing = true;
        else if (!sessionSchema.safeParse(frame.parent_tool_use_id).success) this.evidenceInvalid = true;
        return;
      }
      if (frame.error !== undefined) {
        this.evidenceInvalid = true;
        return;
      }
      if (frame.message === undefined || message.success &&
        [message.data.role, message.data.model, message.data.content].includes(undefined)) {
        this.evidenceMissing = true;
        return;
      }
      const assistant = assistantMessageSchema.safeParse(frame.message);
      if (!assistant.success) {
        this.evidenceInvalid = true;
        return;
      }
      this.assistantObserved = true;
      this.answerTextObserved ||= assistant.data.content.some(block =>
        block.type === "text" && block.text.trim().length > 0);
      const session = this.session(frame.session_id);
      if (session !== undefined) this.assistantSessions.add(session);
      const model = assistant.data.model;
      if (this.answerModels.has(model) || this.answerModels.size < 16) this.answerModels.add(model);
      else this.evidenceInvalid = true;
      if (session !== undefined) return "response";
    } else if (frame.type === "result") {
      if (this.phase !== "inference" || this.result !== undefined) {
        throw new NativeProtocolError("Claude Code returned an out-of-order result.");
      }
      // The CLI also uses subtype=success with is_error=true for API errors.
      // Recognize only the declaration; raw bodies and unknown subtypes never
      // enter diagnostics. A declared failure is never an assessment.
      const correlatedResult = this.systemSession !== undefined && frame.session_id === this.systemSession;
      const warningScope = !correlatedResult && this.usageLimitWarning() !== undefined ?
        { suppressUsageLimitWarning: true } : {};
      this.fastFailureWarning = this.fastModeWarning(frame, false);
      const declaredError = cliResultSubtypeSchema.safeParse(frame.subtype);
      if (frame.is_error === true && declaredError.success) {
        const evidence = this.errorEvidence(frame, declaredError.data);
        const summary = [
          ...(evidence.cliApiErrorStatus === null ? [] :
            [`cliApiErrorStatus=${evidence.cliApiErrorStatus}`]),
          ...(evidence.cliPrecedingAssistantError === null ? [] :
            [`cliPrecedingAssistantError=${evidence.cliPrecedingAssistantError}`]),
        ];
        let message = `Claude Code reported an unsuccessful result (${declaredError.data}).`;
        if (declaredError.data === "success" && correlatedResult) {
          if (evidence.cliApiErrorStatus === 429) {
            message = "Claude reported a rate limit. No assessment was returned.";
          } else if (evidence.cliApiErrorStatus !== null) {
            message = `Claude reported an API error (HTTP ${evidence.cliApiErrorStatus}). ` +
              "No assessment was returned.";
          } else if (evidence.cliPrecedingAssistantError === "rate_limit") {
            message = "Claude reported a rate limit. No assessment was returned.";
          } else if (evidence.cliPrecedingAssistantError === "billing_error") {
            message = "Claude reported a billing error. No assessment was returned.";
          }
        }
        throw new NativeProtocolError(
          message + (summary.length === 0 ? "" : " " + summary.join(" ")),
          "invalid_result",
          { failureReason: "cli_error_result", cliResultSubtype: declaredError.data, ...evidence,
            ...warningScope },
        );
      }
      const result = resultSchema.safeParse(frame);
      if (!result.success) {
        throw new NativeProtocolError("Claude Code returned an invalid result envelope.",
          "invalid_result", { failureReason: "invalid_result_shape", cliResultSubtype: null,
            ...warningScope });
      }
      const usage = modelUsageSchema.safeParse(result.data.modelUsage);
      if (correlatedResult && this.limitInfo?.session === frame.session_id &&
        this.limitInfo?.status === "rejected") this.limitInfo = undefined;
      const modelIds = usage.success ? Object.keys(usage.data) : [];
      this.result = {
        answer: result.data.result, modelIds,
        modelUsageStatus: modelIds.length > 0 ? "reported" :
          result.data.modelUsage !== undefined && !usage.success ? "invalid" : "unavailable",
        warnings: [this.limitWarning(frame.session_id, true), this.fastModeWarning(frame, true)]
          .filter((warning): warning is ClaudeWarning => warning !== undefined),
      };
      this.resultSession = this.session(frame.session_id);
      this.phase = "settings_after";
      this.control(this.ids.after, { subtype: "get_settings" });
      if (this.resultSession !== undefined) return "response";
    } else if (frame.type === "system" && frame.subtype === "api_retry" &&
      this.phase === "inference") {
      const retry = retrySchema.safeParse(frame);
      if (retry.success) {
        if (this.hasPendingAssistantError()) {
          this.clearAssistantError(this.systemSession !== undefined &&
            retry.data.session_id === this.systemSession ? "superseded" : "uncorrelated");
        }
        return "retry";
      }
      if (this.hasPendingAssistantError()) this.clearAssistantError("invalid");
    }
    // Other notifications are ignored, but still consume the cumulative output budget.
  }

  discard(): void { this.result = undefined; }

  complete(): ClaudeResult {
    if (this.phase !== "closing" || this.result === undefined) {
      throw new NativeProtocolError("Claude Code closed before completing the native protocol.");
    }
    const before = this.before.settings;
    const after = this.after.settings;
    const sessionCorrelated = this.systemSession !== undefined && this.resultSession !== undefined &&
      this.assistantObserved && this.assistantSessions.size === 1 &&
      this.assistantSessions.has(this.systemSession) && this.resultSession === this.systemSession &&
      !this.evidenceMissing && !this.evidenceInvalid;
    const requestedModelMatch: ClaudeResult["metadata"]["settingsEvidence"]["requestedModelMatch"] =
      this.model === undefined ? "cli_default" : !this.model.startsWith("claude-") ?
        "alias_unchecked" : before === null ? "unavailable" :
          this.model === before.model ? "exact" : "different";
    const requestedEffortMatched = this.effort === undefined || before === null ? null :
      this.effort === before.effort;
    let status: ClaudeResult["metadata"]["settingsEvidence"]["status"] = "verified";
    if (this.before.status === "invalid" || this.after.status === "invalid" || this.evidenceInvalid) {
      status = "invalid";
    } else if (before === null || after === null || !this.assistantObserved || !this.answerTextObserved ||
      !this.initObserved ||
      this.evidenceMissing || this.answerModels.size === 0) {
      status = "unavailable";
    } else if (!sessionCorrelated || before.model !== after.model || before.effort !== after.effort ||
      this.answerModels.size !== 1 || !this.answerModels.has(before.model) ||
      requestedModelMatch === "different" || requestedEffortMatched === false) {
      status = "mismatch";
    }
    return {
      answer: this.result.answer,
      metadata: {
        requestedModel: this.model ?? null, requestedEffort: this.effort ?? null,
        requestedFastMode: this.fastMode,
        ...(this.result.warnings.length === 0 ? {} : { warnings: this.result.warnings }),
        cliReportedModelIds: this.result.modelIds, modelUsageStatus: this.result.modelUsageStatus,
        effectiveModelVerified: status === "verified", effectiveEffortVerified: status === "verified",
        settingsEvidence: {
          scope: "cli_applied_session", status, before, after,
          answerModelIds: [...this.answerModels], sessionCorrelated, requestedModelMatch,
          requestedEffortMatched, providerAttested: false, reasoningAllocationVerified: false,
        },
      },
    };
  }
}
