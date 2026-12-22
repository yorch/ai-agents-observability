# @ai-agents-observability/redaction

Pure-TS redaction pass for agent session transcripts (Claude Code, opencode, codex). Runs client-side in the hook before upload so raw secrets never touch the server, and again on ingest as a defence-in-depth second pass.

## Usage

```ts
import { redact } from '@ai-agents-observability/redaction';

const { text, flags } = redact(rawTranscript);
// text: redacted string (safe to upload)
// flags: list of rule names that triggered
```

## Rules

Rule classes run **in the order below** — the order is load-bearing, not
alphabetical. Matches are replaced with `[REDACTED:<class>]`.

| # | Class | Pattern | Example match |
|---|---|---|---|
| 1 | `aws-access-key` | `AKIA` or `ASIA` + 16 characters | `AKIAIOSFODNN7EXAMPLE` |
| 2 | `github-token` | `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_` (36 chars) or `github_pat_` (82 chars) | `ghp_16C7e42F292c6912E169B7B89B29DCA4BCBA` |
| 3 | `jwt` | `eyJ…header.eyJ…payload.signature` | Full JWT token string |
| 4 | `slack-token` | `xox[abep]-` or `xapp-` + 10 or more chars; `hooks.slack.com` webhook URLs | `xoxb-123456789012-…` |
| 5 | `generic-api-key` | Known prefixes (OpenAI, Anthropic, Stripe, GitLab, Google, npm, Hugging Face, SendGrid, this product's `cct_` and `mcr_`), `Bearer` values, and `Basic` values that decode to `user:password` | `Bearer abc.def_…` |
| 6 | `aws-secret-key` | 40-char base64 + Shannon entropy ≥ 4.5 bits/char | `wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY` |
| 7 | `private-key` | `-----BEGIN … PRIVATE KEY-----` block | RSA, EC, OPENSSH, PGP key blocks |
| 8 | `connection-string` | Credentials of database, cache, queue, mail and similar URLs | `postgres://u:pw@h` → `postgres://[REDACTED:connection-string]@h` |
| 9 | `git-remote-url` | URL userinfo — `scheme://user:secret@host` | `https://user:pw@gitlab.com/x` → `https://[REDACTED:git-remote-url]@gitlab.com/x` |
| 10 | `env-secret` | `*_KEY=`, `*_TOKEN=`, `*_SECRET=`, `*_PASSWORD=`; `PASSWORD=`, `PGPASSWORD=` in capitals; `--password x`, `curl -u user:x`; and fields such as `password`, `api_key`, `clientSecret` in JSON, YAML or code | `API_TOKEN=hunter2` → `API_TOKEN=[REDACTED:env-secret]` |
| 11 | `high-entropy-secret` | Random-looking base64 (32+, not a file path) or hex (64+) | — |
| 12 | `email` | Address with a required dotted TLD (PII). Not `git@host`, the login of every SSH remote | `dev@example.com` |

**Secrets and personal data.** `email` is personal data (`PERSONAL_DATA_CLASSES`); every other
class is a secret (`SECRET_CLASSES`). The secret alert and the secret counts on `/org/security`
use only the second list, because commit authors put an address in nearly every session. A new
rule is a secret unless you list it as personal data.

**What a session is flagged with.** `scanRedactionMarkers()` reads the classes back from a
redacted transcript line; ingest and `backfill-redaction` store them in
`sessions.redaction_flags`. It counts only names of rules, and skips markers that stand for a
model provider's signature or an encoded image: `redact()` replaces those as random text, and
with extended thinking they are in every session. When a new agent stores such a field under
another name, add it to `isOpaqueField()`.

**JSON stays JSON.** When the input is one JSON document (a transcript line), each string in
it is redacted on its decoded text and written back; everything else keeps its bytes. Rules
never see the encoding, so none can run past the end of a string. Input that is not JSON is
redacted as text, and there a bare value ends at a quote or a backslash.

**Known gaps.** A field value with a space in it is taken for a label (`"password": "Enter your
password"`), and an unquoted one needs a digit, because `password: string` is code. A number is
not a secret. An assignment from a variable (`API_KEY=$KEY`, `process.env.KEY`) or of a database
key (`PRIMARY_KEY=session_id`), and a `PWD` with a path, are not secrets either.

**Every pattern must run in linear time.** Transcripts are untrusted input and ingest redacts
them on its event loop. Bound each quantifier that can be retried from another start, and add
the shape to the timing tests.

**Why the order matters.** The structural token rules run first, so a *known*
token sitting in a URL's password position is redacted under its own class
before `git-remote-url` sees it; `git-remote-url` then skips the resulting
`[REDACTED:…]` marker rather than clobbering it. Only the userinfo is scrubbed —
scheme, host and path survive so the remote stays identifiable. `email` runs
last because a bare address never overlaps the others.

## Entropy heuristic

`aws-secret-key` uses a Shannon entropy gate (threshold: **4.5 bits/char**) on top of the 40-char base64 length match to reduce false positives on things like commit SHAs or base64-encoded public data.

Formula: `H = -Σ p_i · log₂(p_i)` over unique characters in the 40-char candidate. Real AWS secrets score ≥ 4.8 bits/char; typical base64-padded data scores lower.

## Performance

Target: redact a 1 MB transcript in **< 50 ms** on 2020-era hardware. Run the benchmark with:

```bash
bun --filter '@ai-agents-observability/redaction' bench
```

## Testing

```bash
bun --filter '@ai-agents-observability/redaction' test
```

Includes:
- Per-class positive cassettes (`test/cassettes/*.txt`)
- Negative examples (no false positives)
- Overlap / composition safety
- `fast-check` property test: random lowercase alphanumeric strings never trigger structural rules
