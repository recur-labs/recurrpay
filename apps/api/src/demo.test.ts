import { describe, expect, it } from "vitest";
import { createMemoryStores } from "@recur/core";
import { Ledger } from "@recur/ledger";
import { MockExecutor } from "@recur/stellar";
import { seedDemo } from "./demo.js";
import { buildServer } from "./server.js";

describe("demo seed", () => {
  it("produces billing history through the real engine, including dunning", async () => {
    const stores = createMemoryStores();
    const now = new Date("2026-06-01T00:00:00.000Z");
    await seedDemo({ stores, ledger: new Ledger(), executor: new MockExecutor(), merchantId: "mrc_demo", now });
    const app = buildServer({ stores, clock: { now: () => now }, apiKeys: new Map([["k", "mrc_demo"]]) });
    const stats = (await app.inject({ method: "GET", url: "/v1/stats", headers: { "x-api-key": "k" } })).json();
    expect(stats.subscriptions.total).toBe(12);
    expect(stats.invoices.paid).toBeGreaterThan(20);
    expect(stats.invoices.failed).toBeGreaterThan(0);
    const subs = (await app.inject({ method: "GET", url: "/v1/subscriptions", headers: { "x-api-key": "k" } })).json();
    const payers = new Set(subs.data.map((s: { payer: string }) => s.payer));
    expect(payers.size).toBe(12);
    for (const p of payers) expect(p).toMatch(/^G[A-Z2-7]{55}$/);
  });
});
