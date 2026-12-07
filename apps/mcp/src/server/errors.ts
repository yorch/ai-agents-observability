import type { ActionError, ActionOutcome } from '@ai-agents-observability/actions';
import type { McpToolErrorCode } from '@ai-agents-observability/schemas';

/**
 * A typed, model-visible tool failure (docs/mcp/DESIGN.md 4.5). It becomes a normal
 * `isError` tool result inside a 200 response.
 *
 * `message` is read by the model, so it must be FIXED text written by our code.
 * Never interpolate transcript text, titles, names or any other recorded content
 * into it. `data` must be small, JSON-safe and free of recorded text too.
 *
 * `insufficient_scope` is deliberately not a code: a scope failure is the HTTP 403
 * challenge, decided before any response bytes are written.
 */
export class McpToolError extends Error {
  readonly code: McpToolErrorCode;
  readonly data: unknown;

  constructor(code: McpToolErrorCode, message: string, data?: unknown) {
    super(message);
    this.name = 'McpToolError';
    this.code = code;
    this.data = data;
  }
}

export function isMcpToolError(err: unknown): err is McpToolError {
  return err instanceof McpToolError;
}

/**
 * How an action's typed failure surfaces over MCP. `insufficient_scope` cannot be a
 * 403 here (the response is already committed when an action runs), so it maps to
 * `forbidden`; the HTTP challenge is decided earlier, in the pipeline.
 */
export const ACTION_ERROR_TO_TOOL_ERROR: Readonly<Record<ActionError, McpToolErrorCode>> = {
  audit_unavailable: 'audit_unavailable',
  conflict: 'conflict',
  forbidden: 'forbidden',
  insufficient_scope: 'forbidden',
  invalid_input: 'invalid_input',
  last_admin: 'conflict',
  not_found: 'not_found',
  policy_denied: 'forbidden',
  rate_limited: 'rate_limited',
  self_action_refused: 'forbidden',
  unauthenticated: 'forbidden',
};

/**
 * FIXED text per action error code (REVIEW-tools F13). A domain function's own message may
 * echo caller-supplied text ("No account found for <email>", "Channel target rejected:
 * <reason>", an agent name, a PR number), and an error message reaches the model unfenced.
 * So the message is never relayed: it is chosen here from the code alone. The human-readable
 * domain message still reaches web users; MCP callers get the code and this text.
 */
export const ACTION_ERROR_MESSAGES: Readonly<Record<ActionError, string>> = {
  audit_unavailable: 'The audit log is unavailable; nothing was changed.',
  conflict: 'The request conflicts with the current state. Re-run the preview and try again.',
  forbidden: 'You are not allowed to do this.',
  insufficient_scope: 'You are not allowed to do this.',
  invalid_input:
    'The request was rejected as invalid. Check the arguments against the input schema.',
  last_admin: 'Refused: this would leave the organisation without an active admin.',
  not_found: 'The target was not found.',
  policy_denied: 'The server policy does not allow this change over MCP.',
  rate_limited: 'Rate limit reached for this action; retry later.',
  self_action_refused: 'You cannot perform this action on yourself or on your own request.',
  unauthenticated: 'You are not allowed to do this.',
};

/** Map an action failure code to the tool error it should surface as (fixed message). */
export function toolErrorFromAction(code: ActionError): McpToolError {
  return new McpToolError(ACTION_ERROR_TO_TOOL_ERROR[code], ACTION_ERROR_MESSAGES[code]);
}

/**
 * Unwrap an `ActionOutcome`: returns the value or throws the mapped `McpToolError`.
 * The action's own message is deliberately dropped (see {@link ACTION_ERROR_MESSAGES}).
 */
export function unwrapAction<T>(outcome: ActionOutcome<T>): T {
  if (outcome.ok) {
    return outcome.value;
  }
  throw toolErrorFromAction(outcome.code);
}

/** The maximum message length surfaced to the model. */
export const MAX_ERROR_MESSAGE_CHARS = 300;
