/**
 * MCP protocol revisions this server speaks (docs/mcp/DESIGN.md 1.2). The SDK itself
 * would also negotiate older revisions; we pin to these two so behaviour is the one we
 * tested and the `MCP-Protocol-Version` header means the same thing on every request.
 */
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18'] as const;
export const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

export function isSupportedProtocolVersion(v: string | null | undefined): boolean {
  return typeof v === 'string' && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(v);
}

/** JSON-RPC error codes used for HTTP-level rejections. */
export const RPC = {
  forbidden: -32001,
  insufficientScope: -32002,
  invalidRequest: -32600,
  methodNotAllowed: -32601,
  parseError: -32700,
  sessionNotFound: -32001,
  unauthorized: -32001,
} as const;

export type JsonRpcId = string | number | null;

/** A JSON-RPC error envelope as an HTTP `Response`. */
export function rpcError(
  status: number,
  code: number,
  message: string,
  opts: { id?: JsonRpcId; headers?: Record<string, string> } = {},
): Response {
  return new Response(
    JSON.stringify({ error: { code, message }, id: opts.id ?? null, jsonrpc: '2.0' }),
    {
      headers: { 'Content-Type': 'application/json', ...opts.headers },
      status,
    },
  );
}

export type ParsedMessage = {
  /** Present for requests (and responses); undefined for notifications. */
  id: JsonRpcId | undefined;
  method: string | undefined;
  params: unknown;
};

/**
 * Light structural read of a single JSON-RPC message, only to route the HTTP request
 * (initialize? tools/call?). The SDK transport validates the full message afterwards.
 */
export function readMessage(body: unknown): ParsedMessage | null {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return null;
  }
  const obj = body as { id?: unknown; method?: unknown; params?: unknown };
  const id =
    typeof obj.id === 'string' || typeof obj.id === 'number'
      ? obj.id
      : obj.id === null
        ? null
        : undefined;
  return {
    id,
    method: typeof obj.method === 'string' ? obj.method : undefined,
    params: obj.params,
  };
}
