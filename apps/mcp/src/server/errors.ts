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
  self_action_refused: 'forbidden',
  unauthenticated: 'forbidden',
};

/** Map an action failure code to the tool error it should surface as. */
export function toolErrorFromAction(code: ActionError, message: string): McpToolError {
  return new McpToolError(ACTION_ERROR_TO_TOOL_ERROR[code], message);
}

/**
 * Unwrap an `ActionOutcome`: returns the value or throws the mapped `McpToolError`.
 * The action's message is written by our domain code, never by recorded content.
 */
export function unwrapAction<T>(outcome: ActionOutcome<T>): T {
  if (outcome.ok) {
    return outcome.value;
  }
  throw toolErrorFromAction(outcome.code, outcome.message);
}

/** The maximum message length surfaced to the model. */
export const MAX_ERROR_MESSAGE_CHARS = 300;
