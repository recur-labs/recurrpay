# Changelog

## Unreleased

### Added — durable storage
- `@recur/postgres`: Postgres adapter for every store port, selected with
  `DATABASE_URL` in the API and scheduler; idempotent migrations on boot.
- Unique index on `(subscription_id, period_start)`: the database refuses a
  second invoice for a period.
- Shared store contract suite run against memory, PGlite and (in CI) a real
  Postgres 16 server, including three months of billing with retries.
- `docker compose up` now runs the API against Postgres.
- Test count: 79 → 94.

### Security
- **Events and webhooks are now isolated per merchant.** Previously every
  event was stored without an owner, so `GET /v1/events` returned all
  merchants' events and the scheduler delivered each event to every merchant's
  webhook endpoint subscribed to that type. Events now carry `merchantId`, the
  event store is queried per merchant, and `subscribers()` only matches the
  owning merchant's endpoints. Covered by new tests in the API, engine and
  webhook suites.

### Added
- Merchant dashboard at `/dashboard`: MRR, paying subscribers, collection rate,
  amount collected on-chain, recent charges, activity feed, subscriptions with
  status filter and cancel, plan creation and archiving, invoices linked to
  Stellar Expert, and webhook endpoint management. One static file, no build
  step, strict CSP, no `innerHTML` for API data.
- `RECUR_DEMO=true` seeds a demo merchant by replaying four months of billing
  through the real engine against the mock executor.
- `Idempotency-Key` support on every `POST` endpoint.
- `GET /v1/subscriptions`, `GET /v1/invoices`, `GET /v1/stats`,
  `GET /v1/webhooks`, `POST /v1/plans/:id/archive`.
- `?type=` filter and `?limit=` on `GET /v1/events`.
- `monthlyStroops()` in `@recur/core` for integer-only MRR normalisation.
- `/health` reports the network (`mock`, `testnet`, `mainnet`).

### Changed
- Subscription responses include `planName` and `asset`; invoice responses
  include `asset` and `created`.
- Test count: 66 → 79.
