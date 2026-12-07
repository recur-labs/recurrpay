import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createMemoryStores, parseAmount, type Plan, type Stores, type Subscription } from "@recur/core";
import { Ledger } from "@recur/ledger";
import { MockExecutor } from "@recur/stellar";
import { runBillingCycle } from "@recur/scheduler";
import { createPostgresStores, migrate, type Queryable } from "./index.js";

/**
 * One contract, every adapter. The in-memory store defines the semantics
 * (ADR 0002); the Postgres adapter must match it exactly. PGlite runs real
 * Postgres in-process so this suite needs no services; set DATABASE_URL to run
 * it against a Postgres server as well (CI does).
 */

const USDC = { code: "USDC", issuer: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN" };
const PAYER = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const PAYEE = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const t0 = new Date("2026-01-15T00:00:00.000Z");

const TABLES = "idempotency_keys, webhook_endpoints, events, invoices, subscriptions, plans";

interface Adapter {
  name: string;
  fresh(): Promise<Stores>;
  close?(): Promise<void>;
}

const adapters: Adapter[] = [
  { name: "memory", fresh: async () => createMemoryStores() },
  (() => {
    let db: PGlite | undefined;
    return {
      name: "postgres (PGlite)",
      async fresh() {
        db ??= new PGlite();
        await migrate(db as unknown as Queryable);
        await db.query(`TRUNCATE ${TABLES}`);
        return createPostgresStores(db as unknown as Queryable);
      },
      async close() {
        await db?.close();
      },
    };
  })(),
];

if (process.env.DATABASE_URL) {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  adapters.push({
    name: "postgres (server)",
    async fresh() {
      await migrate(pool);
      await pool.query(`TRUNCATE ${TABLES}`);
      return createPostgresStores(pool);
    },
    close: () => pool.end(),
  });
}

afterAll(async () => {
  for (const a of adapters) await a.close?.();
});

const plan = (overrides: Partial<Plan> = {}): Plan => ({
  id: "plan_1",
  merchantId: "mrc_1",
  name: "Pro",
  amount: parseAmount(USDC, "10.1234567"),
  cycle: { interval: "month", intervalCount: 1 },
  trialDays: 0,
  active: true,
  createdAt: t0,
  ...overrides,
});

const subscription = (overrides: Partial<Subscription> = {}): Subscription => ({
  id: "sub_1",
  planId: "plan_1",
  payerAccount: PAYER,
  payeeAccount: PAYEE,
  status: "active",
  startedAt: t0,
  currentPeriodEnd: t0,
  failureCount: 0,
  ...overrides,
});

for (const adapter of adapters) {
  describe(`store contract: ${adapter.name}`, () => {
    let stores: Stores;
    beforeEach(async () => {
      stores = await adapter.fresh();
    });

    it("round-trips a plan exactly, including stroop precision", async () => {
      await stores.plans.create(plan());
      await stores.plans.create(plan({ id: "plan_x", merchantId: "mrc_2", amount: parseAmount({ code: "XLM" }, "1") }));
      expect(await stores.plans.get("plan_1")).toEqual(plan());
      expect((await stores.plans.get("plan_x"))?.amount.asset).toEqual({ code: "XLM" });
      expect((await stores.plans.list("mrc_1")).map((p) => p.id)).toEqual(["plan_1"]);
      expect(await stores.plans.get("missing")).toBeNull();
      expect(await stores.plans.update("plan_1", { active: false })).toEqual(plan({ active: false }));
    });

    it("updates subscriptions and clears fields patched with undefined", async () => {
      await stores.plans.create(plan());
      await stores.subscriptions.create(subscription());
      const retryAt = new Date(t0.getTime() + 3_600_000);
      await stores.subscriptions.update("sub_1", { status: "past_due", nextAttemptAt: retryAt, failureCount: 1 });
      expect(await stores.subscriptions.get("sub_1")).toEqual(
        subscription({ status: "past_due", nextAttemptAt: retryAt, failureCount: 1 }),
      );
      const cleared = await stores.subscriptions.update("sub_1", { status: "active", nextAttemptAt: undefined });
      expect(cleared.nextAttemptAt).toBeUndefined();
      await expect(stores.subscriptions.update("nope", { status: "active" })).rejects.toThrow();
    });

    it("selects due subscriptions the same way, honouring retry backoff", async () => {
      await stores.plans.create(plan());
      await stores.subscriptions.create(subscription({ id: "sub_due" }));
      await stores.subscriptions.create(subscription({ id: "sub_future", currentPeriodEnd: new Date(t0.getTime() + 86_400_000) }));
      await stores.subscriptions.create(subscription({ id: "sub_canceled", status: "canceled" }));
      await stores.subscriptions.create(
        subscription({ id: "sub_backoff", status: "past_due", nextAttemptAt: new Date(t0.getTime() + 60_000) }),
      );
      expect((await stores.subscriptions.due(t0)).map((s) => s.id)).toEqual(["sub_due"]);
      expect((await stores.subscriptions.listByPlan("plan_1")).length).toBe(4);
    });

    it("finds invoices by period and keeps them ordered", async () => {
      await stores.plans.create(plan());
      await stores.subscriptions.create(subscription());
      const base = {
        subscriptionId: "sub_1",
        amount: plan().amount,
        status: "open" as const,
        attempts: 0,
        createdAt: t0,
      };
      await stores.invoices.create({ ...base, id: "in_2", periodStart: new Date("2026-03-01Z"), periodEnd: new Date("2026-04-01Z") });
      await stores.invoices.create({ ...base, id: "in_1", periodStart: new Date("2026-02-01Z"), periodEnd: new Date("2026-03-01Z") });
      expect((await stores.invoices.listBySubscription("sub_1")).map((i) => i.id)).toEqual(["in_1", "in_2"]);
      expect((await stores.invoices.findByPeriod("sub_1", new Date("2026-03-01Z")))?.id).toBe("in_2");
      const paid = await stores.invoices.update("in_1", { status: "paid", attempts: 1, txHash: "abc" });
      expect(paid).toMatchObject({ status: "paid", attempts: 1, txHash: "abc" });
    });

    it("scopes events to their merchant, newest first", async () => {
      for (const [i, m] of ["mrc_1", "mrc_2", "mrc_1"].entries()) {
        await stores.events.append({ id: `evt_${i}`, type: "invoice.paid", merchantId: m, createdAt: t0, data: { i } });
      }
      expect((await stores.events.list("mrc_1", 10)).map((e) => e.id)).toEqual(["evt_2", "evt_0"]);
      expect((await stores.events.list("mrc_1", 1)).map((e) => e.data)).toEqual([{ i: 2 }]);
    });

    it("stores webhooks and idempotent responses", async () => {
      const hook = { id: "whk_1", merchantId: "mrc_1", url: "https://x.example", secret: "s", types: ["invoice.paid" as const], active: true };
      await stores.webhooks.create(hook);
      expect(await stores.webhooks.listByMerchant("mrc_1")).toEqual([hook]);
      expect(await stores.webhooks.active()).toEqual([hook]);

      await stores.idempotency.put("mrc_1", "k", { fingerprint: "f", statusCode: 201, body: { id: "plan_1" } });
      expect(await stores.idempotency.get("mrc_1", "k")).toEqual({ fingerprint: "f", statusCode: 201, body: { id: "plan_1" } });
      expect(await stores.idempotency.get("mrc_2", "k")).toBeNull();
    });

    it("runs three months of real billing with identical results", async () => {
      await stores.plans.create(plan());
      await stores.subscriptions.create(subscription());
      const executor = new MockExecutor();
      executor.approve(PAYER, "tok", parseAmount(USDC, "1000").stroops);
      executor.failNext(1);
      let now = t0;
      const deps = { stores, executor, ledger: new Ledger(), clock: { now: () => now }, tokenContractFor: () => "tok" };
      for (let day = 0; day < 92; day++) {
        now = new Date(t0.getTime() + day * 86_400_000);
        await runBillingCycle(deps);
        await runBillingCycle(deps); // a retried tick must never double-charge
      }
      const invoices = await stores.invoices.listBySubscription("sub_1");
      expect(invoices.map((i) => [i.periodStart.toISOString().slice(0, 10), i.status])).toEqual([
        ["2026-01-15", "paid"],
        ["2026-02-15", "paid"],
        ["2026-03-15", "paid"],
        ["2026-04-15", "paid"],
      ]);
      expect(invoices[0]?.attempts).toBe(2);
      expect(executor.charges.length).toBe(4);
    });
  });
}

describe("postgres-only guarantees", () => {
  it("rejects a second invoice for the same period at the database level", async () => {
    const db = new PGlite();
    await migrate(db as unknown as Queryable);
    await migrate(db as unknown as Queryable); // migrations are idempotent
    const stores = createPostgresStores(db as unknown as Queryable);
    await stores.plans.create(plan());
    await stores.subscriptions.create(subscription());
    const inv = { subscriptionId: "sub_1", amount: plan().amount, status: "open" as const, attempts: 0, createdAt: t0, periodStart: t0, periodEnd: t0 };
    await stores.invoices.create({ ...inv, id: "in_a" });
    await expect(stores.invoices.create({ ...inv, id: "in_b" })).rejects.toThrow();
    await db.close();
  });
});
