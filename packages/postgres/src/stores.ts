import type {
  Asset,
  BillingCycle,
  Event,
  EventStore,
  EventType,
  IdempotencyStore,
  Invoice,
  InvoiceStatus,
  InvoiceStore,
  Plan,
  PlanStore,
  StoredResponse,
  Stores,
  Subscription,
  SubscriptionStatus,
  SubscriptionStore,
  WebhookEndpoint,
  WebhookStore,
} from "@recur/core";
import { MIGRATIONS } from "./schema.js";

/**
 * The one method the adapter needs. A `pg.Pool`, a `pg.Client` and PGlite all
 * satisfy it, so the adapter carries no driver dependency of its own.
 */
export interface Queryable {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

type Row = Record<string, unknown>;

export async function migrate(db: Queryable): Promise<void> {
  for (const statement of MIGRATIONS) await db.query(statement);
}

export function createPostgresStores(db: Queryable): Stores {
  return {
    plans: new PgPlanStore(db),
    subscriptions: new PgSubscriptionStore(db),
    invoices: new PgInvoiceStore(db),
    events: new PgEventStore(db),
    webhooks: new PgWebhookStore(db),
    idempotency: new PgIdempotencyStore(db),
  };
}

// ---- row mapping ---------------------------------------------------------

const stroops = (v: unknown): bigint => BigInt(String(v));
const date = (v: unknown): Date => (v instanceof Date ? v : new Date(String(v)));
const optDate = (v: unknown): Date | undefined => (v == null ? undefined : date(v));
const optString = (v: unknown): string | undefined => (v == null ? undefined : String(v));
const json = <T>(v: unknown): T => (typeof v === "string" ? JSON.parse(v) : v) as T;
const asset = (r: Row): Asset =>
  r.asset_issuer == null
    ? { code: String(r.asset_code) }
    : { code: String(r.asset_code), issuer: String(r.asset_issuer) };

function toPlan(r: Row): Plan {
  return {
    id: String(r.id),
    merchantId: String(r.merchant_id),
    name: String(r.name),
    amount: { asset: asset(r), stroops: stroops(r.amount_stroops) },
    cycle: { interval: r.interval as BillingCycle["interval"], intervalCount: Number(r.interval_count) },
    trialDays: Number(r.trial_days),
    active: Boolean(r.active),
    createdAt: date(r.created_at),
  };
}

function toSubscription(r: Row): Subscription {
  const s: Subscription = {
    id: String(r.id),
    planId: String(r.plan_id),
    payerAccount: String(r.payer_account),
    payeeAccount: String(r.payee_account),
    status: r.status as SubscriptionStatus,
    startedAt: date(r.started_at),
    currentPeriodEnd: date(r.current_period_end),
    failureCount: Number(r.failure_count),
  };
  const canceledAt = optDate(r.canceled_at);
  const nextAttemptAt = optDate(r.next_attempt_at);
  return {
    ...s,
    ...(canceledAt ? { canceledAt } : {}),
    ...(nextAttemptAt ? { nextAttemptAt } : {}),
  };
}

function toInvoice(r: Row): Invoice {
  const txHash = optString(r.tx_hash);
  const failureReason = optString(r.failure_reason);
  return {
    id: String(r.id),
    subscriptionId: String(r.subscription_id),
    amount: { asset: asset(r), stroops: stroops(r.amount_stroops) },
    status: r.status as InvoiceStatus,
    periodStart: date(r.period_start),
    periodEnd: date(r.period_end),
    attempts: Number(r.attempts),
    createdAt: date(r.created_at),
    ...(txHash ? { txHash } : {}),
    ...(failureReason ? { failureReason } : {}),
  };
}

/**
 * Builds `SET col = $n, …` from a patch. A key present with value `undefined`
 * clears the column, matching the in-memory adapter's spread semantics.
 */
function setClause(
  patch: Record<string, unknown>,
  columns: Record<string, string>,
  encode: (key: string, value: unknown) => unknown[] = (_k, v) => [v],
): { sql: string; params: unknown[] } {
  const parts: string[] = [];
  const params: unknown[] = [];
  for (const key of Object.keys(patch)) {
    const column = columns[key];
    if (!column) throw new Error(`cannot update field: ${key}`);
    const cols = column.split(",");
    const values = encode(key, patch[key]);
    cols.forEach((col, i) => {
      params.push(values[i] === undefined ? null : values[i]);
      parts.push(`${col} = $${params.length}`);
    });
  }
  return { sql: parts.join(", "), params };
}

// ---- stores --------------------------------------------------------------

class PgPlanStore implements PlanStore {
  constructor(private readonly db: Queryable) {}

  async create(plan: Plan): Promise<Plan> {
    await this.db.query(
      `INSERT INTO plans (id, merchant_id, name, asset_code, asset_issuer, amount_stroops,
                          interval, interval_count, trial_days, active, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        plan.id, plan.merchantId, plan.name, plan.amount.asset.code, plan.amount.asset.issuer ?? null,
        plan.amount.stroops.toString(), plan.cycle.interval, plan.cycle.intervalCount,
        plan.trialDays, plan.active, plan.createdAt,
      ],
    );
    return plan;
  }

  async get(id: string): Promise<Plan | null> {
    const { rows } = await this.db.query<Row>(`SELECT * FROM plans WHERE id = $1`, [id]);
    return rows[0] ? toPlan(rows[0]) : null;
  }

  async list(merchantId: string): Promise<Plan[]> {
    const { rows } = await this.db.query<Row>(
      `SELECT * FROM plans WHERE merchant_id = $1 ORDER BY created_at, id`,
      [merchantId],
    );
    return rows.map(toPlan);
  }

  async update(id: string, patch: Partial<Omit<Plan, "id" | "merchantId">>): Promise<Plan> {
    const { sql, params } = setClause(
      patch,
      {
        name: "name",
        amount: "asset_code,asset_issuer,amount_stroops",
        cycle: "interval,interval_count",
        trialDays: "trial_days",
        active: "active",
        createdAt: "created_at",
      },
      (key, value) => {
        if (key === "amount") {
          const m = value as Plan["amount"];
          return [m.asset.code, m.asset.issuer ?? null, m.stroops.toString()];
        }
        if (key === "cycle") {
          const c = value as BillingCycle;
          return [c.interval, c.intervalCount];
        }
        return [value];
      },
    );
    const { rows } = await this.db.query<Row>(
      `UPDATE plans SET ${sql} WHERE id = $${params.length + 1} RETURNING *`,
      [...params, id],
    );
    if (!rows[0]) throw new Error(`plan not found: ${id}`);
    return toPlan(rows[0]);
  }
}

class PgSubscriptionStore implements SubscriptionStore {
  constructor(private readonly db: Queryable) {}

  async create(s: Subscription): Promise<Subscription> {
    await this.db.query(
      `INSERT INTO subscriptions (id, plan_id, payer_account, payee_account, status, started_at,
                                  current_period_end, canceled_at, next_attempt_at, failure_count)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        s.id, s.planId, s.payerAccount, s.payeeAccount, s.status, s.startedAt,
        s.currentPeriodEnd, s.canceledAt ?? null, s.nextAttemptAt ?? null, s.failureCount,
      ],
    );
    return s;
  }

  async get(id: string): Promise<Subscription | null> {
    const { rows } = await this.db.query<Row>(`SELECT * FROM subscriptions WHERE id = $1`, [id]);
    return rows[0] ? toSubscription(rows[0]) : null;
  }

  async update(id: string, patch: Partial<Omit<Subscription, "id">>): Promise<Subscription> {
    const { sql, params } = setClause(patch, {
      planId: "plan_id",
      payerAccount: "payer_account",
      payeeAccount: "payee_account",
      status: "status",
      startedAt: "started_at",
      currentPeriodEnd: "current_period_end",
      canceledAt: "canceled_at",
      nextAttemptAt: "next_attempt_at",
      failureCount: "failure_count",
    });
    const { rows } = await this.db.query<Row>(
      `UPDATE subscriptions SET ${sql} WHERE id = $${params.length + 1} RETURNING *`,
      [...params, id],
    );
    if (!rows[0]) throw new Error(`subscription not found: ${id}`);
    return toSubscription(rows[0]);
  }

  async due(at: Date): Promise<Subscription[]> {
    const { rows } = await this.db.query<Row>(
      `SELECT * FROM subscriptions
        WHERE status IN ('active','trialing','past_due')
          AND current_period_end <= $1
          AND (next_attempt_at IS NULL OR next_attempt_at <= $1)
        ORDER BY current_period_end, id`,
      [at],
    );
    return rows.map(toSubscription);
  }

  async listByPlan(planId: string): Promise<Subscription[]> {
    const { rows } = await this.db.query<Row>(
      `SELECT * FROM subscriptions WHERE plan_id = $1 ORDER BY started_at, id`,
      [planId],
    );
    return rows.map(toSubscription);
  }
}

class PgInvoiceStore implements InvoiceStore {
  constructor(private readonly db: Queryable) {}

  async create(i: Invoice): Promise<Invoice> {
    await this.db.query(
      `INSERT INTO invoices (id, subscription_id, asset_code, asset_issuer, amount_stroops, status,
                             period_start, period_end, attempts, tx_hash, failure_reason, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        i.id, i.subscriptionId, i.amount.asset.code, i.amount.asset.issuer ?? null,
        i.amount.stroops.toString(), i.status, i.periodStart, i.periodEnd, i.attempts,
        i.txHash ?? null, i.failureReason ?? null, i.createdAt,
      ],
    );
    return i;
  }

  async get(id: string): Promise<Invoice | null> {
    const { rows } = await this.db.query<Row>(`SELECT * FROM invoices WHERE id = $1`, [id]);
    return rows[0] ? toInvoice(rows[0]) : null;
  }

  async update(id: string, patch: Partial<Omit<Invoice, "id">>): Promise<Invoice> {
    const { sql, params } = setClause(
      patch,
      {
        subscriptionId: "subscription_id",
        amount: "asset_code,asset_issuer,amount_stroops",
        status: "status",
        periodStart: "period_start",
        periodEnd: "period_end",
        attempts: "attempts",
        txHash: "tx_hash",
        failureReason: "failure_reason",
        createdAt: "created_at",
      },
      (key, value) => {
        if (key === "amount") {
          const m = value as Invoice["amount"];
          return [m.asset.code, m.asset.issuer ?? null, m.stroops.toString()];
        }
        return [value];
      },
    );
    const { rows } = await this.db.query<Row>(
      `UPDATE invoices SET ${sql} WHERE id = $${params.length + 1} RETURNING *`,
      [...params, id],
    );
    if (!rows[0]) throw new Error(`invoice not found: ${id}`);
    return toInvoice(rows[0]);
  }

  async listBySubscription(subscriptionId: string): Promise<Invoice[]> {
    const { rows } = await this.db.query<Row>(
      `SELECT * FROM invoices WHERE subscription_id = $1 ORDER BY period_start`,
      [subscriptionId],
    );
    return rows.map(toInvoice);
  }

  async findByPeriod(subscriptionId: string, periodStart: Date): Promise<Invoice | null> {
    const { rows } = await this.db.query<Row>(
      `SELECT * FROM invoices WHERE subscription_id = $1 AND period_start = $2`,
      [subscriptionId, periodStart],
    );
    return rows[0] ? toInvoice(rows[0]) : null;
  }
}

class PgEventStore implements EventStore {
  constructor(private readonly db: Queryable) {}

  async append(event: Event): Promise<Event> {
    await this.db.query(
      `INSERT INTO events (id, merchant_id, type, created_at, data) VALUES ($1,$2,$3,$4,$5)`,
      [event.id, event.merchantId, event.type, event.createdAt, JSON.stringify(event.data ?? null)],
    );
    return event;
  }

  async list(merchantId: string, limit: number): Promise<Event[]> {
    const { rows } = await this.db.query<Row>(
      `SELECT * FROM events WHERE merchant_id = $1 ORDER BY seq DESC LIMIT $2`,
      [merchantId, limit],
    );
    return rows.map((r) => ({
      id: String(r.id),
      type: r.type as EventType,
      merchantId: String(r.merchant_id),
      createdAt: date(r.created_at),
      data: json(r.data),
    }));
  }
}

class PgWebhookStore implements WebhookStore {
  constructor(private readonly db: Queryable) {}

  async create(e: WebhookEndpoint): Promise<WebhookEndpoint> {
    await this.db.query(
      `INSERT INTO webhook_endpoints (id, merchant_id, url, secret, types, active)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [e.id, e.merchantId, e.url, e.secret, JSON.stringify(e.types), e.active],
    );
    return e;
  }

  async listByMerchant(merchantId: string): Promise<WebhookEndpoint[]> {
    const { rows } = await this.db.query<Row>(
      `SELECT * FROM webhook_endpoints WHERE merchant_id = $1 ORDER BY id`,
      [merchantId],
    );
    return rows.map(toWebhook);
  }

  async active(): Promise<WebhookEndpoint[]> {
    const { rows } = await this.db.query<Row>(
      `SELECT * FROM webhook_endpoints WHERE active ORDER BY id`,
    );
    return rows.map(toWebhook);
  }
}

function toWebhook(r: Row): WebhookEndpoint {
  return {
    id: String(r.id),
    merchantId: String(r.merchant_id),
    url: String(r.url),
    secret: String(r.secret),
    types: json<EventType[]>(r.types),
    active: Boolean(r.active),
  };
}

class PgIdempotencyStore implements IdempotencyStore {
  constructor(private readonly db: Queryable) {}

  async get(merchantId: string, key: string): Promise<StoredResponse | null> {
    const { rows } = await this.db.query<Row>(
      `SELECT * FROM idempotency_keys WHERE merchant_id = $1 AND key = $2`,
      [merchantId, key],
    );
    const r = rows[0];
    return r
      ? { fingerprint: String(r.fingerprint), statusCode: Number(r.status_code), body: json(r.body) }
      : null;
  }

  async put(merchantId: string, key: string, response: StoredResponse): Promise<void> {
    // First writer wins: a concurrent duplicate never overwrites the stored response.
    await this.db.query(
      `INSERT INTO idempotency_keys (merchant_id, key, fingerprint, status_code, body)
       VALUES ($1,$2,$3,$4,$5) ON CONFLICT (merchant_id, key) DO NOTHING`,
      [merchantId, key, response.fingerprint, response.statusCode, JSON.stringify(response.body ?? null)],
    );
  }
}
