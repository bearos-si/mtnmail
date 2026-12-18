import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { loadConfig } from "./config.js";
import { randomToken } from "./crypto.js";
import { asSystem, createPool, migrate } from "./db.js";
import { buildApp, buildSuperadmin } from "./app.js";
import { startGate } from "./gate.js";
import { launchProviders } from "./launch.js";
import { purgeExpiredMail } from "./mailstore.js";
import { startDomainVerification, startMaintenance } from "./jobs.js";
import { activeStripe, syncStalwartDomains } from "./service.js";
import { readMailboxPasswordPolicy } from "./stalwart.js";

function agentToken(): string {
  const path = "var/superadmin.token";
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    mkdirSync("var", { recursive: true });
    const token = randomToken(32);
    writeFileSync(path, `${token}\n`, { mode: 0o600 });
    console.log("Superadmin agent token written to var/superadmin.token");
    return token;
  }
}

const config = loadConfig();
const pool = createPool(config.databaseUrl);
await migrate(pool, config);
if (config.publicSignup && config.brevoMode === "live") {
  const stripe = await activeStripe(pool, config).catch(() => null);
  const checks = await launchProviders(config, stripe);
  if (Object.values(checks).some((result) => !result)) {
    config.publicSignup = false;
    console.error("Public signup paused because a provider check failed", checks);
  }
}
const purged = await asSystem(() => purgeExpiredMail(pool));
if (purged > 0) console.log(`Purged ${purged} messages from mailboxes past their 14-day deletion window`);
if (config.stalwart) {
  try {
    config.stalwart.passwordPolicy = await readMailboxPasswordPolicy(config.stalwart);
  } catch {
    console.error("Could not load the Stalwart mailbox password policy");
  }
  try {
    const synced = await asSystem(() => syncStalwartDomains(pool, config));
    console.log(`Stalwart http://127.0.0.1:8080 domains synced ${synced}`);
  } catch (error) {
    console.error("Stalwart domain sync failed", error);
  }
}

const app = await buildApp(pool, config);
const superadmin = await buildSuperadmin(pool, agentToken(), config);
const gate = await startGate(pool, config, config.gatePort);
const maintenance = startMaintenance(pool, config);
maintenance.unref();
startDomainVerification(pool, config).unref();
await app.listen({ host: config.host, port: config.port });
await superadmin.listen({ host: "127.0.0.1", port: config.superadminPort });
console.log(`Mtnmail app http://${config.host}:${config.port}`);
console.log(`Superadmin http://127.0.0.1:${config.superadminPort}`);
console.log(`Gate smtp://${config.gateHost}:${config.gatePort}`);
gate.unref?.();
