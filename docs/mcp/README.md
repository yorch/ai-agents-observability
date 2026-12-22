# The MCP server

The MCP server lets an AI client (an assistant, an IDE, a CLI that speaks the Model
Context Protocol) read and, where you are allowed, change data in this observability
stack on your behalf. It exposes the same capabilities as the web app, through tools,
and enforces the same role rules. Every call is checked against the scopes you granted
and your role at the moment of the call, and audit-logged.

It is a separate service on its own hostname. Its design is in
[`DESIGN.md`](DESIGN.md); the operator setup is in [`../deploy/mcp.md`](../deploy/mcp.md).

## Connecting a client

1. In your client, add a remote MCP server with the URL `https://<mcp host>/mcp`
   (ask your operator for the host). Clients that support remote MCP with OAuth discover
   the rest automatically.
2. The client registers itself with the server and opens a browser window.
3. Sign in to the web app if you are not already signed in (GitHub or your password
   login, whichever your install uses).
4. The **consent screen** appears (see below). Review it and choose **Allow** or **Deny**.
5. The browser returns you to the client, which now holds a short-lived access token.

Access tokens last 10 minutes and refresh silently. Refresh tokens last up to 30 days of
inactivity, with absolute caps described under "Scopes and tiers".

**Refresh tokens are strictly single use.** Every refresh returns a NEW refresh token and
the old one dies. If a rotated token is ever presented a second time, at any time and from
anywhere, the server treats it as theft: it revokes the whole connection (every token of
that family) and records a security audit event (`MCP_TOKEN_REUSE_DETECTED`). There is no
grace window. The cost is on the client: it must **persist the new refresh token before it
uses it**, and several processes must not share one credential file and refresh
concurrently. A client that loses a refresh response to a network error and retries with
the same, already-rotated token will revoke its own connection and the user must
authorize again.

### What the consent screen shows

- The **client name**, labelled as an unverified application. The name is self-asserted
  by the client; the server cannot verify it.
- The **redirect destination**, in one of two forms. For an `https` address or a loopback
  address (`127.0.0.1`, `[::1]` or `localhost`) it shows the **host** only, with a note that it is a web
  page or an app on this device. For a custom app scheme (for example `cursor://`) it shows
  the **full address**, with a note that the code goes to whichever local app handles that
  scheme. The page says where your browser will go after you decide, so check it matches the
  client you started.
- Your **identity** (the web account you are signed in as).
- Each **requested scope** in plain language, with a tier badge. Scopes your role can
  never use are not offered at all.
- Step-up scopes (tier 2) are **unticked** by default and carry a warning.

Approval is per user and per client. If the client redirects to a loopback address
(`127.0.0.1`, `[::1]` or `localhost`) or to a custom app scheme, the screen is shown every time,
because a local app can claim the same scheme. Nothing is ticked for a
new client: tick what you want it to do. For a client you approved before at the same
address, the screen pre-ticks the scopes you granted. You always click Approve: nothing is
approved by simply visiting a link. A remembered approval expires after 90 days.

### Redirect addresses

For local callbacks clients use `http://127.0.0.1:<port>/…`, `http://[::1]:<port>/…` or
`http://localhost:<port>/…`. Any port works, but the path and the host must be the ones the
client registered: `localhost` and `127.0.0.1` do not stand in for each other. Prefer the IP
forms if you write a client; `localhost` depends on how the device resolves that name.

## Scopes and tiers

Scopes are an upper bound. A scope never grants more than your role allows, and your
role is checked on every call.

| Scope | Tier | What it allows (in addition to your role) |
|---|---|---|
| `me:read` | 1 | Read your own sessions, full transcripts, usage, settings, audit log, PRs |
| `me:write` | 1 | Reversible changes to your own data: display name, feedback, PR links |
| `me:privacy` | 2 | Change privacy settings; share or revoke a session share |
| `me:destructive` | 2 | Revoke a CLI token; request deletion of your account data |
| `team:read` | 1 | Totals for teams you lead, the named member list, and the sessions of members who share them |
| `team:transcripts` | 2 | Read a team member's transcript, only if you lead the team and they opted in |
| `org:read` | 1 | Organisation-wide aggregates |
| `org:sessions` | 2 | Read another user's session detail and transcript, where your role or an access grant allows; org admins also need it to list or search people's sessions |
| `grants:request` | 1 | List your access grants and request one |
| `admin:read` | 1 | Read admin settings |
| `admin:write` | 1 | Reversible, non-security admin configuration |
| `admin:privilege` | 2 | Roles, grant approval and revocation, retention, alert channels, security-control alert rules |

**Which ones do I need?** Clients ask for everything they could use, and nothing is ticked
for you. For questions about your own work, `me:read` is enough. If a tool later says a
permission is missing, connect the client again and tick it.

**Tier 1** scopes are ordinary: the screen pre-ticks only what you approved before (you still click Approve).

**Tier 2** scopes are step-up: never remembered, so every new authorization asks again.
Their tokens expire faster, and their refresh families are capped at **8 hours**
absolute. Tier-2 **writes** also need approval in the web app (below). Tier-2 **reads**
(transcripts and other people's sessions) do not need per-call approval; they rely on the
scope, your live role, a short token lifetime, and an audit row for each open.

A deployment with an allowed GitHub organisation caps refresh families at **30 days**
absolute, because membership is not re-checked after sign-in. Otherwise the cap is 90
days.

Scopes you did not consent to are never granted, and `admin:*` scopes are offered only to
organisation admins.

## Web approval for sensitive writes

Some writes are sensitive enough that a client cannot complete them alone, even if the
client, or the assistant driving it, asks. For these:

1. The client previews the change. The server responds with the preview and an
   **approval link** on your web app.
2. Open the link in the browser where you are signed in to the web app as the same user.
   The page shows the tool, what it will do, every changed field with its value before and
   after, and the identifiers it touches. Nothing is shortened: a change too large to show
   in full can only be denied. Names and other free text are quoted as data.
3. Click **Approve** (or **Deny**). Approval lasts **10 minutes**.
4. Return to the client and ask it to confirm. The write happens only then, and only once.

Tier-2 writes include changing privacy settings, sharing sessions, revoking CLI tokens,
requesting account deletion, managing alert channels, changing roles, and changing
security-control alert rules. The client cannot approve on your behalf: the approval
page requires your web session, not the client's token.

Replayed refresh tokens or authorization codes revoke the whole token family and now alert admins: the `mcp_token_reuse` security alert rule (enabled by default) fires on `MCP_TOKEN_REUSE_DETECTED` audit rows, and disabling or loosening it is tier 2.

Tier-1 writes (for example, a display name or feedback) need only the client's
confirmation step: the preview must be confirmed once, with an exact match of the change
you saw.

## Revoking a connection

Open **Settings → Connections** in the web app (`/me/settings/connections`). Each connected
client is listed with its scopes and when it was last used. **Revoke** ends that client's
access immediately: its access tokens stop working on the next call, and it cannot refresh.
Revocation is recorded in your audit log.

Deactivating your account, or a change to your role, also takes effect on the next call
without waiting for a token to expire.

## What the audit log shows

Your **audit log** (**Settings → Audit log**, `/me/settings/audit`) lists what was done on
your account. Two entries from this feature are labelled there:

- **Profile updated** (`PROFILE_UPDATED`). Written for every change to your profile, from the
  web app or from a client. It lists which fields changed (for example `display_name`) and
  never their values, so an email change is recorded without the address.
- **Agent approval request denied** (`MCP_STEPUP_DENIED`). Written when you click **Deny** on
  an approval page for a sensitive write. A denial is a signal that a client asked for
  something you did not want, so it is worth a look. The row records the tool, the client
  and the time, not the arguments.

Other OAuth entries (approvals granted, connections revoked, token reuse detected) are
written to the same log, but the feed does not give them a friendly label yet, so they may
appear under their internal action name.

### Display-name limit and same-name updates

- A client can change your **display name** at most **5 times per rolling 24 hours**. The
  count comes from the audit log, so restarting the server does not reset it. The limit
  applies to changes made through the MCP server only; changes you make in the web app do not
  use up the allowance. The sixth attempt is refused with a rate-limit message.
- Asking a client to set your display name to the value it already has is refused as a
  **conflict** ("would not change"). Nothing is written and nothing is counted.
- Email addresses can be changed only from the web app.

## Tool groups

The server exposes 63 tools (the catalogue is in `packages/schemas/src/mcp/tools/`). Each
tool is available only if your scopes and role allow it; the client lists only what you
can call.

| Group | Tools | Covers |
|---|---|---|
| `me_*` | 23 | Your profile, usage, sessions and transcripts, search, insights, trends, reports, PRs, audit log, privacy, CLI tokens; writes for profile, feedback, PR links, privacy, sharing, token revocation, deletion request |
| `team_*` | 11 | Team roster, overview, metrics, trends, reports, sessions, member transcripts (tier 2) |
| `org_*` | 10 | Organisation overview, metrics, reports, teams, routing simulation, session search and detail, transcript search (tier 2) |
| `grants_*` | 2 | List your access grants; request one |
| `admin_*` | 17 | Settings, alert rules and channels, budgets, model policy, jobs, roles, team retention; the sensitive writes are tier 2 |

Hook-token minting is not available through MCP, and neither is changing your email
address, password, or sign-in method.

## Security model

- **Authentication.** OAuth 2.1 with PKCE (S256 only) for public clients. No client
  secrets. Tokens are bound to the MCP server as their only audience and are never passed
  on to other services.
- **Authorization.** Scope (an upper bound) and live role (checked per call and again
  inside every write). Role changes and deactivation take effect immediately.
- **Writes.** Single-use confirmation tokens bind a write to the exact change you previewed.
  Tier-2 writes also need web approval. Each write is audited in the same transaction.
- **Reads of sensitive content.** Transcript and other-user reads are audited before the
  data is returned. If the audit cannot be written, no data is returned.
- **Untrusted content.** Recorded text (transcripts, titles, names, paths, notes) is
  marked as data in every response and fenced, so instructions inside it are not treated as
  instructions. This reduces the risk of prompt injection; it does not eliminate it.
- **Revocation.** Connections can be revoked at any time. Presenting an already-rotated
  refresh token again (strict rotation, no grace window) revokes the whole family and is
  audited as `MCP_TOKEN_REUSE_DETECTED`.
- **Logs.** Tokens, codes and verifiers are never logged.

## Known limitations

These are the gaps we know about today. Each is also an acceptance item in
[`tasks/P16-005-mcp-followups-and-known-gaps.md`](../../tasks/P16-005-mcp-followups-and-known-gaps.md).

- **One replica.** The server keeps MCP sessions in memory, and its general rate limits
  (per IP and per user) are in memory too. A restart ends sessions and resets those limits;
  clients reconnect and start a new session. Pending approvals and the durable caps (the
  transcript-search daily cap and the display-name limit) survive a restart, because they are
  counted from the database.
- **IPv6 limits are per /64 with a /48 ceiling.** Unauthenticated limits (registration,
  authorize, token requests, failed sign-ins) give each IPv6 /64 its own normal budget. The
  enclosing /48 also has a ceiling of 8 times that budget (`MCP_RATE_IPV6_PREFIX_CEILING_MULTIPLIER`).
  The per-(client, IP) token budgets (requests and failures) have the same ceiling per client.
  A client rotating /64s inside one /48 is stopped at the ceiling, and a single /64 can take at
  most its own budget from it. With the default multiplier 8 a whole /48 therefore gets at most 80 registrations/hour, 480 authorize/min, 240 token requests/min per IP and 80/min per client, 160 failed token requests/15 min per client and 1600/15 min in total, and 480 failed authentications/min on `/mcp`: 8 times what one IPv4 address gets. That is a deliberate relaxation, not parity with the pre-/64 behaviour (one /48 used to be one bucket). The residual risk: eight or more abusive /64s (a /56 holds 256) in one /48 can
  exhaust the ceiling and lock the rest of that /48 out of those endpoints for the whole window (an hour
  for registration). IPv4-mapped, SIIT, NAT64, IPv4-compatible and Teredo addresses are keyed by their
  embedded IPv4 address; a value that is not an IP at all shares one `unknown` bucket.
- **Consent screen shows the host, not the full URL (decision: keep).** For `https` and
  loopback redirects the screen shows only the host (`redirectDisplayHost`). The path is
  attacker-chosen text that adds little a person can judge, while the host is what identifies
  the app; the redirect still has to match a registered URI exactly. Custom schemes show the
  full URI.
- **Dotless editor schemes stay allowed (decision: keep).** `cursor`, `vscode` and
  `vscode-insiders` are accepted as redirect schemes although they are not reverse-DNS. Any
  local app can register one of these schemes on a device, and registration is dynamic and
  unauthenticated, so a malicious local app could register a client that redirects to
  `cursor://` and ask you to approve it. We accept this because the supported editors use
  these schemes and cannot use another. The mitigation is the consent screen: every non-https
  redirect needs an explicit, always-visible approval and remembered consent never skips it.
  The set is closed; adding a scheme is a code change in `packages/oauth/src/redirect.ts`.
- **Step-up approve and deny rows record the IP and user agent** of the approving browser
  (the IP is the Nth `X-Forwarded-For` entry from the right for `TRUSTED_PROXY_COUNT` = N, the same derivation in web and mcp; it is null when the count is 0 and never comes from `X-Real-IP`; the user agent is length-bounded and stripped of control
  characters, and is untrusted data). A burst of denials by one user raises the
  `mcp_stepup_denied_burst` alert (default 3 in 15 minutes, enabled; evaluated from the last successful daily run).
- **Alert delivery is pinned to the checked address.** At send time ingest resolves the host
  once, refuses the delivery if any answer is non-public, and connects to the resolved IP
  literal (original `Host` header, TLS name verified against the hostname), so there is no
  second lookup to rebind. See `docs/deploy/mcp.md`, "Alert webhook delivery". An `HTTPS_PROXY`
  in the ingest environment moves the connect to the proxy, which receives the literal.
- **Telemetry capture can still lose events, but now counts them.** This is the capture hook,
  not the MCP server. When its retry budget runs out during a write-lock contention, an event
  is dropped and logged (`hook.queue.enqueue_failed`), and the drop is added to a small counter
  file; the next successful run reports it as one `HookEventsDropped` event. There is no spool,
  so the dropped events themselves are not recovered, and a hook killed at the wrong moment can
  lose the count.
- **Reversible writes can be steered.** A model holding `me:write` or `admin:write` can be
  led by injected content to make reversible changes (feedback, PR links, display name,
  non-security configuration). Tier-2 writes are not reachable this way.
- **Tier-2 reads have no per-call approval.** A client holding `team:transcripts` or
  `org:sessions` can read what your role allows during the token's lifetime. Keep those
  scopes off unless you need them.
- **No elicitation as a control.** Clients may show their own prompts; the server does not
  rely on them. The optional courtesy notice that the design proposed is not implemented.
- **No Client ID Metadata Documents.** Clients register dynamically; the server cannot verify
  a client's identity beyond what the consent screen shows.
- **Loopback redirects need a visible consent each time.** This is intentional.
- **Redirect addresses.** `http://localhost` is accepted because common clients use it. On a
  device where that name points somewhere else, the browser would be sent there; the code it
  carries cannot be used without the client's PKCE secret.
