/**
 * Schema for the Postgres adapter. Every statement is idempotent so `migrate()`
 * can run on each boot. Amounts are stored as stroops in `bigint` columns,
 * mirroring the `bigint` used in memory: no numeric or float column ever holds
 * a balance.
 */
export const MIGRATIONS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS plans (
     id              text PRIMARY KEY,
     merchant_id     text NOT NULL,
     name            text NOT NULL,
     asset_code      text NOT NULL,
     asset_issuer    text,
     amount_stroops  bigint NOT NULL CHECK (amount_stroops >= 0),
     interval        text NOT NULL CHECK (interval IN ('day','week','month','year')),
     interval_count  integer NOT NULL CHECK (interval_count >= 1),
     trial_days      integer NOT NULL DEFAULT 0,
     active          boolean NOT NULL DEFAULT true,
     created_at      timestamptz NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS plans_merchant_idx ON plans (merchant_id)`,

  `CREATE TABLE IF NOT EXISTS subscriptions (
     id                  text PRIMARY KEY,
     plan_id             text NOT NULL REFERENCES plans(id),
     payer_account       text NOT NULL,
     payee_account       text NOT NULL,
     status              text NOT NULL,
     started_at          timestamptz NOT NULL,
     current_period_end  timestamptz NOT NULL,
     canceled_at         timestamptz,
     next_attempt_at     timestamptz,
     failure_count       integer NOT NULL DEFAULT 0
   )`,
  `CREATE INDEX IF NOT EXISTS subscriptions_plan_idx ON subscriptions (plan_id)`,
  `CREATE INDEX IF NOT EXISTS subscriptions_due_idx ON subscriptions (current_period_end)
     WHERE status IN ('active','trialing','past_due')`,

  `CREATE TABLE IF NOT EXISTS invoices (
     id               text PRIMARY KEY,
     subscription_id  text NOT NULL REFERENCES subscriptions(id),
     asset_code       text NOT NULL,
     asset_issuer     text,
     amount_stroops   bigint NOT NULL CHECK (amount_stroops >= 0),
     status           text NOT NULL,
     period_start     timestamptz NOT NULL,
     period_end       timestamptz NOT NULL,
     attempts         integer NOT NULL DEFAULT 0,
     tx_hash          text,
     failure_reason   text,
     created_at       timestamptz NOT NULL
   )`,
  // One invoice per subscription period, enforced by the database: even two
  // schedulers racing on the same tick cannot raise (and so charge) a period twice.
  `CREATE UNIQUE INDEX IF NOT EXISTS invoices_period_uniq
     ON invoices (subscription_id, period_start)`,

  `CREATE TABLE IF NOT EXISTS events (
     seq          bigserial PRIMARY KEY,
     id           text NOT NULL UNIQUE,
     merchant_id  text NOT NULL,
     type         text NOT NULL,
     created_at   timestamptz NOT NULL,
     data         jsonb NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS events_merchant_idx ON events (merchant_id, seq DESC)`,

  `CREATE TABLE IF NOT EXISTS webhook_endpoints (
     id           text PRIMARY KEY,
     merchant_id  text NOT NULL,
     url          text NOT NULL,
     secret       text NOT NULL,
     types        jsonb NOT NULL,
     active       boolean NOT NULL DEFAULT true
   )`,

  `CREATE TABLE IF NOT EXISTS idempotency_keys (
     merchant_id  text NOT NULL,
     key          text NOT NULL,
     fingerprint  text NOT NULL,
     status_code  integer NOT NULL,
     body         jsonb,
     created_at   timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (merchant_id, key)
   )`,
];
