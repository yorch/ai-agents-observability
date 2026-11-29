import pino, { type DestinationStream, type Logger } from 'pino';

/**
 * Structured logging with credential redaction (docs/mcp/DESIGN.md section 5, "Token
 * theft/replay": logs never contain tokens).
 *
 * Two layers, because redaction by key name is a safety net and not a design:
 *  1. Call sites log identifiers (request id, user id, client id, tool name, status),
 *     never request or response bodies, headers, query strings or tool arguments.
 *  2. The pino `redact` list below censors the credential-bearing keys anywhere they
 *     could still appear (a logged error object, a header map, a form body).
 */

const SECRET_KEYS = [
  'authorization',
  'cookie',
  'set-cookie',
  'code',
  'code_verifier',
  'refresh_token',
  'access_token',
  'confirm_token',
  'approval_nonce',
  'token',
  'client_secret',
] as const;

/** Paths pino censors: each secret key at the top level, one level down and in headers. */
export const REDACT_PATHS: string[] = [
  ...SECRET_KEYS.flatMap((k) => [
    k,
    `*.${k}`,
    `headers.${k}`,
    `req.headers.${k}`,
    `res.headers.${k}`,
    `*.headers.${k}`,
  ]),
  // Keys with a dash need bracket notation in pino's path syntax.
  'headers["set-cookie"]',
  'req.headers["set-cookie"]',
];

export const REDACT_CENSOR = '[redacted]';

export type McpLogger = Pick<Logger, 'info' | 'warn' | 'error' | 'debug' | 'child'>;

export type CreateLoggerOptions = {
  level: string;
  /** Human-readable output (development only). */
  pretty?: boolean;
  /** Tests capture output here. */
  destination?: DestinationStream;
};

export function createLogger(opts: CreateLoggerOptions): Logger {
  const options = {
    level: opts.level,
    redact: { censor: REDACT_CENSOR, paths: REDACT_PATHS },
    // Never serialise a request or response object wholesale.
    serializers: { err: pino.stdSerializers.err },
  };
  if (opts.destination) {
    return pino(options, opts.destination);
  }
  return pino({
    ...options,
    ...(opts.pretty ? { transport: { target: 'pino-pretty' } } : {}),
  });
}

/** A child logger carrying the request id (and anything else stable for the request). */
export function requestLogger(
  base: McpLogger,
  fields: { request_id: string } & Record<string, string | number | undefined>,
): McpLogger {
  return base.child(fields);
}

/**
 * Error names whose messages are written by our own code (never by a driver), so the
 * message is safe to log verbatim.
 */
const OWN_ERROR_NAMES: ReadonlySet<string> = new Set(['McpToolError', 'ActionError']);
const SAFE_CODE_RE = /^[A-Za-z0-9_.-]{1,40}$/;

/**
 * Cut a thrown value down to what is safe to log: its class and a short code (Prisma
 * `P2002`, Node `ECONNREFUSED`). The message is kept only for our own error classes;
 * a Prisma or driver message can embed the bound parameters of the failing statement
 * (an email, a justification), so for every other error it is replaced by a generic
 * line. Never log `err.message` of a third-party error.
 */
export function safeError(err: unknown): { name: string; message: string; code?: string } {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    const safeCode = typeof code === 'string' && SAFE_CODE_RE.test(code) ? code : undefined;
    const own = OWN_ERROR_NAMES.has(err.name);
    return {
      ...(safeCode ? { code: safeCode } : {}),
      message: own ? err.message.slice(0, 300) : 'message withheld (may embed request data)',
      name: err.name.slice(0, 80),
    };
  }
  return { message: 'non-Error value thrown', name: 'NonError' };
}
