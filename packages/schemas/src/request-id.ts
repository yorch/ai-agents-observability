/**
 * What an inbound `X-Request-Id` may look like before a service adopts it as its own.
 *
 * The header is caller-supplied. Adopted as it came, it went into every log line of the
 * request and back out in the response header: any length, any bytes. A short token of
 * safe characters is all a proxy or a sibling service ever sends.
 */
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

/** The supplied id when it is safe to adopt, otherwise a new one. */
export function acceptRequestId(supplied: string | null | undefined): string {
  return supplied && REQUEST_ID_RE.test(supplied) ? supplied : crypto.randomUUID();
}
