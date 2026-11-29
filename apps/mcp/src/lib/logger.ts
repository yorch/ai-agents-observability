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
 * Cut a thrown value down to what is safe and useful to log: its class, a short
 * message and (for Prisma/Node errors) its code. Messages from our own code never
 * carry credentials; this also bounds third-party messages.
 */
export function safeError(err: unknown): { name: string; message: string; code?: string } {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    return {
      ...(typeof code === 'string' ? { code } : {}),
      message: err.message.slice(0, 300),
      name: err.name,
    };
  }
  return { message: String(err).slice(0, 300), name: 'NonError' };
}
