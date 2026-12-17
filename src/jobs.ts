import net from "node:net";
import type pg from "pg";
import type { Config } from "./config.js";
import { asSystem } from "./db.js";
import { purgeExpiredMail } from "./mailstore.js";
import { cleanupBrevoRegistrations, noteGate, recheckDueDomains, reconcileStalwart, retryAccountDeletions, retryDomainRemovals, retryMailboxCleanup, retryMailboxFreeze } from "./service.js";

function gateUp(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const finish = (up: boolean) => {
      socket.destroy();
      resolve(up);
    };
    socket.setTimeout(1000);
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.once("timeout", () => finish(false));
  });
}

export async function retainData(db: pg.Pool): Promise<void> {
  await purgeExpiredMail(db);
  await db.query("DELETE FROM sessions WHERE expires_at < now()");
  await db.query("DELETE FROM login_limits WHERE window_at < now() - interval '1 hour'");
  await db.query("DELETE FROM stripe_events WHERE processed_at < now() - interval '90 days'");
  await db.query("DELETE FROM stripe_checkout_attempts WHERE expires_at < now() - interval '1 day'");
  await db.query("UPDATE usage_reservations SET state = 'uncertain', updated_at = now() WHERE state = 'held' AND updated_at < now() - interval '1 hour'");
  await db.query("DELETE FROM usage_reservations WHERE state IN ('spent', 'released', 'rejected') AND updated_at < now() - interval '30 days'");
  await db.query(`UPDATE domains SET state = 'removed' WHERE state = 'verifying' AND ownership_verified_at IS NULL
    AND stalwart_id IS NULL AND created_at < now() - interval '7 days'`);
}

export function startMaintenance(db: pg.Pool, config: Config): NodeJS.Timeout {
  let active = false;
  const tick = async () => {
    if (active) return;
    active = true;
    try {
      await asSystem(async () => {
        await noteGate(db, await gateUp(config.gatePort, config.gateHost));
        await retainData(db);
        await retryAccountDeletions(db, config);
        await retryMailboxCleanup(db, config);
        await retryDomainRemovals(db, config);
        await cleanupBrevoRegistrations(db, config);
        await retryMailboxFreeze(db, config);
        await reconcileStalwart(db, config);
      });
    } catch (error) {
      console.error("maintenance failed", error instanceof Error ? error.message : "error");
    } finally {
      active = false;
    }
  };
  void tick();
  return setInterval(() => void tick(), 60_000);
}

export function startDomainVerification(db: pg.Pool, config: Config): NodeJS.Timeout {
  let active = false;
  const tick = async () => {
    if (active) return;
    active = true;
    try {
      await asSystem(() => recheckDueDomains(db, config));
    } catch (error) {
      console.error("domain verification failed", error instanceof Error ? error.message : "error");
    } finally {
      active = false;
    }
  };
  void tick();
  return setInterval(() => void tick(), 5000);
}
