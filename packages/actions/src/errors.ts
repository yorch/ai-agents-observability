import type { Denied } from '@ai-agents-observability/access';

/**
 * Typed domain errors for write actions. Domain code never throws framework
 * errors: web adapters map these to `notFound()` / `redirect()` / `ActionResult`,
 * mcp adapters map them to typed MCP errors (see {@link ACTION_ERROR_DISPOSITION}).
 */
export const ACTION_ERRORS = [
  'unauthenticated',
  'not_found',
  'forbidden',
  'insufficient_scope',
  'invalid_input',
  'conflict',
  'policy_denied',
  'self_action_refused',
  'last_admin',
  'audit_unavailable',
  'rate_limited',
] as const;

export type ActionError = (typeof ACTION_ERRORS)[number];

/** What a web adapter does with each error. mcp maps the same code to `McpToolError(code)`. */
export type WebDisposition = 'redirect_login' | 'not_found' | 'action_result';

export const ACTION_ERROR_DISPOSITION: Readonly<Record<ActionError, WebDisposition>> = {
  audit_unavailable: 'action_result',
  conflict: 'action_result',
  forbidden: 'not_found',
  insufficient_scope: 'not_found',
  invalid_input: 'action_result',
  last_admin: 'action_result',
  not_found: 'not_found',
  policy_denied: 'action_result',
  rate_limited: 'action_result',
  self_action_refused: 'action_result',
  unauthenticated: 'redirect_login',
};

/** Thrown inside a write transaction to roll it back; caught at the action boundary. */
export class ActionFailure extends Error {
  override readonly name = 'ActionFailure';
  readonly code: ActionError;

  constructor(code: ActionError, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.code = code;
  }
}

export function isActionFailure(err: unknown): err is ActionFailure {
  return err instanceof ActionFailure;
}

/** The access layer's refusal reasons are a subset of the action error codes. */
export function fromDenied(reason: Denied): ActionError {
  return reason;
}

export type ActionOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; code: ActionError; message: string };

export function actionOk<T>(value: T): ActionOutcome<T> {
  return { ok: true, value };
}

export function actionFail(
  code: ActionError,
  message: string,
): { ok: false; code: ActionError; message: string } {
  return { code, message, ok: false };
}

/** Converts a thrown {@link ActionFailure} into an outcome; rethrows anything else. */
export function outcomeFromThrown(err: unknown): { ok: false; code: ActionError; message: string } {
  if (isActionFailure(err)) {
    return actionFail(err.code, err.message);
  }
  throw err;
}
