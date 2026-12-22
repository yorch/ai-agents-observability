/**
 * Server-side entry point: everything in the package barrel EXCEPT `keychain`,
 * so importing `@ai-agents-observability/auth/server` never loads the native
 * `keytar` module (apps/mcp, ingest, anything that has no OS keychain).
 */
export type { DeviceCodeStartResult, DevicePollResult } from './device-code';
export { pollDeviceFlow, startDeviceFlow } from './device-code';
export { GitHubProvider } from './github-provider';
export { getPrivateKey, getPublicKey, resetKeys, setKeysForTesting } from './keys';
export type {
  McpAccessClaims,
  McpAccessTokenPayload,
  McpKeyPair,
  McpPublicKey,
} from './mcp-keys';
export {
  buildJwks,
  loadKeyPair,
  loadPublicKey,
  MCP_ACCESS_KIND,
  MCP_ACCESS_TOKEN_TTL_S,
  MCP_ACCESS_TOKEN_TYP,
  MCP_CLOCK_SKEW_S,
  signMcpAccessToken,
  verifyMcpAccessJwt,
} from './mcp-keys';
export { NoopProvider } from './noop-provider';
export { hashPassword, verifyPassword } from './password';
export type { ExternalIdentity, IdentityProvider, TeamMembership } from './provider';
export type { AccessTokenPayload, OpaqueTokenPayload, RefreshRefusal } from './tokens';
export {
  accessTokenUser,
  endWebSessions,
  hashToken,
  issueAccessToken,
  issueHookToken,
  issueWebSession,
  RefreshTokenError,
  refreshTokenUser,
  revokeToken,
  rotateRefreshToken,
  verifyAccessToken,
  verifyOpaqueToken,
} from './tokens';
