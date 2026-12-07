// @ai-agents-observability/oauth: OAuth 2.1 server functions shared by apps/mcp
// (endpoints, token minting) and apps/web (consent and step-up approval). Every
// function takes the Prisma client (or a transaction handle) as an argument; there
// is no module-level state, no process.env, and no Bun-only API, so it runs under
// Node 24 (web production) and Bun (mcp).

export * from './authorize';
export * from './clients';
export * from './codes';
export * from './confirmations';
export * from './consent';
export * from './crypto';
export type { DbClient, DbOrTx, McpAuditAction, Tx } from './db';
export { boundIp, boundUserAgent, MAX_AUDIT_IP_LENGTH, MAX_AUDIT_USER_AGENT_LENGTH } from './db';
export * from './errors';
export * from './gc';
export * from './redirect';
export * from './revocation';
export * from './tokens';
