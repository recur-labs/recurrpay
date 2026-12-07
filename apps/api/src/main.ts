import { createMemoryStores, systemClock, type Stores } from "@recur/core";
import { createPostgresStores, migrate } from "@recur/postgres";
import pg from "pg";
import { Ledger } from "@recur/ledger";
import {
  MockExecutor,
  SorobanAllowanceExecutor,
  type PaymentExecutor,
} from "@recur/stellar";
import { runBillingCycle, deliver, subscribers } from "@recur/scheduler";
import { buildServer } from "./server.js";
import { seedDemo } from "./demo.js";
import { loadConfig, usesLiveNetwork } from "./config.js";

/**
 * Development entrypoint: API plus, optionally, the billing loop in the same
 * process against in-memory stores. A deployment runs the two apps separately
 * against Postgres (see docs/adr/0002-storage.md).
 */
async function main(): Promise<void> {
  const config = loadConfig();
  let stores: Stores;
  if (config.DATABASE_URL) {
    const pool = new pg.Pool({ connectionString: config.DATABASE_URL });
    await migrate(pool);
    stores = createPostgresStores(pool);
    console.log("[recur] storage: postgres");
  } else {
    stores = createMemoryStores();
    console.warn("[recur] storage: in-memory (set DATABASE_URL for Postgres)");
  }
  const ledger = new Ledger();

  let executor: PaymentExecutor;
  if (usesLiveNetwork(config)) {
    executor = new SorobanAllowanceExecutor({
      rpcUrl: config.STELLAR_RPC_URL!,
      networkPassphrase: config.STELLAR_NETWORK_PASSPHRASE,
      spenderSecret: config.STELLAR_SPENDER_SECRET!,
    });
  } else {
    executor = new MockExecutor();
    console.warn(
      "[recur] no Stellar credentials configured - charging against the mock executor",
    );
  }

  const live = usesLiveNetwork(config);
  const network = !live
    ? "mock"
    : config.STELLAR_NETWORK_PASSPHRASE.startsWith("Public Global")
      ? "mainnet"
      : "testnet";
  const app = buildServer({ stores, clock: systemClock, apiKeys: config.apiKeys, network });

  if (config.RECUR_DEMO && executor instanceof MockExecutor) {
    const merchantId = [...config.apiKeys.values()][0]!;
    await seedDemo({ stores, ledger, executor, merchantId });
    console.log("[recur] seeded demo data for", merchantId);
  }

  if (config.RECUR_EMBEDDED_SCHEDULER) {
    const timer = setInterval(() => {
      void runBillingCycle({
        stores,
        executor,
        ledger,
        clock: systemClock,
        tokenContractFor: () => config.RECUR_TOKEN_CONTRACT_ID ?? "mock-token",
        onEvent: async (event) => {
          const endpoints = subscribers(await stores.webhooks.active(), event);
          await Promise.all(endpoints.map((endpoint) => deliver(endpoint, event)));
        },
      }).catch((error: unknown) => {
        console.error("[recur] billing cycle failed", error);
      });
    }, config.RECUR_TICK_INTERVAL_MS);
    timer.unref();
  }

  await app.listen({ port: config.PORT, host: config.HOST });
  console.log(`[recur] api listening on ${config.HOST}:${config.PORT}`);
  console.log(`[recur] dashboard: http://localhost:${config.PORT}/dashboard`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
