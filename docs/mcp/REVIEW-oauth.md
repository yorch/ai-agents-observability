# M15 adversarial review: OAuth 2.1 AS, consent, step-up approval

Scope: `packages/oauth/src/**`, `packages/auth/src/mcp-keys.ts`, `apps/mcp/src/{oauth,auth}/**`,
`apps/mcp/src/lib/rate-limit.ts`, `apps/mcp/src/gc.ts`, `apps/web/src/app/oauth/**`,
`apps/web/src/app/me/settings/connections/**`, `apps/web/src/lib/{oauth-consent,session-cookie}.ts`,
`apps/web/src/proxy.ts`. I checked them against DESIGN sections 1, 4.3, 5 and REVIEW-design.
I wrote PoC scripts in the session scratchpad, not in the repo. They exercise
`parseRedirectUri`/`matchRedirectUri`, `clientIp` + `InMemoryRateLimiter`, and `sanitizeNext`.

Severity: **blocker** (must fix before merge), **major** (fix before enabling in production),
**minor** (hardening, or a deviation from the design).

---

## Findings

### MAJOR-1: The `just prod-up` deployment trusts a spoofable `X-Forwarded-For`. Anyone can bypass the per-IP limits and lock out other users

Evidence:
- `docker-compose.prod.yml:121-122` publishes `${MCP_PORT:-5000}:5000` on the host.
- `docker-compose.prod.yml:139` hard-codes `TRUSTED_PROXY_COUNT: "1"` under `environment:`. That value
  takes precedence over `env_file`, so an operator cannot correct it from `.env.production`.
- Only `docker-compose.traefik.yml:118` clears the port (`ports: !reset []`). `just prod-up`
  (Justfile:91) and `prod-source-up` do not include the traefik overlay.
- `apps/mcp/src/lib/rate-limit.ts:219-238` picks `entries[len - N]` from `X-Forwarded-For`. With N=1
  and no proxy in front, that entry is whatever the client sent. The PoC
  `clientIp(XFF:'203.0.113.9', 1, peer '198.51.100.7')` returns `203.0.113.9`.

Exploit:
1. Bypass every per-IP limit (register 10/h, authorize 60/min, token 30/min, unauthenticated `/mcp`)
   by sending a fresh random `X-Forwarded-For` value on each request. This opens unbounded DCR and
   authorization-request row creation (database growth).
2. Targeted lockout. The token failure bucket is keyed `token:fail:<client_id>:<ip>`
   (`apps/mcp/src/oauth/token.ts:69`). A `client_id` is public: it appears in every authorize URL.
   An attacker who knows a victim's egress IP sends 20 bad token requests with that IP in
   `X-Forwarded-For`. The victim's client then gets 429 for 15 minutes, and the attacker can repeat
   this. The same trick works against `register:ip`, `authorize:ip` and `token:ip`. F32 fixed this
   class of problem only for the default value, not for a configuration that is wrong.

Fix:
- Do not hard-code the value in `docker-compose.prod.yml`. Either set `TRUSTED_PROXY_COUNT: "0"`
  there and `"1"` in `docker-compose.traefik.yml`, or interpolate `${TRUSTED_PROXY_COUNT:?…}`.
- Bind the host port to loopback in prod (`127.0.0.1:${MCP_PORT}:5000`).
- At boot, log a loud warning when `trusted_proxy_count > 0` and requests arrive without
  `X-Forwarded-For`.
- Optional: add `TRUSTED_PROXY_CIDRS` and trust `X-Forwarded-For` only when the socket peer is
  inside it.

### MAJOR-2: The refresh grace window lets a stolen refresh token fork an undetected parallel branch for the family's whole lifetime

Evidence: `packages/oauth/src/tokens.ts:371-405`. Inside 30 s, a second presentation of a used parent
mints a **sibling** when no child of that parent has been used. Siblings are independent: each one is
later rotated with its own single-use consume (`:347-353`), and nothing ever revokes the other
branches.

Exploit: the attacker exfiltrates R1, for example from a shared credential file.
1. The legitimate client rotates R1 to R2 and has not yet used A2. Clients that refresh proactively
   often refresh first and call later, so this state is common.
2. Within 30 s the attacker presents R1 and receives sibling R2'. This is audited only as
   `MCP_TOKEN_REFRESH_RACE`, with "no alert" by design.
3. From then on the victim rotates R2→R3→… and the attacker rotates R2'→R3'→… Neither branch ever
   presents a used token, so **reuse detection never fires**. The attacker keeps access until the
   family's absolute deadline: 90 d, 30 d with `GITHUB_ALLOWED_ORG`, or 8 h for tier-2 families.

So the grace window cannot keep a token alive *indefinitely*, but it does turn a 30 s race into a
silent, family-lifetime persistence. Revoking the family from Connections does kill both branches.
The problem is that nothing tells the user to do so.

Fix: make the first use win.
- When any sibling, or that sibling's access token, is first used, revoke the other unused siblings
  of the same parent with reason `race_loser`.
- A later presentation of a `race_loser` row is reuse and revokes the whole family.

The legitimate "several processes sharing one store" case survives this, because those processes
converge on the store's latest token. Also:
- Alert on more than one `MCP_TOKEN_REFRESH_RACE` per family per day.
- Make the sibling cap atomic. The `children.length` read at `:374-378` happens before the parent
  lock at `:392`, so concurrent racers can exceed `MAX_REFRESH_SIBLINGS`. Take the lock first, then
  count.

### MAJOR-3: Remembered consent is a state-changing GET that any cross-site page can trigger. It never expires and survives "Revoke" on a family

Evidence:
- `apps/web/src/lib/oauth-consent.ts:267-290` calls `approveRememberedAuthorization` while the page
  renders. The page then calls `redirect()` (`apps/web/src/app/oauth/consent/page.tsx:43-46`).
- `cc_access` is `SameSite=Lax` (`session-cookie.ts:149-155`), so it is sent on a top-level
  cross-site GET.
- `recordConsent` refreshes `grantedAt` on every approval and has no TTL (`consent.ts:93-123`).
- `revokeConnectionFamily` calls `revokeFamily` only (`connections/actions.ts:26`), which leaves
  `OAuthConsent` live.

Who qualifies: only a `(user, client)` pair with a live consent, whose stored redirect is an
`https` URI byte-equal to the one presented, and whose requested scopes are a subset of the stored
tier-1 scopes. Loopback and custom-scheme clients do not qualify. **`https://127.0.0.1/...` and
other IP-literal https redirects do qualify** (`redirect.ts:74-80` classifies them as `https`), and
that reopens the local-process impersonation case F4 meant to close.

Exploit: an attacker registers client C with `https://evil.example/cb` and gets the victim to click
Approve once, seeing an "Unverified" label and the host. That is ordinary consent phishing. After
that, any page the victim visits can run `location = MCP/oauth/authorize?client_id=C&…` with the
attacker's PKCE pair. The browser follows a 302 to web, and the user is silently approved with no
interaction. The code lands at `evil.example`. This keeps working:
- after the victim revokes the family row in Connections;
- after the family's 90 d / 30 d absolute cap, which defeats the F14 intent of the
  `GITHUB_ALLOWED_ORG` cap;
- forever, because each silent approval renews `grantedAt`.

Each visit can also mint a new family; there is no per-user or per-client family cap.

Fix:
1. At `/oauth/authorize`, record on the request row whether `Sec-Fetch-Site` was `none` (opened by
   the user or a native app). Allow silent approval only for such requests. Cross-site initiated
   requests always get the one-click screen.
2. Give stored consent a TTL (for example 30 d from the **explicit** grant). Do not renew it on a
   silent approval, and cap it at 30 d when `GITHUB_ALLOWED_ORG` is set.
3. Make silent approval require a registrable https host: exclude IP literals and loopback.
4. Make family revoke in Connections also revoke the consent, or at least label it "the client can
   reconnect without asking". Cap live families per `(user, client)`, for example at 10, revoking
   the oldest.

---

### MINOR-1: A downscope lengthens a tier-2 family's life on the next refresh

`tokens.ts:319-331` computes the deadline from `parentScopes`, which is the *presented row's* scope.
Refreshing with `scope=<tier-1 subset>` yields a child that still has the 8 h deadline. Refreshing
that child computes `refreshAbsoluteSeconds(tier-1)`, which is 90 d from the family start. The
comment "a downscope can never lengthen a tier-2 family" is false across two hops.

Impact: the family escapes the 8 h re-consent for the tier-1 scopes that were granted on a
non-remembered, tier-2 consent screen.

Fix: store `absolute_expires_at` on the family's first row (or on every row) when it is minted, and
never recompute it.

### MINOR-2: `sanitizeNext` lets a pathname that starts with `//` through, contrary to DESIGN 1.5

`session-cookie.ts:105-141` returns the raw value. `"/..//evil.com"` passes the check, and
`new URL("/..//evil.com", base).pathname` is `"//evil.com"`. DESIGN 1.5 and M02 required "pathname
not starting with `//`" and returning `pathname + search + hash`. No working redirect was found,
because the browser resolves the value same-origin. However, any downstream code that rebuilds a
`Location` from the pathname would emit a protocol-relative URL.

Fix: return `u.pathname + u.search + u.hash` from the parsed URL, and reject a result whose
pathname starts with `//`.

### MINOR-3: Client names can impersonate, and the approval page truncates security-relevant values

- `sanitizeClientName` (`clients.ts:25-30`) strips C0/C1 controls and the line/paragraph separators
  (U+2028, U+2029), but not bidi controls (U+202A-U+202E, U+2066-U+2069) or zero-width characters
  (`\p{Cf}`). A name can use RLO or invisible padding, and the approval page renders
  `client?.clientName` raw (`approve/page.tsx:102`), not through `quoteUntrusted`.
- Two clients with the same self-asserted name ("Claude Code") look identical on the approval page.
  It shows neither the redirect host, nor which connection or family, nor when it was consented.
- `quoteUntrusted` truncates every value to 40 chars (`oauth-consent.ts:328-351`). For an alert-sink
  URL or a long target identifier, the part that matters can sit past character 40, so two different
  values look the same with "(shortened)".

Fix:
- Strip `\p{Cf}` at registration, and pass the client name through `quoteUntrusted` on both pages.
- On the approval page, show the redirect host, the family's issue date, and the first 8 characters
  of the client id.
- For fields marked security-relevant in the summary (URLs, ids), show the full value, wrapped, or
  a short hash of it.

### MINOR-4: A leaked, already-used code lets anyone revoke the victim's family

`codes.ts:110-116` runs `reuse()` (family revoke) on `consumedAt` **before** checking
`client_id`/`redirect_uri`/the verifier. A used code that leaks later through browser history, the
client's callback logs or a Referer is a one-shot denial-of-service against that user's session.
RFC 6749 §4.1.2 says the server SHOULD revoke on reuse, so this is allowed, but the trigger could be
narrower.

Fix: require a matching `client_id` before revoking. Audit a mismatched replay without revoking.

### MINOR-5: GC can fail permanently at scale

- `runGcWithLock` (`packages/oauth/src/gc.ts:407-419`) runs every delete inside one interactive
  `$transaction` with Prisma's default 5 s timeout.
- `gcTokens` (`:359-373`) loads **every** live `familyId` and sends them as a `notIn` list. Past
  roughly 32k live families this hits the bind-parameter limit, and before that a slow delete can
  exceed the timeout.

`runOAuthGcOnce` swallows the error, so tables grow silently.

Fix:
- Pass `{ timeout: 60_000 }`, or take the lock and then delete in bounded batches.
- Replace `notIn` with a single SQL statement:
  `DELETE … WHERE expires_at < $cutoff AND NOT EXISTS (SELECT 1 FROM oauth_tokens t2 WHERE t2.family_id = oauth_tokens.family_id AND t2.expires_at >= $cutoff)`.
- Emit a metric when GC fails.

### MINOR-6: Expiry decisions mix the web and mcp process clocks

Request rows (10 min) are created on mcp's clock and checked on web's. Codes (60 s) are created on
web's clock and redeemed on mcp's. Refresh windows (30 s) also use process `new Date()`. A skew of
more than 60 s between the two containers breaks code redemption, or widens it.

Fix: use the database's `now()` for every expiry write and check (the conditional UPDATEs already
run in SQL), or at least validate skew at startup.

### MINOR-7: Clients that never registered `refresh_token` still receive refresh tokens

DCR defaults `grantTypes` to `['authorization_code']` (`clients.ts:78`). `mintPair` always issues a
refresh token (`tokens.ts:86-116`). The token can never be used (`tokens.ts:272`), but it is a
long-lived secret sitting on the client.

Fix: omit `refresh_token` from the response when the grant is not registered.

### MINOR-8: There is no way to disable a malicious client, and access tokens ignore `disabledAt`

Nothing writes `oauthClient.disabledAt` (checked with grep). `verifyAccessToken` (`tokens.ts:445-461`)
does not check the client. An admin who spots a hostile DCR client can only edit SQL, and that
client's live access tokens keep working for up to 10 min.

Fix: add an admin action that sets `disabledAt` and calls `revokeUserClientTokens` for every user,
and include `client.disabledAt IS NULL` in the verify query.

### MINOR-9: The first-use `last_used_at` write is marked done before it succeeds

`touchLastUsed` (`apps/mcp/src/auth/verify.ts:119-148`) records the jti in `lastTouched` *before*
the synchronous write. If that write fails, the request returns `unavailable`. A retry within 60 s
then skips the write and succeeds, so `last_used_at` stays NULL and the child still looks unused to
the race rule (MAJOR-2).

Fix: set the map entry only after the awaited write resolves.

Related: refresh rows never get `lastUsedAt`, so `listActiveFamilies` (`revocation.ts:359-381`)
always shows "last used: never" in Connections. That hides exactly the activity a user would want
to see. Derive it from the family's access rows.

### MINOR-10: Deactivation does not revoke tokens. Reactivating a user brings dormant families back

`revokeAllUserTokens` (`revocation.ts:310-321`) has no caller. Deactivation is enforced only by live
checks. If `deactivatedAt` is cleared later, every unexpired family (up to 90 d) becomes usable
again with no new consent.

Fix: call `revokeAllUserTokens` and revoke consents wherever `deactivatedAt` is set, and add a
test for it.

### MINOR-11: The redirect-URI policy is looser than the design says

- Any syntactically valid scheme that is not in the denylist is accepted: `x-javascript:`, `jar:`,
  `web+foo:`, `ms-*:`, and so on. DESIGN 1.3 and RFC 8252 §7.1 call for reverse-DNS private-use
  schemes.
- A denylist will always be incomplete. Prefer an allowlist shape: contains a `.`, or matches a
  small known set (`cursor`, `vscode`, `vscode-insiders`, `windsurf`, `zed`).
- IP literals are fine for loopback-http, but they should not be "https" for remembered consent
  (MAJOR-3).

The PoC found the following handled correctly:
- loopback forms (`127.1`, `0x7f000001`, `2130706433`, `[0:0:…:1]`) normalize to the literal;
- `::ffff:127.0.0.1` is rejected;
- userinfo, fragments, `localhost` and backslashes are rejected;
- a trailing-dot host (`evil.com.`) does **not** match `evil.com`;
- matching is case- and default-port-insensitive on the host and exact on the path;
- an IDN host is shown in punycode.

### MINOR-12: IPv6 `/64` keying still allows mass creation of registrations and requests

Each `/64` is its own bucket (`rate-limit.ts:185-201`). A single `/48` holds 65,536 buckets, which is
about 655k registrations per hour at 10/h per bucket. Every `/oauth/authorize` call also persists a
row. That is accepted by design (F32: alarm only), but database growth is unbounded until GC runs
14 d or 70 min later.

Fix: add a second, coarser `/48` bucket (for example 50/h) for register and authorize.

Note also that LRU eviction (`rate-limit.ts:90-111`; the PoC with `maxKeys=100` resets a locked
bucket) lets anyone who can create 20k fresh keys clear failure counters. The credentials are
256-bit, so there is nothing practical to brute-force. Informational only.

### MINOR-13: The consent and approval pages may lose the app-wide CSP

`proxy.ts:21-35` `headers.set`s `Content-Security-Policy: frame-ancestors 'none'` on `/oauth/*`.
If the middleware header wins over the `next.config.ts` `headers()` entry, the most sensitive pages
run without `script-src`/`object-src`/`base-uri`. I did not verify which header wins at runtime.

Fix: in proxy, keep the full app CSP. Append nothing, because `frame-ancestors 'none'` is already in
the global policy. Still add no `form-action`.

### MINOR-14: The role filter for consent lives only in the web caller

`completeApproval` and `approveRememberedAuthorization` (`authorize.ts:274-391`) grant whatever they
are given. The live role filter runs only in `apps/web` (`prepareConsent`, decision route). A future
caller of the package (an admin tool, a test helper that gets promoted to production) would skip it.

Fix: take a `grantable: Scope[]` argument (or a role-facts loader) in the package and intersect
there.

### MINOR-15: Protected-resource metadata is served at the root form, contrary to DESIGN 1.2 and F10

`metadata.ts:38-40` serves `/.well-known/oauth-protected-resource` with `resource: …/mcp`. Strict
RFC 9728 §3.3 clients must reject that document. Either drop the route, or update DESIGN to record
the decision.

---

## Checked and found sound

- **PKCE**: S256 only. A missing method or `plain` is rejected, verifier and challenge lengths and
  charset are validated, and the compare is constant-time (`codes.ts:12-24`, `authorize.ts:127-135`).
- **Authorization codes**: 60 s, single use by atomic UPDATE; redeem and mint run in one
  transaction, so a racing replay always kills the winner's family. Codes are bound to client,
  redirect, resource and challenge, and the bindings are checked before the consume.
- **Validation order**: client and redirect are validated before any redirect. An unknown client or
  unregistered redirect gets a static error page that echoes nothing. `iss` is present on success,
  error and deny. `resource` must be exactly the canonical value, and duplicate parameters are
  rejected (query and form).
- **JWT**: `alg` pinned to EdDSA before verify; `typ at+jwt`, `kind`, `kid` looked up only among
  configured keys, required claims, 30 s skew. `alg:none` and web-token confusion fail on header
  checks, and a web `ACCESS` token fails on `typ`/`kind`/`aud`. JWKS emits only public members.
  Retired `kid`s are checked against their thumbprint at boot. A boot check that the MCP and web
  key pairs differ would be a cheap extra.
- **Revocation endpoint**: no oracle (200 always), client-bound. A refresh token revokes the
  family. Consent revoke (`revokeConsent`) kills every family for the client, and code exchange
  re-checks consent and user.
- **CSRF and clickjacking**:
  - Decision routes require `Origin == APP_BASE_URL` (a missing Origin is refused), and
    `Sec-Fetch-Site`, when present, must be `same-origin`.
  - Nonces are single use, compared in constant time, carried in the POST body only, and are never
    in a URL or log.
  - `X-Frame-Options: DENY` with `frame-ancestors 'none'`, `no-store`, `no-referrer`; there is no
    `form-action`.
  - Approve and deny are idempotent-safe: claimed by conditional UPDATE.
- **Step-up**:
  - The approval page and handler bind to the web user (another user gets 404, with no existence
    leak).
  - Approving only sets `approved_at`.
  - Consume binds token hash, user, client, family, session, tool, args hash, expiry and approval
    in one UPDATE.
  - A denial is recorded as consumed-without-approval, so it cannot be used.
  - A confirmation for a victim requires the victim's own bearer token, so approval-link phishing
    of an attacker-owned confirmation gets a 404. The residual risk is the display gaps in
    MINOR-3.
- **Secret compares**: constant-time over the longer length. Lookups go by sha256 hash, so a DB
  index timing leak reveals nothing useful.
- **Logging**: tokens are header-only (no query or cookie), the pino redact list covers the
  credential keys, and unhandled errors log the path but not the query. Error descriptions are fixed
  strings. The token endpoint distinguishes "issued to another client" from "invalid", but only to
  a caller who already holds the secret.
- **Rate limiter**: memory is bounded (20k buckets, 10k `last_used` entries), and the failure keys
  are `(client_id, IP)`. The GC uses a transaction-scoped advisory lock (F30), and cascading FKs mean
  the idle-client GC cannot wedge on dependants.

## Verdict

**Not ready to enable on a public deployment. No blocker, three majors.** The protocol core (PKCE,
code binding, JWT validation, CSRF and framing, step-up binding) is solid. The gaps are in
deployment configuration (MAJOR-1) and in long-lived-credential lifecycle (MAJOR-2, MAJOR-3).

## Ordered fix list

1. MAJOR-1: fix `TRUSTED_PROXY_COUNT` and the host-port exposure in `docker-compose.prod.yml`, and
   warn at boot on an inconsistent proxy chain.
2. MAJOR-3:
   - allow silent consent only when `Sec-Fetch-Site: none` at authorize;
   - consent TTL with no renewal on silent approval;
   - exclude IP-literal https from silent approval;
   - family revoke also revokes consent (or the UI says it does not);
   - cap families per `(user, client)`.
3. MAJOR-2: first-use-wins sibling pruning, an alert on repeated races, and an atomic sibling cap.
   Includes MINOR-9 (the `touchLastUsed` ordering), which MAJOR-2 depends on.
4. MINOR-1: persist the absolute family deadline when it is minted.
5. MINOR-10 and MINOR-8: revoke tokens on deactivation, add an admin client-disable action, and
   check the client in verify.
6. MINOR-5: GC batching and timeout, plus a failure metric.
7. MINOR-2: `sanitizeNext` returns the normalized pathname and rejects a leading `//`.
8. MINOR-3: strip `\p{Cf}` from client names, quote the name, and add richer approval context and
   full display of security values.
9. MINOR-4, MINOR-7, MINOR-14: client-bound reuse revocation, no refresh token without the grant,
   and a role filter inside the package.
10. MINOR-6, MINOR-11, MINOR-12, MINOR-13, MINOR-15: DB clock, scheme allowlist, a coarser IPv6
    bucket, keeping the full CSP, and the PRM root-form decision.
