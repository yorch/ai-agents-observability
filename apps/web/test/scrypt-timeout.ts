/**
 * Timeout for web tests that reach the REAL `hashPassword` / `verifyPassword`
 * (production scrypt, ~1.4 s per call on a 2-vCPU CI runner, run concurrently
 * with every other workspace's suite). Mirrors
 * `packages/auth/test/scrypt-timeout.ts`; the cost parameters stay as they are
 * in production and the limit is sized for the loaded worst case instead.
 */
export const SCRYPT_TEST_TIMEOUT_MS = 60_000;
