import type pg from "pg";
import {
  EXTERNAL_PER_DAY,
  EXTERNAL_PER_WEEK,
  IDENTICAL_BODY_HOLD,
  INTERNAL_PER_DAY,
  MAX_RECIPIENTS,
} from "./config.js";
import type { Db } from "./db.js";

export class Refusal extends Error {
  constructor(
    message: string,
    readonly refusal: "temporary" | "permanent",
  ) {
    super(message);
  }
}

export type ReserveInput = {
  queueId: string;
  mailboxAddress: string;
  externalRecipients: number;
  bodyHash?: string | null;
  stripeMode?: "test" | "live";
};

export type ReserveResult = {
  ok: true;
  channel: "external" | "internal";
  alreadyReserved: boolean;
  previousState?: "held" | "spent" | "uncertain" | "rejected";
};

type MailboxRow = {
  id: string;
  admin_id: string;
  address: string;
  status: string;
  admin_status: string;
  domain_state: string;
  promo_applied: boolean;
  sub_status: string | null;
  stripe_mode: string | null;
  past_due_since: Date | null;
  trial_ends_at: Date | null;
};

const UTC_DAY = `(date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')`;

async function loadMailbox(db: Db, address: string): Promise<MailboxRow> {
  const found = await db.query<MailboxRow>(
    `SELECT m.id, m.admin_id, m.address, m.status,
            a.status AS admin_status, d.state AS domain_state, m.promo_code_id IS NOT NULL AS promo_applied,
            s.status AS sub_status, s.stripe_mode, s.past_due_since, s.trial_ends_at
     FROM mailboxes m
     JOIN admins a ON a.id = m.admin_id
     JOIN domains d ON d.id = m.domain_id
     LEFT JOIN subscriptions s ON s.admin_id = m.admin_id AND s.stripe_mode = COALESCE(m.stripe_mode, 'test')
     WHERE m.address = $1 AND m.status = 'active'`,
    [address],
  );
  const row = found.rows[0];
  if (!row) throw new Refusal("That mailbox cannot send.", "permanent");
  return row;
}

function assertMaySend(row: MailboxRow, circuitOpen: boolean, stripeMode?: "test" | "live"): void {
  if (row.domain_state !== "verified") throw new Refusal("The domain is not verified.", "permanent");
  if (row.admin_status === "suspended" || row.admin_status === "held" || row.admin_status === "disabled") {
    throw new Refusal("Outbound mail is paused for this account.", "permanent");
  }
  if (!row.promo_applied) {
    if (stripeMode === "live" && row.stripe_mode === "test") throw new Refusal("Sandbox mailboxes can send while sandbox billing is active.", "permanent");
    if (row.sub_status !== "trialing" && row.sub_status !== "active" && row.sub_status !== "past_due") {
      throw new Refusal("This mailbox does not have an active subscription.", "permanent");
    }
    if (row.sub_status === "trialing" && row.trial_ends_at && row.trial_ends_at.getTime() < Date.now()) {
      throw new Refusal("The trial has ended.", "permanent");
    }
    if (row.sub_status === "past_due" && (!row.past_due_since || Date.now() - row.past_due_since.getTime() > 7 * 24 * 60 * 60 * 1000)) {
      throw new Refusal("Outbound mail is paused until the subscription is paid.", "permanent");
    }
  }
  if (circuitOpen) throw new Refusal("Outbound mail is paused for the whole service. It will be tried again.", "temporary");
}

async function countChannel(db: Db, mailboxId: string, queueId: string, channel: "external" | "internal", sinceSql: string): Promise<number> {
  const result = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM usage_reservations
     WHERE mailbox_id = $1 AND channel = $2 AND state IN ('held', 'spent', 'uncertain')
       AND queue_id <> $3 AND created_at >= ${sinceSql}`,
    [mailboxId, channel, queueId],
  );
  return result.rows[0]?.n ?? 0;
}

export async function reserve(db: pg.Pool, input: ReserveInput): Promise<ReserveResult> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const row = await loadMailbox(client, input.mailboxAddress);
    if (input.externalRecipients > 0) await client.query("SELECT pg_advisory_xact_lock(hashtext('mtnmail-external-quota'))");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`quota:${row.id}`]);
    const settings = await client.query<{ circuit_open: boolean; brevo_daily_ceiling: number | null; stripe_mode: "test" | "live" | null }>(
      "SELECT circuit_open, brevo_daily_ceiling, stripe_mode FROM platform_settings WHERE id = 1",
    );
    const existing = await client.query<{ state: "held" | "spent" | "released" | "uncertain" | "rejected"; channel: "external" | "internal"; mailbox_id: string }>(
      "SELECT state, channel, mailbox_id FROM usage_reservations WHERE queue_id = $1",
      [input.queueId],
    );
    if (existing.rows[0] && existing.rows[0].mailbox_id !== row.id) throw new Refusal("That delivery id is unavailable.", "permanent");
    if (existing.rows[0] && existing.rows[0].state !== "released") {
      await client.query("COMMIT");
      return { ok: true, channel: existing.rows[0].channel, alreadyReserved: true, previousState: existing.rows[0].state };
    }
    assertMaySend(row, settings.rows[0]?.circuit_open ?? false, settings.rows[0]?.stripe_mode ?? input.stripeMode);

    const recipients = input.externalRecipients;
    if (!Number.isInteger(recipients) || recipients < 0) throw new Refusal("Recipients must be zero or more.", "permanent");
    if (recipients > MAX_RECIPIENTS) {
      throw new Refusal(`A message can have at most ${MAX_RECIPIENTS} outside recipients.`, "permanent");
    }
    const channel = recipients === 0 ? "internal" : "external";
    if (channel === "external") {
      const today = await countChannel(client, row.id, input.queueId, "external", UTC_DAY);
      const week = await countChannel(client, row.id, input.queueId, "external", "now() - interval '7 days'");
      if (today >= EXTERNAL_PER_DAY || week >= EXTERNAL_PER_WEEK) {
        throw new Refusal("This mailbox has used its send allowance. Try again later.", "temporary");
      }
      if (settings.rows[0]?.brevo_daily_ceiling) {
        const ceiling = Math.floor(settings.rows[0].brevo_daily_ceiling * 0.7);
        const platform = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM usage_reservations
           WHERE channel = 'external' AND state IN ('held', 'spent', 'uncertain') AND queue_id <> $1
             AND created_at >= ${UTC_DAY}`,
          [input.queueId],
        );
        if ((platform.rows[0]?.n ?? 0) >= ceiling) {
          throw new Refusal("The service send allowance is used for today.", "temporary");
        }
      }
    } else {
      const today = await countChannel(client, row.id, input.queueId, "internal", UTC_DAY);
      if (today >= INTERNAL_PER_DAY) throw new Refusal("This mailbox has sent enough internal mail today.", "temporary");
    }

    if (existing.rows[0]?.state === "released") {
      await client.query(
        `UPDATE usage_reservations
         SET state = 'held', channel = $2, external_recipients = $3, body_hash = $4, created_at = now(), updated_at = now()
         WHERE queue_id = $1`,
        [input.queueId, channel, recipients, input.bodyHash ?? null],
      );
    } else {
      await client.query(
        `INSERT INTO usage_reservations
           (queue_id, mailbox_id, admin_id, channel, external_recipients, body_hash, state)
         VALUES ($1, $2, $3, $4, $5, $6, 'held')`,
        [input.queueId, row.id, row.admin_id, channel, recipients, input.bodyHash ?? null],
      );
    }

    if (channel === "external" && input.bodyHash) {
      const same = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM usage_reservations
         WHERE admin_id = $1 AND channel = 'external' AND state IN ('held', 'spent', 'uncertain')
           AND body_hash = $2 AND created_at >= ${UTC_DAY}`,
        [row.admin_id, input.bodyHash],
      );
      if ((same.rows[0]?.n ?? 0) >= IDENTICAL_BODY_HOLD) {
        await client.query("UPDATE admins SET status = 'held' WHERE id = $1 AND status = 'active'", [row.admin_id]);
        await client.query(
          `INSERT INTO abuse_events (admin_id, event_type, detail) VALUES ($1, 'identical_body', $2)`,
          [row.admin_id, "Five identical external messages in one day."],
        );
      }
    }

    await client.query("COMMIT");
    return { ok: true, channel, alreadyReserved: false };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function commitReservation(db: Db, queueId: string, result: "spent" | "released" | "uncertain" | "rejected"): Promise<void> {
  const updated = await db.query(
    `UPDATE usage_reservations SET state = $2, updated_at = now()
     WHERE queue_id = $1 AND state = 'held'`,
    [queueId, result],
  );
  if (updated.rowCount !== 1) throw new Refusal("That reservation is not waiting.", "permanent");
}

export async function usageForMailbox(db: Db, mailboxId: string): Promise<{ today: number; week: number }> {
  const result = await db.query<{ today: number; week: number }>(
    `SELECT
       count(*) FILTER (WHERE created_at >= ${UTC_DAY})::int AS today,
       count(*)::int AS week
     FROM usage_reservations
     WHERE mailbox_id = $1 AND channel = 'external' AND state IN ('held', 'spent', 'uncertain')
       AND created_at >= now() - interval '7 days'`,
    [mailboxId],
  );
  return { today: result.rows[0]?.today ?? 0, week: result.rows[0]?.week ?? 0 };
}

export async function dryRun(db: pg.Pool, input: ReserveInput): Promise<ReserveResult> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const queueId = `dry-${input.queueId}`;
    const row = await loadMailbox(client, input.mailboxAddress);
    const settings = await client.query<{ circuit_open: boolean }>(
      "SELECT circuit_open FROM platform_settings WHERE id = 1",
    );
    assertMaySend(row, settings.rows[0]?.circuit_open ?? false, input.stripeMode);
    const recipients = input.externalRecipients;
    if (recipients > MAX_RECIPIENTS) {
      throw new Refusal(`A message can have at most ${MAX_RECIPIENTS} outside recipients.`, "permanent");
    }
    const channel = recipients === 0 ? "internal" : "external";
    if (channel === "external") {
      const today = await countChannel(client, row.id, queueId, "external", UTC_DAY);
      const week = await countChannel(client, row.id, queueId, "external", "now() - interval '7 days'");
      if (today >= EXTERNAL_PER_DAY || week >= EXTERNAL_PER_WEEK) {
        throw new Refusal("This mailbox has used its send allowance. Try again later.", "temporary");
      }
    }
    await client.query("ROLLBACK");
    return { ok: true, channel, alreadyReserved: false };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
