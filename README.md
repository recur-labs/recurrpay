# Recur

**Recurring payments and subscription billing infrastructure for Stellar.**

Stellar settles a payment in five seconds for a fraction of a cent, which makes
it a good rail for small repeating charges — a $3/month API plan, a $0.50/week
data feed, a payroll run. What it does not have is the layer above the payment:
plans, billing periods, trials, proration, retries when a charge fails, an
audit trail, and a webhook telling the merchant what happened.

Recur is that layer. It is a self-hostable billing engine that turns a Stellar
account into a subscription backend.

```
POST /v1/plans          → "USDC 10.00, every month, 14-day trial"
POST /v1/subscriptions  → binds a payer to a plan
                        → the engine charges on schedule, retries on failure,
                          and posts a webhook on every outcome
```

## Why pull payments work on Stellar without a custom contract

The engine never holds a payer's keys and never becomes a signer on their
account. Charging uses the SEP-41 token interface that the Stellar Asset
Contract already implements:

1. The payer calls `approve(spender = engine, amount, expiration_ledger)` once.
2. Each billing period the engine calls `transfer_from(payer → merchant)` for
   exactly the plan amount, inside that allowance.
3. The payer revokes at any time by approving `0`, with no involvement from the
   merchant or from us.

The engine can therefore never move more than the payer approved, and never
after the approval expires. See
[`docs/adr/0001-pull-payments.md`](docs/adr/0001-pull-payments.md) for the
alternatives that were rejected.

## Status

**Early. v0.1, and honest about it.** What works today:

| Area | State |
| --- | --- |
| Plans, subscriptions, invoices, cancellation API | working |
| Billing cycle: periods, trials, month-end clamping, proration | working, tested |
| Retry and dunning (3 backoff attempts, then cancel) | working, tested |
| Double-entry ledger with balance invariants | working, tested |
| Signed webhooks with retry | working, tested |
| SEP-41 `transfer_from` executor | exercised on testnet: [approve](https://stellar.expert/explorer/testnet/tx/03375010efa6109bc38b3954b6d3348a8e559739e7956eb7dfa77ed81ccd94d6) + 3 charges — [`e7fb4a7e`](https://stellar.expert/explorer/testnet/tx/e7fb4a7ef0c8dd762bd180442c69008293e3813468e26d0e54ea55af8d986c9f), [`187c0dea`](https://stellar.expert/explorer/testnet/tx/187c0dea954f7d85e9181f30e909cf4e2f3d7a5c50be2a31a551da023bd8164d), [`e1f6bf20`](https://stellar.expert/explorer/testnet/tx/e1f6bf20505d5f74d8854ea0793a6881af687191ead10e7306d6ea5d9a937b56) — see [quickstart](docs/quickstart.md) |
| Storage | Postgres (`DATABASE_URL`) or in-memory; both pass one shared contract suite |
| Tenant isolation: events and webhooks scoped per merchant | working, tested |
| Idempotency keys on every write endpoint | working, tested |
| Merchant dashboard (MRR, subscribers, invoices, webhooks) | working — served at `/dashboard` |

94 tests pass on a clean checkout. Nothing here has handled real money yet.

## Quick start

Requires Node 20+ and pnpm 10+.

```bash
pnpm install
pnpm test          # 94 tests, no network or database needed (Postgres runs in-process via PGlite)
pnpm typecheck
pnpm dev:api       # http://localhost:3000, mock executor, in-memory stores
```

### Durable storage

Set `DATABASE_URL` and the API and scheduler use Postgres. Migrations run on boot
and are idempotent. `docker compose up` starts the API wired to Postgres.

Amounts are stored as stroops in `bigint` columns. A unique index on
`(subscription_id, period_start)` means the database itself refuses a second
invoice for a billing period, even if two schedulers race on the same tick.
The adapter depends only on a `query()` method, so `pg.Pool`, `pg.Client` and
PGlite all work.

The same store contract suite runs against the in-memory adapter, against
Postgres in-process (PGlite) on every `pnpm test`, and against a real
Postgres 16 server in CI. It includes three months of real billing with
retries and doubled ticks.

### Merchant dashboard

Open <http://localhost:3000/dashboard> and paste `sk_test_local`. To see it
with realistic data, start the API with `RECUR_DEMO=true pnpm dev:api`: it
creates three plans and twelve subscribers, then replays four months of
billing through the real engine against the mock executor, so the dashboard
shows paid charges, retries and a dunned subscriber.

The dashboard is one dependency-free HTML file
([`apps/api/src/public/dashboard.html`](apps/api/src/public/dashboard.html))
that talks to the same public API any integration uses. It shows MRR
normalised per asset, collection rate, subscribers with cancel, plans with
create and archive, invoices linked to their transaction on Stellar Expert,
the event feed, and webhook endpoints. It is served with a strict
Content-Security-Policy and renders API data through `textContent` only.

Create a plan and a subscription against the local server:

```bash
curl -s localhost:3000/v1/plans \
  -H 'x-api-key: sk_test_local' -H 'content-type: application/json' \
  -d '{"name":"Pro monthly","amount":"10.00",
       "asset":{"code":"USDC","issuer":"GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN"},
       "cycle":{"interval":"month","intervalCount":1},"trialDays":14}'
```

To run against Stellar testnet instead of the mock executor, set
`STELLAR_RPC_URL`, `STELLAR_SPENDER_SECRET` and `RECUR_TOKEN_CONTRACT_ID` (see
[`.env.example`](.env.example)). [`docs/quickstart.md`](docs/quickstart.md)
walks through funding a payer, approving the engine, and driving three real
charges end to end with `pnpm testnet:e2e`.

## Layout

```
packages/core       domain model, money in stroops, billing-period arithmetic
packages/ledger     append-only double-entry ledger
packages/stellar    payment executors: SEP-41 allowance, and a mock for tests
packages/postgres   Postgres storage adapter + idempotent migrations
apps/api            REST API (Fastify)
apps/scheduler      billing loop + outbound webhook delivery
docs/adr            architecture decisions, and what was rejected
```

Every amount is a `bigint` of stroops. No float ever touches a balance.

## API

| Method | Path | |
| --- | --- | --- |
| `POST` | `/v1/plans` | create a plan |
| `GET` | `/v1/plans` | list your plans |
| `POST` | `/v1/plans/:id/archive` | stop new sign-ups and billing on a plan |
| `GET` | `/v1/subscriptions` | list subscriptions (`?status=active` …) |
| `POST` | `/v1/subscriptions` | subscribe a payer to a plan |
| `GET` | `/v1/subscriptions/:id` | read a subscription |
| `POST` | `/v1/subscriptions/:id/cancel` | cancel |
| `GET` | `/v1/subscriptions/:id/invoices` | invoice history |
| `GET` | `/v1/invoices` | all invoices, newest first |
| `GET` | `/v1/stats` | MRR per asset, subscriber counts, collection rate |
| `POST` | `/v1/webhooks` | register an endpoint (secret returned once) |
| `GET` | `/v1/webhooks` | list endpoints (secrets never returned) |
| `GET` | `/v1/events` | your recent events (`?type=invoice.paid`) |

Every `POST` accepts an `Idempotency-Key` header. Retrying with the same key
and body returns the original response (`Idempotent-Replayed: true`) instead
of creating a second plan or subscription; reusing a key with a different
body is rejected with `422 idempotency_key_reused`.

Webhooks are signed `HMAC-SHA256(secret, "<timestamp>.<body>")` in the
`Recur-Signature` header; `verify()` in `apps/scheduler/src/webhooks.ts` is the
reference implementation.

## Contributing

Good first issues are labelled [`good first issue`](../../issues). Start with
[CONTRIBUTING.md](CONTRIBUTING.md) — it covers the setup, the test conventions,
and what a reviewable pull request looks like here.

Issues are scoped so that one is one pull request. If an issue looks bigger than
that when you open it, say so on the issue and it will be split.

## Licence

MIT — see [LICENSE](LICENSE).
