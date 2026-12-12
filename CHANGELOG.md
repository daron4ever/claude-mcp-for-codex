# Changelog

## 0.1.0 - Unreleased

- Report the loaded Opus fast-mode preference separately from user consent.
  Document when to reuse approval and when to send explicit `fast_mode: false`,
  including calls that use the default model. Runtime defaults are unchanged.

- Add optional per-call `fast_mode` for explicitly selected Opus models, off by default; preserve isolation and model/effort settings, reject non-Opus fast requests before launch, and report the requested mode without claiming verified activation or speed. Document separate usage-credit billing.

- Support a persistent Opus-only fast-mode default through `CLAUDE_OPUS_FAST_MODE`, with explicit per-call overrides and normal speed for other or unspecified models.

- Return bounded, session-correlated usage-limit warnings and supplied reset times; preserve terminal stopping conditions and failed-call fast-mode notices while distinguishing rate/billing failures from successful fallback and keeping assessment rejection, raw-error privacy and existing failure/cleanup diagnostics.

- Refresh the locked Hono and Hono Node server dependencies to patched compatible releases, clearing dependency audit findings without changing the MCP SDK or CI security gates.

- Raise the complete prompt allowance to 2,000,000 UTF-8 bytes and the bounded MCP stdin buffer to 16 MiB for JSON escaping; align consultation guidance and validate Unicode, escaped input and transport overflow while retaining output limits, deadlines, settings verification and explicit coverage limitations.

- Bundle an optional project-scoped `claude-consult` Codex skill for sanitized task context, argument selection, retained-response coverage and evidence reconciliation; document project installation while preserving existing MCP and project-policy boundaries.

- Add validated CLI-reported terminal status and correlated preceding assistant-error categories with explicit availability states to failure diagnostics; keep raw errors private and preserve assessment rejection, settings verification, first-failure snapshots and existing lifecycle limits.

- Classify API-error results with `subtype: "success"` and `is_error: true` as CLI-declared failures instead of invalid result shapes; preserve assessment rejection, private error text, settings verification and bounded cleanup.

- Update the MCP SDK to 1.32.2, Zod to 4.6.7 and affected transitive dependencies to clear dependency audit findings while preserving the existing CI security gates and stdio behavior.

- Distinguish UTF-8/JSON/frame/result failures and recognized unsuccessful CLI result declarations with safe diagnostic reasons and allowlisted subtypes, preserving fail-closed assessment handling, private error bodies, initial snapshots and existing lifecycle limits.

- Emit bounded content-free progress for supporting MCP clients and add observed response/retry timing to compact failure diagnostics; preserve deadlines, output capacity, privacy and CLI-applied settings verification. Codex UI display depends on client support.

- Allow an optional Claude request deadline up to 20 minutes, preserving the two-minute default and bounded cancellation/cleanup; document the corresponding MCP client timeout.
- Read native CLI-applied model/effort before and after each answer, correlate main-answer models and sessions, and scope verification flags explicitly to CLI-applied session evidence; provider attestation and reasoning allocation remain unverified. Preserve valid answers with false flags for unavailable, invalid or mismatched evidence.
- Require valid root-assistant attribution, role and answer-bearing content before verifying CLI-applied settings; malformed or thinking-only evidence cannot establish verification.
- Use bounded native stream-json control messages while preserving one prompt per process, tool restrictions, cancellation and cleanup; add safe protocol-phase failure diagnostics and controlled correlation/lifecycle regressions. The existing 1 MiB stdout cap now includes all verbose/control frames.

- Extend the opt-in context workflow with refreshed task snapshots, evidence and decision history, plus a synthetic request example; keep Claude stateless and read-only.
- Document optional Codex Code Mode result retention and bounded reads for long Claude responses, with session-lifetime and verification limitations.
- Document an opt-in Codex-led context-selection workflow with reusable AGENTS.md guidance and a synthetic prompt example; preserve tool-free Claude consultation and explicit context/verification limits.
- Add sanitized per-call failure timing, configured deadline, output byte counts and initial exit/close observations, with a separately labeled cleanup outcome; preserve short errors and never return partial assessments.
- Preserve answer text while adding requested model/effort, sanitized CLI-reported model IDs and explicit unverified effective-setting flags in text and structured MCP responses.
- Add a local stdio MCP server exposing `ask_claude` through the Claude Code CLI.
- Use existing CLI authentication and disable tool access and regular customization discovery for consultation calls.
- Add bounded process cleanup, safe errors, synthetic MCP tests, and a macOS/Linux CI workflow.
- Keep repeated and overlapping shutdown signals waiting for the same CLI cleanup operation.
- Include an MIT license and local Codex setup instructions.
- Add optional per-call Claude effort selection and document read-only review ownership and project/user configuration scopes.
- Resolve model and effort from tool arguments, then optional configured defaults; delegate unset fields to Claude Code.
- Document review-only `best`/`high` guidance overriding configured Opus 5.5/medium defaults.
