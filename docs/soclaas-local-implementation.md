# Local SoCLaaS implementation

Implemented locally on `codex/soclaas-replacement`, based on main
`9c1a5c70097cbc4997010cafeff6ba7b77220b0a`. At this local-validation
checkpoint no PR, push, preview, deployment, live key creation, cleanup or
active-key switch had been performed. PR/preview creation and CI were then
approved; production and all live key changes remain held.
Earlier investigation notes, the proposal and approved live-test report
remain separate records.

## What changed

- Settings has a SoCLaaS card for browser approval, encrypted candidate
  staging, harmless model discovery, exact expiry confirmation, separate
  activation, candidate-only cleanup and validated rollback.
- Active keys still use the existing encrypted `LLM_API_KEY` Settings row.
  Website values and `SOCLAAS_*` aliases retain their precedence. Claim
  tokens, pairing codes, candidates and one rollback generation use the
  same encryption helpers. No API key or claim token is returned by status,
  written to browser storage, or included in audit messages.
- Two `internal:` settings rows hold operation state and credential-bound
  expiry metadata. No database migration, extra secret, SSH relay or mailbox
  integration is needed. Queries are sequential, and transactions never
  span a provider or Telegram request.
- Durable compare-and-set transitions and AI settings transaction locks
  protect concurrent starts, claims, manual changes, activation, rollback
  and candidate cleanup. Ambiguous start/claim/revocation outcomes stop for
  portal review; they are never automatically replayed. AI changes remain
  blocked during in-flight or uncertain cleanup.
- Expiry alerts use the existing per-minute dispatcher after its reminder
  work, with an independent error boundary and no LLM dependency. Milestones
  are seven, three and one day, plus expired. A manual credential change
  makes unmatched expiry unknown. Normal/concurrent alert delivery is
  deduplicated; a crash between delivery and recording may repeat one.
- Browser pairing is disabled unless `SOCLAAS_PAIRING_ENABLED=true` is
  explicitly configured. Monitoring never starts issuance, activates a key
  or revokes a key. Only an owner-started pairing request can be advanced.
- The manual SoCLaaS key-entry route validates discovery and configured
  model visibility before saving. Other provider behavior, Google Calendar
  and Canvas behavior are unchanged.

## Validation

Using Node 24 and pnpm 10:

- `pnpm test`: 633 passed; 17 Postgres integration tests skipped because
  `TEST_DATABASE_URL` and an isolated local Postgres are unavailable.
- `pnpm run typecheck`: passed.
- `pnpm run lint`: passed.
- `pnpm run format:check`: passed. Existing checkout CRLF endings were
  normalized to LF locally. One `.gitattributes` rule pins LF for future
  checkouts, matching Prettier. No unrelated source content was changed.
- `pnpm --filter nushelper-web build`: passed.

Tests exercise encryption and decryption failure, freshness/CSRF, duplicate
starts and claims, pending/backoff, interrupted requests, uncertain outcomes,
model discovery failures, missing configured models, manual-change races,
expiry during validation, explicit activation/rollback, cleanup identity
guards, expiry binding and alert deduplication/retry. All new protocol tests
inject mock fetch; they never call the live portal or API.

A real-Postgres integration test was added to the existing CI database suite
for encrypted storage, cross-instance atomic promotion, aliases, rollback,
manual-write guards during cleanup and preservation of concurrent changes.
It has not run locally. The database client/schema was not changed.

A temporary localhost-only UI fixture, with every fetch mocked, was used to
inspect the candidate view, separate activation confirmation and pending
browser approval instructions. The fixture and server were removed afterward.

For the approved preview check, `/api/soclaas-connectivity` is available only
when `VERCEL_ENV=preview`. It performs a fixed anonymous GET of the portal
root and OPTIONS checks of the setup/claim routes. It sends no credentials,
follows no redirects, returns no provider bodies or session headers, and
never reads Settings or the database. It is closed in production and
rejects mutation methods. Three mock-fetch tests cover these restrictions.

## Still unproven and held for approval

The new implementation has not contacted the live portal. Local unit tests
and the earlier approved pairing experiment do not prove Vercel connectivity
or the integrated deployment's behavior. Portal setup/claim/revoke endpoints
come from the official CLI's UI flow; they are not a documented stable
management API or an unattended refresh credential.

The production key and its Settings override were not read, changed or
seeded with expiry metadata during implementation. Confirm the active
key's exact portal expiry after a separately approved deployment and owner
sign-in. Model discovery proves authentication/catalogue visibility, not
inference or future project funding/access.

Before enabling pairing, run the existing Postgres CI job and verify portal
access from the authorized preview's actual function
network without issuing a key. If access requires an authorized NUS network,
keep pairing off and use monitoring plus validated manual replacement until
a separately agreed NUS-connected component exists. Any live pairing test,
production deployment and activation remain separately controlled actions.
