import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  advance,
  createPlanSchema,
  createSubscriptionSchema,
  createWebhookSchema,
  firstPeriod,
  formatAmount,
  money,
  monthlyStroops,
  newId,
  parseAmount,
  systemClock,
  type Clock,
  type EventType,
  type Invoice,
  type Plan,
  type Stores,
  type Subscription,
  type SubscriptionStatus,
} from "@recur/core";

const IDEMPOTENCY_HEADER = "idempotency-key";
const PUBLIC_PATHS = new Set(["/health", "/", "/dashboard"]);
const SUBSCRIPTION_STATUSES: readonly SubscriptionStatus[] = [
  "trialing",
  "active",
  "past_due",
  "canceled",
  "ended",
];

let dashboardHtml: string | undefined;
function dashboard(): string {
  dashboardHtml ??= readFileSync(new URL("./public/dashboard.html", import.meta.url), "utf8");
  return dashboardHtml;
}

export interface ApiDeps {
  readonly stores: Stores;
  readonly clock?: Clock;
  /** Maps an API key to the merchant it authenticates. */
  readonly apiKeys: ReadonlyMap<string, string>;
  /** Network label shown on the dashboard: "testnet", "mainnet" or "mock". */
  readonly network?: string;
}

declare module "fastify" {
  interface FastifyRequest {
    merchantId: string;
  }
}

export function buildServer(deps: ApiDeps): FastifyInstance {
  const clock = deps.clock ?? systemClock;
  const app = Fastify({ logger: false });

  app.decorateRequest("merchantId", "");

  app.get("/health", async () => ({
    status: "ok",
    time: clock.now().toISOString(),
    network: deps.network ?? "mock",
  }));

  // The dashboard is a static page; it authenticates its own API calls with the
  // key the operator pastes in, so the page itself needs no key.
  app.get("/", async (_request, reply) => reply.redirect("/dashboard"));
  app.get("/dashboard", async (_request, reply) =>
    reply
      .type("text/html; charset=utf-8")
      .header("content-security-policy", "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'")
      .header("x-content-type-options", "nosniff")
      .send(dashboard()),
  );

  app.addHook("onRequest", async (request: FastifyRequest, reply) => {
    if (PUBLIC_PATHS.has(request.url.split("?")[0]!)) return;
    const key = request.headers["x-api-key"];
    const merchantId = typeof key === "string" ? deps.apiKeys.get(key) : undefined;
    if (!merchantId) {
      return reply.code(401).send({ error: "unauthorized", message: "missing or unknown API key" });
    }
    request.merchantId = merchantId;
  });

  // Idempotency keys: a retried POST with the same key and body replays the
  // original response; the same key with a different body is a client bug.
  app.addHook("preHandler", async (request, reply) => {
    if (request.method !== "POST") return;
    const key = request.headers[IDEMPOTENCY_HEADER];
    if (typeof key !== "string" || key.length === 0) return;
    if (key.length > 255) {
      return reply.code(400).send({ error: "invalid_idempotency_key" });
    }
    const fingerprint = fingerprintOf(request.method, request.url, request.body);
    const stored = await deps.stores.idempotency.get(request.merchantId, key);
    if (!stored) return;
    if (stored.fingerprint !== fingerprint) {
      return reply.code(422).send({
        error: "idempotency_key_reused",
        message: "this Idempotency-Key was already used with a different request",
      });
    }
    return reply.code(stored.statusCode).header("idempotent-replayed", "true").send(stored.body);
  });

  app.addHook("onSend", async (request, reply, payload) => {
    if (request.method !== "POST" || reply.getHeader("idempotent-replayed")) return payload;
    const key = request.headers[IDEMPOTENCY_HEADER];
    if (typeof key !== "string" || key.length === 0 || key.length > 255) return payload;
    if (reply.statusCode >= 500 || reply.statusCode === 401) return payload;
    await deps.stores.idempotency.put(request.merchantId, key, {
      fingerprint: fingerprintOf(request.method, request.url, request.body),
      statusCode: reply.statusCode,
      body: typeof payload === "string" ? JSON.parse(payload) : payload,
    });
    return payload;
  });

  app.post("/v1/plans", async (request, reply) => {
    const parsed = createPlanSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(422).send({ error: "invalid_request", issues: parsed.error.issues });
    }
    const input = parsed.data;
    const plan: Plan = {
      id: newId("plan"),
      merchantId: request.merchantId,
      name: input.name,
      amount: parseAmount(input.asset, input.amount),
      cycle: input.cycle,
      trialDays: input.trialDays,
      active: true,
      createdAt: clock.now(),
    };
    await deps.stores.plans.create(plan);
    return reply.code(201).send(serializePlan(plan));
  });

  app.get("/v1/plans", async (request) => {
    const plans = await deps.stores.plans.list(request.merchantId);
    return { data: plans.map(serializePlan) };
  });

  app.get<{ Params: { id: string } }>("/v1/plans/:id", async (request, reply) => {
    const plan = await deps.stores.plans.get(request.params.id);
    if (!plan || plan.merchantId !== request.merchantId) {
      return reply.code(404).send({ error: "not_found" });
    }
    return serializePlan(plan);
  });

  app.post<{ Params: { id: string } }>("/v1/plans/:id/archive", async (request, reply) => {
    const plan = await deps.stores.plans.get(request.params.id);
    if (!plan || plan.merchantId !== request.merchantId) {
      return reply.code(404).send({ error: "not_found" });
    }
    if (!plan.active) return reply.code(409).send({ error: "plan_archived" });
    // Archiving stops new sign-ups and pauses billing for existing subscribers;
    // it never deletes history.
    const updated = await deps.stores.plans.update(plan.id, { active: false });
    return serializePlan(updated);
  });

  app.get<{ Querystring: { status?: string; limit?: string } }>(
    "/v1/subscriptions",
    async (request, reply) => {
      const status = request.query.status;
      if (status !== undefined && !SUBSCRIPTION_STATUSES.includes(status as SubscriptionStatus)) {
        return reply.code(422).send({
          error: "invalid_request",
          message: `status must be one of ${SUBSCRIPTION_STATUSES.join(", ")}`,
        });
      }
      const limit = clampLimit(request.query.limit);
      const rows = await merchantSubscriptions(deps, request.merchantId);
      const data = rows
        .filter(({ subscription }) => !status || subscription.status === status)
        .sort((a, b) => b.subscription.startedAt.getTime() - a.subscription.startedAt.getTime())
        .slice(0, limit)
        .map(({ subscription, plan }) => serializeSubscription(subscription, plan));
      return { data };
    },
  );

  app.post("/v1/subscriptions", async (request, reply) => {
    const parsed = createSubscriptionSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(422).send({ error: "invalid_request", issues: parsed.error.issues });
    }
    const input = parsed.data;
    const plan = await deps.stores.plans.get(input.planId);
    if (!plan || plan.merchantId !== request.merchantId) {
      return reply.code(404).send({ error: "not_found", message: "unknown plan" });
    }
    if (!plan.active) {
      return reply.code(409).send({ error: "plan_archived" });
    }

    const startedAt = input.startAt ? new Date(input.startAt) : clock.now();
    const period = firstPeriod(startedAt, plan.cycle, plan.trialDays);
    const subscription: Subscription = {
      id: newId("sub"),
      planId: plan.id,
      payerAccount: input.payerAccount,
      payeeAccount: input.payeeAccount,
      status: plan.trialDays > 0 ? "trialing" : "active",
      startedAt,
      currentPeriodEnd: period.start,
      failureCount: 0,
    };
    await deps.stores.subscriptions.create(subscription);
    await deps.stores.events.append({
      id: newId("evt"),
      type: "subscription.created",
      merchantId: request.merchantId,
      createdAt: clock.now(),
      data: { subscription: subscription.id, plan: plan.id },
    });
    return reply.code(201).send(serializeSubscription(subscription, plan));
  });

  app.get<{ Params: { id: string } }>("/v1/subscriptions/:id", async (request, reply) => {
    const found = await loadSubscription(deps, request.params.id, request.merchantId);
    if (!found) return reply.code(404).send({ error: "not_found" });
    return serializeSubscription(found.subscription, found.plan);
  });

  app.post<{ Params: { id: string } }>(
    "/v1/subscriptions/:id/cancel",
    async (request, reply) => {
      const found = await loadSubscription(deps, request.params.id, request.merchantId);
      if (!found) return reply.code(404).send({ error: "not_found" });
      if (found.subscription.status === "canceled") {
        return reply.code(409).send({ error: "already_canceled" });
      }
      const updated = await deps.stores.subscriptions.update(found.subscription.id, {
        status: "canceled",
        canceledAt: clock.now(),
      });
      await deps.stores.events.append({
        id: newId("evt"),
        type: "subscription.canceled",
        merchantId: request.merchantId,
        createdAt: clock.now(),
        data: { subscription: updated.id },
      });
      return serializeSubscription(updated, found.plan);
    },
  );

  app.get<{ Params: { id: string } }>(
    "/v1/subscriptions/:id/invoices",
    async (request, reply) => {
      const found = await loadSubscription(deps, request.params.id, request.merchantId);
      if (!found) return reply.code(404).send({ error: "not_found" });
      const invoices = await deps.stores.invoices.listBySubscription(found.subscription.id);
      return { data: invoices.map(serializeInvoice) };
    },
  );

  app.get<{ Querystring: { limit?: string } }>("/v1/invoices", async (request) => {
    const limit = clampLimit(request.query.limit);
    const rows = await merchantSubscriptions(deps, request.merchantId);
    const invoices = (
      await Promise.all(
        rows.map(({ subscription }) => deps.stores.invoices.listBySubscription(subscription.id)),
      )
    ).flat();
    invoices.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return { data: invoices.slice(0, limit).map(serializeInvoice) };
  });

  app.get("/v1/stats", async (request) => {
    const rows = await merchantSubscriptions(deps, request.merchantId);
    const counts: Record<SubscriptionStatus, number> = {
      trialing: 0,
      active: 0,
      past_due: 0,
      canceled: 0,
      ended: 0,
    };
    // Per-asset totals: amounts in different assets are never summed together.
    const mrr = new Map<string, { asset: Plan["amount"]["asset"]; stroops: bigint }>();
    const collected = new Map<string, { asset: Plan["amount"]["asset"]; stroops: bigint }>();
    let paid = 0;
    let failed = 0;
    let open = 0;

    for (const { subscription, plan } of rows) {
      counts[subscription.status] += 1;
      const key = assetKey(plan.amount.asset);
      if (subscription.status === "active" || subscription.status === "past_due") {
        const entry = mrr.get(key) ?? { asset: plan.amount.asset, stroops: 0n };
        entry.stroops += monthlyStroops(plan.amount.stroops, plan.cycle);
        mrr.set(key, entry);
      }
      for (const invoice of await deps.stores.invoices.listBySubscription(subscription.id)) {
        if (invoice.status === "paid") {
          paid += 1;
          const entry = collected.get(key) ?? { asset: invoice.amount.asset, stroops: 0n };
          entry.stroops += invoice.amount.stroops;
          collected.set(key, entry);
        } else if (invoice.status === "failed") failed += 1;
        else if (invoice.status === "open") open += 1;
      }
    }

    const settled = paid + failed;
    const plans = await deps.stores.plans.list(request.merchantId);
    const toList = (m: typeof mrr) =>
      [...m.values()].map(({ asset, stroops }) => ({
        asset,
        amount: formatAmount(money(asset, stroops)),
      }));
    return {
      subscriptions: { ...counts, total: rows.length },
      plans: { active: plans.filter((p) => p.active).length, total: plans.length },
      invoices: { paid, failed, open },
      collectionRate: settled === 0 ? null : Number((paid / settled).toFixed(4)),
      mrr: toList(mrr),
      collected: toList(collected),
    };
  });

  app.get("/v1/webhooks", async (request) => {
    const endpoints = await deps.stores.webhooks.listByMerchant(request.merchantId);
    // Secrets are shown once at creation and never listed.
    return {
      data: endpoints.map((e) => ({ id: e.id, url: e.url, types: e.types, active: e.active })),
    };
  });

  app.post("/v1/webhooks", async (request, reply) => {
    const parsed = createWebhookSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(422).send({ error: "invalid_request", issues: parsed.error.issues });
    }
    const secret = `whsec_${randomBytes(24).toString("hex")}`;
    const endpoint = await deps.stores.webhooks.create({
      id: newId("whk"),
      merchantId: request.merchantId,
      url: parsed.data.url,
      secret,
      types: parsed.data.types,
      active: true,
    });
    // The secret is returned once, at creation, and never read back.
    return reply.code(201).send({
      id: endpoint.id,
      url: endpoint.url,
      types: endpoint.types,
      secret,
    });
  });

  app.get<{ Querystring: { limit?: string; type?: string } }>("/v1/events", async (request) => {
    const type = request.query.type as EventType | undefined;
    const events = (
      await deps.stores.events.list(request.merchantId, type ? 500 : clampLimit(request.query.limit))
    )
      .filter((e) => !type || e.type === type)
      .slice(0, clampLimit(request.query.limit));
    return {
      data: events.map((e) => ({
        id: e.id,
        type: e.type,
        created: e.createdAt.toISOString(),
        data: e.data,
      })),
    };
  });

  app.setNotFoundHandler(async (_request, reply) =>
    reply.code(404).send({ error: "not_found" }),
  );

  return app;
}

function clampLimit(raw: string | undefined): number {
  const n = Number(raw ?? 50);
  if (!Number.isFinite(n)) return 50;
  return Math.min(Math.max(Math.trunc(n), 1), 200);
}

function assetKey(asset: Plan["amount"]["asset"]): string {
  return asset.issuer ? `${asset.code}:${asset.issuer}` : asset.code;
}

function fingerprintOf(method: string, url: string, body: unknown): string {
  return createHash("sha256")
    .update(`${method} ${url}\n${JSON.stringify(body ?? null)}`)
    .digest("hex");
}

async function merchantSubscriptions(
  deps: ApiDeps,
  merchantId: string,
): Promise<Array<{ subscription: Subscription; plan: Plan }>> {
  const plans = await deps.stores.plans.list(merchantId);
  const groups = await Promise.all(
    plans.map(async (plan) =>
      (await deps.stores.subscriptions.listByPlan(plan.id)).map((subscription) => ({
        subscription,
        plan,
      })),
    ),
  );
  return groups.flat();
}

async function loadSubscription(
  deps: ApiDeps,
  id: string,
  merchantId: string,
): Promise<{ subscription: Subscription; plan: Plan } | null> {
  const subscription = await deps.stores.subscriptions.get(id);
  if (!subscription) return null;
  const plan = await deps.stores.plans.get(subscription.planId);
  if (!plan || plan.merchantId !== merchantId) return null;
  return { subscription, plan };
}

function serializePlan(plan: Plan) {
  return {
    id: plan.id,
    name: plan.name,
    amount: formatAmount(plan.amount),
    asset: plan.amount.asset,
    cycle: plan.cycle,
    trialDays: plan.trialDays,
    active: plan.active,
    created: plan.createdAt.toISOString(),
  };
}

function serializeSubscription(subscription: Subscription, plan: Plan) {
  return {
    id: subscription.id,
    plan: plan.id,
    planName: plan.name,
    asset: plan.amount.asset,
    status: subscription.status,
    payer: subscription.payerAccount,
    payee: subscription.payeeAccount,
    amount: formatAmount(plan.amount),
    started: subscription.startedAt.toISOString(),
    currentPeriodEnd: subscription.currentPeriodEnd.toISOString(),
    nextPeriodEnd: advance(subscription.currentPeriodEnd, plan.cycle).toISOString(),
    canceled: subscription.canceledAt?.toISOString() ?? null,
  };
}

function serializeInvoice(invoice: Invoice) {
  return {
    id: invoice.id,
    subscription: invoice.subscriptionId,
    amount: formatAmount(invoice.amount),
    status: invoice.status,
    periodStart: invoice.periodStart.toISOString(),
    periodEnd: invoice.periodEnd.toISOString(),
    asset: invoice.amount.asset,
    attempts: invoice.attempts,
    created: invoice.createdAt.toISOString(),
    txHash: invoice.txHash ?? null,
    failureReason: invoice.failureReason ?? null,
  };
}
