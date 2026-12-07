import {
  firstPeriod,
  newId,
  parseAmount,
  type Clock,
  type Plan,
  type Stores,
} from "@recur/core";
import type { Ledger } from "@recur/ledger";
import type { MockExecutor } from "@recur/stellar";
import { runBillingCycle } from "@recur/scheduler";

/**
 * Seeds a realistic merchant for local demos: three plans, a dozen subscribers
 * started over the past months, and the billing history the engine produces
 * when replayed day by day against the mock executor. Nothing here is faked
 * after the fact; every invoice comes from the real billing cycle.
 */
export async function seedDemo(deps: {
  stores: Stores;
  ledger: Ledger;
  executor: MockExecutor;
  merchantId: string;
  now?: Date;
}): Promise<void> {
  const now = deps.now ?? new Date();
  const usdc = { code: "USDC", issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5" };
  const day = 86_400_000;
  const start = new Date(now.getTime() - 120 * day);

  const plans: Plan[] = [
    { name: "Starter", amount: "4.99", interval: "month" as const, trialDays: 0 },
    { name: "Pro", amount: "19", interval: "month" as const, trialDays: 14 },
    { name: "Data feed (weekly)", amount: "0.5", interval: "week" as const, trialDays: 0 },
  ].map((p) => ({
    id: newId("plan"),
    merchantId: deps.merchantId,
    name: p.name,
    amount: parseAmount(usdc, p.amount),
    cycle: { interval: p.interval, intervalCount: 1 },
    trialDays: p.trialDays,
    active: true,
    createdAt: start,
  }));
  for (const plan of plans) await deps.stores.plans.create(plan);

  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const account = (seed: number) => {
    let s = "G";
    let x = Math.imul(seed, 2654435761) >>> 0;
    for (let i = 0; i < 55; i++) {
      x = (Math.imul(x, 1103515245) + 12345) >>> 0;
      s += alphabet[(x >>> 16) % 32];
    }
    return s;
  };
  const payee = account(999);

  for (let i = 0; i < 12; i++) {
    const plan = plans[i % plans.length]!;
    const startedAt = new Date(start.getTime() + i * 9 * day);
    const period = firstPeriod(startedAt, plan.cycle, plan.trialDays);
    // Two subscribers approve too small an allowance, so the demo shows the
    // retry and dunning path as well as the happy one.
    const allowance = i === 4 || i === 10 ? parseAmount(usdc, "5") : parseAmount(usdc, "1000");
    deps.executor.approve(account(i + 1), "mock-token", allowance.stroops);
    await deps.stores.subscriptions.create({
      id: newId("sub"),
      planId: plan.id,
      payerAccount: account(i + 1),
      payeeAccount: payee,
      status: plan.trialDays > 0 ? "trialing" : "active",
      startedAt,
      currentPeriodEnd: period.start,
      failureCount: 0,
    });
  }

  // Replay the billing loop one simulated (half) day at a time so retries,
  // which back off in hours, are exercised too.
  for (let t = start.getTime(); t <= now.getTime(); t += day / 2) {
    const clock: Clock = { now: () => new Date(t) };
    await runBillingCycle({
      stores: deps.stores,
      executor: deps.executor,
      ledger: deps.ledger,
      clock,
      tokenContractFor: () => "mock-token",
    });
  }
}
