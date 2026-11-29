/**
 * Per-test timeout for tests that run the REAL `hashPassword` / `verifyPassword`.
 *
 * Production scrypt (N=65536, r=8, p=1, ~64 MiB) costs ~1.4 s per call on a
 * 2-vCPU CI runner, and `turbo run test` runs every workspace's suite in
 * parallel, so a test doing two hashes plus two verifies was measured at 5.0 s
 * there and tripped vitest's default 5 s limit. The cost parameters are
 * security-critical and must not be lowered to make tests fast; the limit is
 * sized for the slowest legitimate case under load instead.
 */
export const SCRYPT_TEST_TIMEOUT_MS = 60_000;
