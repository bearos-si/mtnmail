import { statfs } from "node:fs/promises";
import type pg from "pg";
import {
  MAILBOX_QUOTA_BYTES,
  MAX_DOMAINS,
  MAX_MAILBOXES_PER_DOMAIN,
  TRIAL_DAYS,
  type Config,
} from "./config.js";
import { BillingError, changeSeatQuantity, deleteStripeAccount } from "./billing.js";
import { createIdentityClient, IdentityError } from "./identity.js";
import { dkimKeypair, hashPassword, openSecret, randomToken, sealSecret, sha256, verifyPassword } from "./crypto.js";
import { scoped, type Db } from "./db.js";
import { detectDnsProvider, lookupNameservers, providerLabel, publicResolver, publishDnsRecords, type DnsCredential } from "./dns-provider.js";
import { dnsPlan, fakeBrevoRecords, mergeSpf, normalizeDomain, normalizeEmail, normalizeLocalPart, type DnsRecord } from "./records.js";
import { authenticateSenderDomain, BrevoFailure, deleteSenderDomain, registerSenderDomain } from "./brevo.js";
import { destroyDomain, destroyMailbox, disableStalwartMailbox, ensureDomain, ensureMailbox, listDomainNames, setMailboxSecret, StalwartFailure, verifyMailboxPassword } from "./stalwart.js";

function mailError(error: unknown): never {
  if (error instanceof StalwartFailure) throw new AppError(error.status, error.message);
  if (error instanceof BrevoFailure) throw new AppError(502, error.message);
  if (error instanceof BillingError) throw new AppError(error.status, error.message);
  throw error;
}

export class AppError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export type DomainRow = {
  id: string;
  admin_id: string;
  name: string;
  state: string;
  brevo_authenticated: boolean;
  brevo_verified: boolean;
  dev_dns_ok: boolean;
  ownership_token: string | null;
  ownership_verified_at: Date | null;
  dkim_public: string;
  brevo_records: DnsRecord[];
  dns_observed: string;
};

type Settings = {
  platform_domain: string;
  disk_bytes: string;
  circuit_open: boolean;
  brevo_daily_ceiling: number | null;
  webhook_secret: string;
};

async function settings(db: Db): Promise<Settings> {
  const result = await db.query<Settings>("SELECT platform_domain, disk_bytes, circuit_open, brevo_daily_ceiling, webhook_secret FROM platform_settings WHERE id = 1");
  const row = result.rows[0];
  if (!row) throw new AppError(500, "Platform settings are missing.");
  return row;
}

export async function platform(db: Db): Promise<Settings> {
  return settings(db);
}

export async function signupIsOpen(db: Db, config: Config): Promise<boolean> {
  if (config.publicSignup === false) return false;
  if (config.brevoMode === "fake" && !config.devTools) return false;
  if (config.brevoMode === "live" && (
    !config.publicSignup || config.devTools || config.stripe?.mode !== "live" ||
    !config.stalwart || !config.gateSecret || !config.identity?.serviceAccount || !config.publicOrigin.startsWith("https:")
  )) return false;
  const { rows } = await db.query<{ brevo_daily_ceiling: number | null }>(
    "SELECT brevo_daily_ceiling FROM platform_settings WHERE id = 1",
  );
  return (rows[0]?.brevo_daily_ceiling ?? 0) > 0;
}

export async function requireOpenSignup(db: Db, config: Config): Promise<void> {
  if (!(await signupIsOpen(db, config))) {
    throw new AppError(403, "New account sign-ups are paused.");
  }
}

export type DiskUsage = { total: bigint; used: bigint };

async function readDisk(): Promise<DiskUsage> {
  const stats = await statfs("/");
  const block = BigInt(stats.bsize);
  const blocks = BigInt(stats.blocks);
  const free = BigInt(stats.bfree);
  const available = BigInt(stats.bavail);
  const usedBlocks = blocks > free ? blocks - free : 0n;
  const totalBlocks = usedBlocks + available;
  return { total: totalBlocks * block, used: usedBlocks * block };
}

let measureDisk: () => Promise<DiskUsage> = readDisk;

export function setDiskReader(reader: (() => Promise<DiskUsage>) | null): void {
  measureDisk = reader ?? readDisk;
}

export async function capacity(_db: Db): Promise<{ used: bigint; total: bigint; tight: boolean; full: boolean }> {
  let disk: DiskUsage;
  try {
    disk = await measureDisk();
  } catch (error) {
    const message = error instanceof Error ? error.message : "statfs failed";
    throw new AppError(503, `Disk usage could not be read (${message}).`);
  }
  if (disk.total <= 0n) return { used: 0n, total: 0n, tight: false, full: true };
  const usedPercent = disk.used * 100n >= disk.total * 70n;
  const tight = disk.used * 100n >= disk.total * 50n && !usedPercent;
  return { used: disk.used, total: disk.total, tight, full: usedPercent };
}

async function audit(db: Db, actor: string, action: string, objectId: string, detail = ""): Promise<void> {
  await db.query("INSERT INTO audit_log (actor, action, object_id, detail) VALUES ($1, $2, $3, $4)", [
    actor,
    action,
    objectId,
    detail,
  ]);
}

export async function registerAdmin(db: Db, emailRaw: string, password: string, config: Config): Promise<{ id: string; email: string }> {
  const email = normalizeEmail(emailRaw);
  if (!email) throw new AppError(400, "Enter a valid email address.");
  if (password.length < 8) throw new AppError(400, "Use a password of at least 8 characters.");
  await requireOpenSignup(db, config);
  try {
    const inserted = await db.query<{ id: string }>(
      "INSERT INTO admins (email, password_hash) VALUES ($1, $2) RETURNING id",
      [email, await hashPassword(password)],
    );
    const id = inserted.rows[0]!.id;
    await audit(db, email, "register", id);
    return { id, email };
  } catch (error) {
    if (typeof error === "object" && error && "code" in error && error.code === "23505") {
      throw new AppError(400, "An account already uses this email address. Sign in to continue.");
    }
    throw error;
  }
}

export async function authenticateAdmin(db: Db, emailRaw: string, password: string): Promise<{ id: string; email: string }> {
  const email = normalizeEmail(emailRaw);
  if (!email) throw new AppError(400, "Enter a valid email address.");
  const found = await db.query<{ id: string; email: string; password_hash: string; status: string }>(
    "SELECT id, email, password_hash, status FROM admins WHERE email = $1",
    [email],
  );
  const row = found.rows[0];
  const { verifyPassword } = await import("./crypto.js");
  if (!row || row.status === "disabled" || !(await verifyPassword(password, row.password_hash))) {
    throw new AppError(401, "The email or password is wrong.");
  }
  return { id: row.id, email: row.email };
}

export async function linkIdentityAdmin(
  db: Db,
  claim: { sub: string; email: string; emailVerified: boolean },
  config: Config,
): Promise<{ id: string; email: string }> {
  const email = normalizeEmail(claim.email);
  if (!email) throw new AppError(400, "Enter a valid email address.");
  const linked = await db.query<{ id: string; email: string }>(
    "UPDATE admins SET email_verified = $2 WHERE identity_subject = $1 AND status <> 'disabled' RETURNING id, email",
    [claim.sub, claim.emailVerified],
  );
  if (linked.rows[0]) return linked.rows[0];

  await requireOpenSignup(db, config);
  const existing = await db.query<{ id: string }>("SELECT id FROM admins WHERE email = $1", [email]);
  if (!existing.rows[0]) {
    const inserted = await db.query<{ id: string }>(
      "INSERT INTO admins (email, password_hash, identity_subject, email_verified) VALUES ($1, 'identity', $2, $3) RETURNING id",
      [email, claim.sub, claim.emailVerified],
    );
    await audit(db, email, "register", inserted.rows[0]!.id);
    return { id: inserted.rows[0]!.id, email };
  }
  if (!claim.emailVerified) throw new AppError(403, "Verify your email or sign in with your original account method.");
  const migrated = await db.query<{ id: string; email: string }>(
    `UPDATE admins SET identity_subject = $2, email_verified = true, password_hash = 'identity'
     WHERE id = $1 AND identity_subject IS NULL AND status <> 'disabled' RETURNING id, email`,
    [existing.rows[0].id, claim.sub],
  );
  if (!migrated.rows[0]) throw new AppError(403, "Sign in with the method you originally used for this account.");
  return migrated.rows[0];
}

export async function createDomain(db: pg.Pool, adminId: string, rawName: string, config: Config): Promise<DomainRow> {
  const name = normalizeDomain(rawName);
  if (!name) throw new AppError(400, "Enter a domain name such as example.com.");
  if (config.identity) {
    const admin = await db.query<{ identity_subject: string | null; email_verified: boolean }>(
      "SELECT identity_subject, email_verified FROM admins WHERE id = $1",
      [adminId],
    );
    if (admin.rows[0]?.identity_subject && !admin.rows[0].email_verified) {
      throw new AppError(403, "Verify your email before adding a domain.");
    }
  }
  const keys = await dkimKeypair();
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`domains:${adminId}`]);
    const eligible = await client.query("SELECT 1 FROM admins WHERE id = $1 AND status <> 'disabled'", [adminId]);
    if (!eligible.rowCount) throw new AppError(403, "This account cannot add a domain.");
    const owned = await client.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM domains WHERE admin_id = $1 AND state <> 'removed'",
      [adminId],
    );
    if ((owned.rows[0]?.n ?? 0) >= MAX_DOMAINS) throw new AppError(400, "This account already has 5 domains.");
    const taken = await client.query(
      "SELECT 1 FROM domains WHERE name = $1 AND state <> 'removed' AND (admin_id = $2 OR ownership_verified_at IS NOT NULL)",
      [name, adminId],
    );
    if (taken.rowCount) throw new AppError(400, "This domain is already registered.");
    const inserted = await client.query<DomainRow>(
      `INSERT INTO domains (admin_id, name, state, dkim_public, dkim_private_pem, ownership_token)
       VALUES ($1, $2, 'verifying', $3, $4, $5)
       RETURNING id, admin_id, name, state, brevo_authenticated, brevo_verified, dev_dns_ok, dkim_public, brevo_records, dns_observed, ownership_token, ownership_verified_at`,
      [adminId, name, keys.publicB64, sealSecret(config.dataKey, keys.privatePem), randomToken(24)],
    );
    await audit(client, adminId, "domain.create", inserted.rows[0]!.id, name);
    await client.query("COMMIT");
    return inserted.rows[0]!;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function listDomains(db: Db, adminId: string): Promise<DomainRow[]> {
  const result = await db.query<DomainRow>(
    `SELECT id, admin_id, name, state, brevo_authenticated, brevo_verified, dev_dns_ok, dkim_public, brevo_records, dns_observed, ownership_token, ownership_verified_at
     FROM domains WHERE admin_id = $1 AND state <> 'removed' ORDER BY created_at`,
    [adminId],
  );
  return result.rows;
}

export async function getDomain(db: Db, adminId: string, domainId: string): Promise<DomainRow> {
  const result = await db.query<DomainRow>(
    `SELECT id, admin_id, name, state, brevo_authenticated, brevo_verified, dev_dns_ok, dkim_public, brevo_records, dns_observed, ownership_token, ownership_verified_at
     FROM domains WHERE id = $1 AND admin_id = $2 AND state <> 'removed'`,
    [domainId, adminId],
  );
  const row = result.rows[0];
  if (!row) throw new AppError(404, "That domain is not on this account.");
  return row;
}

export async function recordsFor(db: Db, domain: DomainRow): Promise<DnsRecord[]> {
  if (!domain.ownership_verified_at && domain.state !== "verified") {
    return [ownershipRecord(domain)];
  }
  const current = await settings(db);
  const plan = dnsPlan({
    domain: domain.name,
    platformDomain: current.platform_domain,
    dkimPublic: domain.dkim_public,
    brevoRecords: domain.brevo_records ?? [],
  });
  try {
    const dns = publicResolver();
    const txt = (await dns.resolveTxt(domain.name)).map((parts) => parts.join(""));
    const spf = txt.filter((row) => row.toLowerCase().startsWith("v=spf1"));
    if (spf.length === 1 && !spf[0]!.includes("include:spf.brevo.com")) {
      const row = plan.find((record) => record.type === "TXT" && record.host === domain.name && record.value.startsWith("v=spf1"));
      if (row) row.value = mergeSpf(spf[0]!);
    }
  } catch {
    // The checklist still shows the records to publish when DNS cannot be read.
  }
  return plan;
}

export async function connectDomainDns(db: pg.Pool, adminId: string, domainId: string, config: Config, credential: DnsCredential): Promise<DomainRow> {
  const domain = await getDomain(db, adminId, domainId);
  const nameservers = await lookupNameservers(domain.name);
  const detected = detectDnsProvider(nameservers);
  if (!detected) {
    throw new AppError(400, "Automatic DNS is available for Name.com, Hostinger, and GoDaddy. Add the records yourself for this host.");
  }
  if (credential.provider !== detected) {
    throw new AppError(400, `These nameservers belong to ${providerLabel(detected)}.`);
  }
  const records = await recordsFor(db, domain);
  const hasMailbox = domain.ownership_verified_at && (await listMailboxes(db, adminId, domainId)).length > 0;
  const publish = hasMailbox ? records : records.filter((record) => record.type !== "MX");
  try {
    await publishDnsRecords({ zone: domain.name, credential, records: publish });
  } catch (error) {
    const message = error instanceof Error ? error.message : "The DNS provider rejected the record update.";
    throw new AppError(502, message);
  }
  return recheckDomain(db, adminId, domainId, config);
}

export function canSimulateDns(config: Pick<Config, "devTools" | "brevoMode">): boolean {
  return config.devTools && config.brevoMode === "fake";
}

export async function markDevDns(db: Db, adminId: string, domainId: string, enabled: boolean): Promise<void> {
  if (!enabled) throw new AppError(404, "Not found.");
  const updated = await db.query("UPDATE domains SET dev_dns_ok = true WHERE id = $1 AND admin_id = $2", [domainId, adminId]);
  if (updated.rowCount !== 1) throw new AppError(404, "That domain is not on this account.");
}

function ownershipRecord(domain: DomainRow): DnsRecord {
  return { type: "TXT", host: `_mtnmail-verification.${domain.name}`, value: `mtnmail=${domain.ownership_token ?? ""}`, source: "mtnmail" };
}

export async function recheckDomain(db: pg.Pool, adminId: string, domainId: string, config: Config): Promise<DomainRow> {
  let domain = await getDomain(db, adminId, domainId);
  if (domain.state === "removing") throw new AppError(409, "This domain is being removed.");
  const simulated = canSimulateDns(config) && domain.dev_dns_ok;
  if (!domain.ownership_verified_at) {
    if (!domain.ownership_token) {
      await db.query("UPDATE domains SET ownership_token = $2 WHERE id = $1 AND ownership_token IS NULL", [domain.id, randomToken(24)]);
      domain = await getDomain(db, adminId, domainId);
    }
    const proof = ownershipRecord(domain);
    const published = simulated || await publicResolver().resolveTxt(proof.host)
      .then((rows) => rows.some((row) => row.join("") === proof.value))
      .catch(() => false);
    if (!published) {
      await db.query("UPDATE domains SET checked_at = now(), dns_observed = $2 WHERE id = $1", [domain.id, "Waiting for your ownership TXT record."]);
      return getDomain(db, adminId, domainId);
    }
    try {
      await db.query("UPDATE domains SET ownership_verified_at = now() WHERE id = $1 AND state = 'verifying' AND ownership_verified_at IS NULL", [domain.id]);
    } catch (error) {
      if (typeof error === "object" && error && "code" in error && error.code === "23505") {
        throw new AppError(409, "Another account has already verified this domain.");
      }
      throw error;
    }
    domain = await getDomain(db, adminId, domainId);
  }

  if (!domain.brevo_records.length) {
    if (config.brevoMode === "fake") {
      await db.query("UPDATE domains SET brevo_records = $2 WHERE id = $1", [domain.id, JSON.stringify(fakeBrevoRecords(domain.name))]);
    } else if (config.brevo) {
      try {
        const registered = await registerSenderDomain(config.brevo.apiKey, domain.name);
        await db.query("UPDATE domains SET brevo_records = $2 WHERE id = $1", [domain.id, JSON.stringify(registered.records)]);
      } catch (error) {
        mailError(error);
      }
    }
    domain = await getDomain(db, adminId, domainId);
  }

  if (!simulated && domain.state !== "verified" && !(await listMailboxes(db, adminId, domainId)).length) {
    await db.query("UPDATE domains SET checked_at = now(), dns_observed = $2 WHERE id = $1", [domain.id, "Ownership verified. Create a mailbox before switching mail delivery."]);
    return getDomain(db, adminId, domainId);
  }
  const looked = await lookupPublished(domain, await recordsFor(db, domain));
  const dnsOk = looked.ok || simulated;
  const observed = looked.ok
    ? looked.observed
    : simulated
      ? "Development switch: DNS treated as published."
      : looked.observed;
  let authenticated = domain.brevo_authenticated;
  let verified = domain.brevo_verified;
  if (config.brevoMode === "fake") {
    authenticated = dnsOk;
    verified = dnsOk;
  } else if (config.brevo) {
    try {
      const check = await authenticateSenderDomain(config.brevo.apiKey, domain.name);
      authenticated = check.authenticated;
      verified = check.verified;
      if (check.records.length) {
        await db.query("UPDATE domains SET brevo_records = $2::jsonb WHERE id = $1", [domain.id, JSON.stringify(check.records)]);
      }
    } catch (error) {
      mailError(error);
    }
  } else {
    throw new AppError(503, "Brevo is not configured.");
  }
  const state = dnsOk && authenticated && verified ? "verified" : "verifying";
  await db.query(
    `UPDATE domains
     SET dns_observed = $2, brevo_authenticated = $3, brevo_verified = $4, state = $5, checked_at = now()
     WHERE id = $1 AND state <> 'removing' AND state <> 'removed'`,
    [domain.id, observed, authenticated, verified, state],
  );
  await audit(db, adminId, "domain.recheck", domain.id, state);
  return getDomain(db, adminId, domainId);
}

async function lookupPublished(domain: DomainRow, plan: DnsRecord[]): Promise<{ ok: boolean; observed: string }> {
  const dns = publicResolver();
  const mxWanted = plan.find((record) => record.type === "MX");
  try {
    const mx = await dns.resolveMx(domain.name);
    const host = mxWanted?.value.split(" ").at(-1) ?? "";
    const match = mx.some((row) => row.exchange.replace(/\.$/, "") === host && row.priority === 10);
    if (!match) return { ok: false, observed: `MX is ${mx.map((row) => `${row.priority} ${row.exchange}`).join(", ") || "missing"}.` };
    const txt = (await dns.resolveTxt(domain.name)).map((parts) => parts.join(""));
    const spf = txt.filter((row) => row.toLowerCase().startsWith("v=spf1"));
    if (spf.length > 1) return { ok: false, observed: "Two SPF records are published. Keep one." };
    if (!spf.some((row) => row.includes("include:spf.brevo.com"))) {
      return { ok: false, observed: "SPF does not include Brevo." };
    }
    return { ok: true, observed: "MX and SPF match." };
  } catch (error) {
    const message = error instanceof Error ? error.message : "lookup failed";
    return { ok: false, observed: message };
  }
}

export type MailboxView = {
  id: string;
  address: string;
  status: string;
  api_access: string;
  disk_quota_bytes: string;
};

export async function listMailboxes(db: Db, adminId: string, domainId: string): Promise<MailboxView[]> {
  const result = await db.query<MailboxView>(
    `SELECT id, address, status, api_access, disk_quota_bytes::text
     FROM mailboxes WHERE admin_id = $1 AND domain_id = $2 AND status <> 'deleted' ORDER BY address`,
    [adminId, domainId],
  );
  return result.rows;
}

export async function createMailbox(db: pg.Pool, adminId: string, domainId: string, localRaw: string, password: string, config: Config): Promise<MailboxView> {
  const local = normalizeLocalPart(localRaw);
  if (!local) throw new AppError(400, "Use a mailbox name of letters and numbers. postmaster, abuse, dmarc, and noreply are reserved.");
  if (password.length < 8) throw new AppError(400, "Use a mailbox password of at least 8 characters.");
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('mtnmail-capacity'))");
    const domain = await getDomain(client, adminId, domainId);
    if (domain.state === "removing") throw new AppError(409, "This domain is being removed.");
    if (!domain.ownership_verified_at && domain.state !== "verified") throw new AppError(400, "Verify domain ownership before creating a mailbox.");
    const room = await capacity(client);
    if (room.full) throw new AppError(409, "New addresses are paused because the server is full.");
    const count = await client.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM mailboxes WHERE domain_id = $1 AND status = 'active'",
      [domainId],
    );
    if ((count.rows[0]?.n ?? 0) >= MAX_MAILBOXES_PER_DOMAIN) {
      throw new AppError(400, "This domain already has 20 addresses.");
    }
    const sub = await client.query<{ quantity: number; status: string; stripe_subscription_id: string | null; stripe_mode: string }>(
      "SELECT quantity, status, stripe_subscription_id, stripe_mode FROM subscriptions WHERE admin_id = $1 FOR UPDATE",
      [adminId],
    );
    const seat = sub.rows[0];
    if (config.stripe && (!seat?.stripe_subscription_id || seat.stripe_mode !== (config.stripe.mode ?? "test") || (seat.status !== "trialing" && seat.status !== "active"))) {
      throw new AppError(402, "Start your trial in Checkout before creating a mailbox.");
    }
    const address = `${local}@${domain.name}`;
    if ((await client.query("SELECT 1 FROM mailbox_cleanup WHERE address = $1", [address])).rowCount) {
      throw new AppError(409, "This mailbox is still being removed. Try again shortly.");
    }
    let stalwartId: string | null = null;
    if (config.stalwart) {
      const stored = await client.query<{ stalwart_id: string | null; dkim_private_pem: string }>(
        "SELECT stalwart_id, dkim_private_pem FROM domains WHERE id = $1",
        [domainId],
      );
      const domainStore = stored.rows[0];
      try {
        if (domainStore && !domainStore.stalwart_id) {
          const published = await ensureDomain(config.stalwart, domain.name, openSecret(config.dataKey, domainStore.dkim_private_pem));
          await client.query("UPDATE domains SET stalwart_id = $2 WHERE id = $1", [domainId, published]);
        }
        stalwartId = await ensureMailbox(config.stalwart, address, password, MAILBOX_QUOTA_BYTES);
      } catch (error) {
        mailError(error);
      }
    }
    const inserted = await client.query<MailboxView>(
      `INSERT INTO mailboxes (admin_id, domain_id, address, local_part, disk_quota_bytes, status, stalwart_id)
       VALUES ($1, $2, $3, $4, $5, 'active', $6)
       RETURNING id, address, status, api_access, disk_quota_bytes::text`,
      [adminId, domainId, address, local, MAILBOX_QUOTA_BYTES, stalwartId],
    );
    if (!config.stalwart) {
      await client.query(
        `INSERT INTO directory_accounts (address, password_hash, quota_bytes) VALUES ($1, $2, $3)`,
        [address, await hashPassword(password), MAILBOX_QUOTA_BYTES],
      );
    }
    if (config.stripe && seat?.stripe_subscription_id) {
      const live = await client.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM mailboxes WHERE admin_id = $1 AND status = 'active'",
        [adminId],
      );
      const next = live.rows[0]?.n ?? 1;
      if (next > seat.quantity) {
        await changeSeatQuantity(config.stripe, seat.stripe_subscription_id, next);
        await client.query("UPDATE subscriptions SET quantity = $2, updated_at = now() WHERE admin_id = $1", [adminId, next]);
      }
    } else if (!seat) {
      await client.query(
        `INSERT INTO subscriptions (admin_id, quantity, status, trial_ends_at)
         VALUES ($1, 1, 'trialing', now() + ($2 || ' days')::interval)`,
        [adminId, String(TRIAL_DAYS)],
      );
    } else {
      await client.query("UPDATE subscriptions SET quantity = quantity + 1, updated_at = now() WHERE admin_id = $1", [adminId]);
    }
    await audit(client, adminId, "mailbox.create", inserted.rows[0]!.id, address);
    await client.query("COMMIT");
    return inserted.rows[0]!;
  } catch (error) {
    await client.query("ROLLBACK");
    if (typeof error === "object" && error && "code" in error && error.code === "23505") {
      throw new AppError(400, "That address already exists.");
    }
    if (error instanceof BillingError) throw new AppError(error.status, error.message);
    throw error;
  } finally {
    client.release();
  }
}

export async function createApiKey(db: Db, owner: { adminId?: string; mailboxId?: string }, mailboxId: string): Promise<{ id: string; secret: string; prefix: string }> {
  const mailbox = await db.query<{ id: string; admin_id: string; api_access: string; address: string }>(
    "SELECT id, admin_id, api_access, address FROM mailboxes WHERE id = $1 AND status = 'active'",
    [mailboxId],
  );
  const row = mailbox.rows[0];
  if (!row) throw new AppError(404, "That mailbox does not exist.");
  const creator = owner.adminId ? "admin" : "mailbox";
  if (owner.adminId && row.admin_id !== owner.adminId) throw new AppError(404, "That mailbox does not exist.");
  if (owner.mailboxId && row.id !== owner.mailboxId) throw new AppError(404, "That mailbox does not exist.");
  if (row.api_access === "locked") throw new AppError(403, "API keys are locked for this mailbox.");
  const secret = `mtn_${randomToken(32)}`;
  const prefix = secret.slice(0, 12);
  const inserted = await db.query<{ id: string }>(
    `INSERT INTO api_keys (mailbox_id, creator, secret_hash, prefix, admin_id) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [row.id, creator, sha256(secret), prefix, row.admin_id],
  );
  await audit(db, owner.adminId ?? owner.mailboxId ?? "mailbox", "apikey.create", inserted.rows[0]!.id, row.address);
  return { id: inserted.rows[0]!.id, secret, prefix };
}

export async function revokeApiKey(db: Db, actor: { adminId?: string; mailboxId?: string }, keyId: string): Promise<void> {
  const found = await db.query<{ id: string; mailbox_id: string; admin_id: string; creator: string }>(
    `SELECT k.id, k.mailbox_id, k.creator, m.admin_id
     FROM api_keys k JOIN mailboxes m ON m.id = k.mailbox_id
     WHERE k.id = $1 AND k.revoked_at IS NULL`,
    [keyId],
  );
  const row = found.rows[0];
  if (!row) throw new AppError(404, "That key does not exist.");
  if (actor.adminId && row.admin_id !== actor.adminId) throw new AppError(404, "That key does not exist.");
  if (actor.mailboxId && (row.mailbox_id !== actor.mailboxId || row.creator !== "mailbox")) {
    throw new AppError(403, "You can revoke only a key this mailbox created.");
  }
  await db.query("UPDATE api_keys SET revoked_at = now() WHERE id = $1", [keyId]);
  await audit(db, actor.adminId ?? actor.mailboxId ?? "mailbox", "apikey.revoke", keyId);
}

export async function setApiAccess(db: Db, adminId: string, mailboxId: string, access: "allowed" | "locked"): Promise<void> {
  const updated = await db.query("UPDATE mailboxes SET api_access = $3 WHERE id = $1 AND admin_id = $2 AND status = 'active'", [
    mailboxId,
    adminId,
    access,
  ]);
  if (updated.rowCount !== 1) throw new AppError(404, "That mailbox does not exist.");
  if (access === "locked") {
    await db.query("UPDATE api_keys SET revoked_at = now() WHERE mailbox_id = $1 AND revoked_at IS NULL", [mailboxId]);
  }
  await audit(db, adminId, "mailbox.api_access", mailboxId, access);
}

export async function authenticateMailbox(db: Db, addressRaw: string, password: string, config: Config): Promise<{ id: string; address: string }> {
  const address = addressRaw.trim().toLowerCase();
  const found = await scoped({ login: address }, () => db.query<{ id: string; address: string; stalwart_id: string | null; password_hash: string | null; disabled: boolean | null }>(
    `SELECT m.id, m.address, m.stalwart_id, d.password_hash, d.disabled
     FROM mailboxes m LEFT JOIN directory_accounts d ON d.address = m.address
     WHERE m.address = $1 AND m.status = 'active'`,
    [address],
  ));
  const row = found.rows[0];
  if (!row) throw new AppError(401, "The address or password is wrong.");
  if (row.stalwart_id) {
    if (!config.stalwart) throw new AppError(503, "Mailbox sign-in is temporarily unavailable.");
    let ok = false;
    try {
      ok = await verifyMailboxPassword(config.stalwart, row.address, password);
    } catch (error) {
      mailError(error);
    }
    if (!ok) throw new AppError(401, "The address or password is wrong.");
    return { id: row.id, address: row.address };
  }
  if (!row.password_hash || row.disabled || !(await verifyPassword(password, row.password_hash))) {
    throw new AppError(401, "The address or password is wrong.");
  }
  return { id: row.id, address: row.address };
}

export async function syncStalwartDomains(db: Db, config: Config): Promise<number> {
  if (!config.stalwart) return 0;
  const missing = await db.query<{ id: string; name: string; dkim_private_pem: string }>(
    "SELECT id, name, dkim_private_pem FROM domains WHERE state IN ('verifying', 'verified') AND ownership_verified_at IS NOT NULL AND stalwart_id IS NULL",
  );
  let synced = 0;
  for (const domain of missing.rows) {
    const id = await ensureDomain(config.stalwart, domain.name, openSecret(config.dataKey, domain.dkim_private_pem));
    await db.query("UPDATE domains SET stalwart_id = $2 WHERE id = $1 AND stalwart_id IS NULL", [domain.id, id]);
    synced += 1;
  }
  return synced;
}

export function brevoEventName(event: string): string {
  const names: Record<string, string> = {
    hardBounce: "hard_bounce",
    hard_bounce: "hard_bounce",
    softBounce: "soft_bounce",
    soft_bounce: "soft_bounce",
    invalid: "invalid_email",
    invalid_email: "invalid_email",
    blocked: "blocked",
    spam: "spam",
    deferred: "deferred",
    error: "error",
    delivered: "delivered",
  };
  return names[event] ?? event;
}

export async function acceptBrevoEvent(
  db: pg.Pool,
  secret: string,
  body: { id?: unknown; event?: unknown; sender_email?: unknown; email?: unknown },
): Promise<{ stored: boolean; action: string }> {
  const current = await settings(db);
  if (secret !== current.webhook_secret) throw new AppError(401, "Unauthorized.");
  const event = brevoEventName(typeof body.event === "string" ? body.event : "");
  const eventId = body.id === undefined || body.id === null ? null : String(body.id);
  const sender = typeof body.sender_email === "string" ? body.sender_email.trim().toLowerCase() : "";
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    if (eventId) {
      const dup = await client.query("SELECT 1 FROM abuse_events WHERE brevo_event_id = $1", [eventId]);
      if (dup.rowCount) {
        await client.query("COMMIT");
        return { stored: false, action: "duplicate" };
      }
    }
    const mailbox = sender
      ? await client.query<{ admin_id: string }>("SELECT admin_id FROM mailboxes WHERE address = $1", [sender])
      : { rows: [] as { admin_id: string }[] };
    const adminId = mailbox.rows[0]?.admin_id ?? null;
    let action = "recorded";
    if (event === "spam" && adminId) {
      await client.query("UPDATE admins SET status = 'suspended' WHERE id = $1 AND status = 'active'", [adminId]);
      action = "suspended";
    }
    if ((event === "hard_bounce" || event === "blocked" || event === "invalid_email") && adminId) {
      action = "bounce";
      const sent = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM usage_reservations
         WHERE admin_id = $1 AND channel = 'external' AND state = 'spent' AND created_at >= now() - interval '7 days'`,
        [adminId],
      );
      const prior = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM abuse_events
         WHERE admin_id = $1 AND event_type IN ('hard_bounce', 'blocked', 'invalid_email')
           AND created_at >= now() - interval '7 days'`,
        [adminId],
      );
      const total = sent.rows[0]?.n ?? 0;
      const bounces = (prior.rows[0]?.n ?? 0) + 1;
      if (total >= 50 && bounces >= 5 && bounces / total > 0.05) {
        await client.query("UPDATE admins SET status = 'suspended' WHERE id = $1 AND status = 'active'", [adminId]);
        action = "suspended";
      }
    }
    await client.query(
      `INSERT INTO abuse_events (admin_id, event_type, brevo_event_id, sender, detail) VALUES ($1, $2, $3, $4, $5)`,
      [adminId, event || "unknown", eventId, sender, typeof body.email === "string" ? body.email : ""],
    );
    if (action === "suspended" && adminId) await audit(client, "brevo", "admin.suspend", adminId, event);
    await client.query("COMMIT");
    return { stored: true, action };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function setBrevoCeiling(db: Db, ceiling: number): Promise<void> {
  if (!Number.isInteger(ceiling) || ceiling < 1) throw new AppError(400, "Enter the Brevo account daily ceiling as a positive whole number.");
  await db.query("UPDATE platform_settings SET brevo_daily_ceiling = $1 WHERE id = 1", [ceiling]);
  await audit(db, "superadmin", "brevo.ceiling", "platform", String(ceiling));
}

export async function setCircuit(db: Db, open: boolean): Promise<void> {
  await db.query("UPDATE platform_settings SET circuit_open = $1 WHERE id = 1", [open]);
  await audit(db, "superadmin", open ? "circuit.open" : "circuit.close", "platform");
}

export async function setAdminStatus(db: Db, adminId: string, status: "active" | "suspended", reason = ""): Promise<void> {
  const updated = await db.query(
    "UPDATE admins SET status = $2 WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM account_deletions WHERE admin_id = $1)",
    [adminId, status],
  );
  if (updated.rowCount !== 1) throw new AppError(404, "That account does not exist.");
  await audit(db, "superadmin", status === "active" ? "admin.unsuspend" : "admin.suspend", adminId, reason);
}

export async function revokeAnyApiKey(db: Db, keyId: string, reason: string): Promise<void> {
  const updated = await db.query("UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL", [keyId]);
  if (updated.rowCount !== 1) throw new AppError(404, "That key does not exist.");
  await audit(db, "superadmin", "apikey.revoke", keyId, reason);
}

export async function setMailboxPassword(db: pg.Pool, adminId: string, mailboxId: string, password: string, config: Config): Promise<void> {
  if (password.length < 8) throw new AppError(400, "Use a mailbox password of at least 8 characters.");
  const found = await db.query<{ address: string; stalwart_id: string | null }>(
    "SELECT address, stalwart_id FROM mailboxes WHERE id = $1 AND admin_id = $2 AND status = 'active'",
    [mailboxId, adminId],
  );
  const row = found.rows[0];
  if (!row) throw new AppError(404, "That mailbox does not exist.");
  if (row.stalwart_id && config.stalwart) {
    try {
      await setMailboxSecret(config.stalwart, row.address, password);
    } catch (error) {
      mailError(error);
    }
  }
  if (!config.stalwart) {
    await db.query(
      `INSERT INTO directory_accounts (address, password_hash, quota_bytes) VALUES ($1, $2, $3)
       ON CONFLICT (address) DO UPDATE SET password_hash = EXCLUDED.password_hash, disabled = false`,
      [row.address, await hashPassword(password), MAILBOX_QUOTA_BYTES],
    );
  }
  await db.query("DELETE FROM sessions WHERE mailbox_id = $1", [mailboxId]);
  await audit(db, adminId, "mailbox.password", mailboxId, row.address);
}

export async function deleteMailbox(db: pg.Pool, adminId: string, mailboxId: string, config: Config): Promise<void> {
  const client = await db.connect();
  let committed = false;
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('mtnmail-capacity'))");
    const found = await client.query<{ address: string; stalwart_id: string | null }>(
      "SELECT address, stalwart_id FROM mailboxes WHERE id = $1 AND admin_id = $2 AND status <> 'deleted' FOR UPDATE",
      [mailboxId, adminId],
    );
    const row = found.rows[0];
    if (!row) throw new AppError(404, "That mailbox does not exist.");
    await client.query(
      "UPDATE mailboxes SET status = 'deleted', purge_at = now() + interval '14 days' WHERE id = $1",
      [mailboxId],
    );
    await client.query("UPDATE directory_accounts SET disabled = true WHERE address = $1", [row.address]);
    await client.query("UPDATE api_keys SET revoked_at = now() WHERE mailbox_id = $1 AND revoked_at IS NULL", [mailboxId]);
    await client.query("DELETE FROM sessions WHERE mailbox_id = $1", [mailboxId]);
    const seat = await client.query<{ quantity: number; stripe_subscription_id: string | null; stripe_mode: string }>(
      "SELECT quantity, stripe_subscription_id, stripe_mode FROM subscriptions WHERE admin_id = $1 FOR UPDATE",
      [adminId],
    );
    const next = Math.max((seat.rows[0]?.quantity ?? 1) - 1, 0);
    if (config.stripe && seat.rows[0]?.stripe_subscription_id && seat.rows[0].stripe_mode === (config.stripe.mode ?? "test")) {
      await changeSeatQuantity(config.stripe, seat.rows[0].stripe_subscription_id, next);
    }
    await client.query(
      `UPDATE subscriptions
       SET quantity = $2,
           status = CASE WHEN $2 = 0 THEN 'canceled' ELSE status END,
           updated_at = now()
       WHERE admin_id = $1`,
      [adminId, next],
    );
    if (row.stalwart_id) {
      await client.query("INSERT INTO mailbox_cleanup (mailbox_id, address) VALUES ($1, $2)", [mailboxId, row.address]);
    }
    await audit(client, adminId, "mailbox.delete", mailboxId, row.address);
    await client.query("COMMIT");
    committed = true;
  } catch (error) {
    if (!committed) await client.query("ROLLBACK");
    if (error instanceof BillingError) throw new AppError(error.status, error.message);
    throw error;
  } finally {
    client.release();
  }
  await retryMailboxCleanup(db, config, mailboxId);
}

export async function retryMailboxCleanup(db: pg.Pool, config: Config, mailboxId?: string): Promise<void> {
  if (!config.stalwart) return;
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const pending = await client.query<{ mailbox_id: string; address: string }>(
      `SELECT mailbox_id, address FROM mailbox_cleanup WHERE next_attempt_at <= now() AND ($1::uuid IS NULL OR mailbox_id = $1)
       ORDER BY next_attempt_at LIMIT 5 FOR UPDATE SKIP LOCKED`, [mailboxId ?? null],
    );
    for (const row of pending.rows) {
      try {
        await destroyMailbox(config.stalwart, row.address);
      } catch {
        await client.query("UPDATE mailbox_cleanup SET next_attempt_at = now() + interval '1 minute' WHERE mailbox_id = $1", [row.mailbox_id]);
        continue;
      }
      await client.query("DELETE FROM mailbox_cleanup WHERE mailbox_id = $1", [row.mailbox_id]);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function removeDomain(db: pg.Pool, adminId: string, domainId: string, config: Config): Promise<void> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('mtnmail-capacity'))");
    await getDomain(client, adminId, domainId);
    await client.query("UPDATE domains SET state = 'removing' WHERE id = $1 AND admin_id = $2 AND state <> 'removed'", [domainId, adminId]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  await finishDomainRemoval(db, adminId, domainId, config);
}

async function finishDomainRemoval(db: pg.Pool, adminId: string, domainId: string, config: Config): Promise<void> {
  const domain = await getDomain(db, adminId, domainId);
  if (domain.state !== "removing") return;
  const boxes = await db.query<{ id: string }>(
    "SELECT id FROM mailboxes WHERE domain_id = $1 AND admin_id = $2 AND status <> 'deleted'",
    [domain.id, adminId],
  );
  for (const box of boxes.rows) {
    try { await deleteMailbox(db, adminId, box.id, config); }
    catch (error) { if (!(error instanceof AppError && error.status === 404)) throw error; }
  }
  const stored = await db.query<{ stalwart_id: string | null }>("SELECT stalwart_id FROM domains WHERE id = $1", [domain.id]);
  if (stored.rows[0]?.stalwart_id && !config.stalwart) throw new AppError(503, "Domain removal will retry when the mail server is available.");
  if (stored.rows[0]?.stalwart_id && config.stalwart) {
    try {
      await destroyDomain(config.stalwart, domain.name);
    } catch (error) {
      mailError(error);
    }
  }
  if (config.brevoMode === "live" && config.brevo && domain.ownership_verified_at) {
    let last: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await deleteSenderDomain(config.brevo.apiKey, domain.name);
        last = null;
        break;
      } catch (error) {
        last = error;
      }
    }
    if (last) mailError(last);
  }
  await db.query("UPDATE domains SET state = 'removed' WHERE id = $1 AND admin_id = $2", [domain.id, adminId]);
  await audit(db, adminId, "domain.remove", domain.id, domain.name);
}

export async function retryDomainRemovals(db: pg.Pool, config: Config): Promise<void> {
  const domains = await db.query<{ id: string; admin_id: string }>(
    `SELECT d.id, d.admin_id FROM domains d WHERE d.state = 'removing'
     AND NOT EXISTS (SELECT 1 FROM account_deletions j WHERE j.admin_id = d.admin_id)
     ORDER BY d.created_at LIMIT 5`,
  );
  for (const domain of domains.rows) {
    try { await finishDomainRemoval(db, domain.admin_id, domain.id, config); }
    catch { console.error("Domain removal will retry", domain.id); }
  }
}

export async function deleteAdminAccount(db: pg.Pool, adminId: string, reason: string, config: Config): Promise<void> {
  if (!reason.trim()) throw new AppError(400, "A reason is required to delete an account.");
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('mtnmail-capacity'))");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`domains:${adminId}`]);
    const found = await client.query<{ identity_subject: string | null; stripe_customer_id: string | null; stripe_subscription_id: string | null }>(
      `SELECT a.identity_subject, s.stripe_customer_id, s.stripe_subscription_id
       FROM admins a LEFT JOIN subscriptions s ON s.admin_id = a.id WHERE a.id = $1 FOR UPDATE OF a`, [adminId],
    );
    const row = found.rows[0];
    if (!row) throw new AppError(404, "Account not found.");
    if (row.identity_subject && !config.identity?.serviceAccount) throw new AppError(503, "Google identity deletion is not configured.");
    if ((row.stripe_customer_id || row.stripe_subscription_id) && !config.stripe) throw new AppError(503, "Stripe account deletion is not configured.");
    await client.query("INSERT INTO account_deletions (admin_id, reason) VALUES ($1, $2) ON CONFLICT DO NOTHING", [adminId, reason.trim()]);
    await client.query("UPDATE admins SET status = 'disabled' WHERE id = $1", [adminId]);
    await client.query("UPDATE domains SET state = 'removing' WHERE admin_id = $1 AND state <> 'removed'", [adminId]);
    await client.query("UPDATE mailboxes SET status = 'disabled' WHERE admin_id = $1 AND status = 'active'", [adminId]);
    await client.query("DELETE FROM sessions WHERE admin_id = $1 OR mailbox_id IN (SELECT id FROM mailboxes WHERE admin_id = $1)", [adminId]);
    await client.query("UPDATE api_keys SET revoked_at = now() WHERE admin_id = $1 AND revoked_at IS NULL", [adminId]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  const completed = await processAccountDeletion(db, config, adminId);
  if (!completed) throw new AppError(503, "Account access has been disabled. Cleanup will retry automatically.");
}

type DeletionStage = "stalwart" | "identity" | "billing" | "brevo" | "database";

async function processAccountDeletion(db: pg.Pool, config: Config, adminId: string): Promise<boolean> {
  const client = await db.connect();
  const lock = `delete-admin:${adminId}`;
  let locked = false;
  try {
    locked = (await client.query<{ ready: boolean }>("SELECT pg_try_advisory_lock(hashtext($1)) AS ready", [lock])).rows[0]?.ready ?? false;
    if (!locked) return false;
    const result = await client.query<{
      stage: DeletionStage; reason: string; email: string; identity_subject: string | null;
      stripe_customer_id: string | null; stripe_subscription_id: string | null;
    }>(
      `SELECT j.stage, j.reason, a.email, a.identity_subject, s.stripe_customer_id, s.stripe_subscription_id
       FROM account_deletions j JOIN admins a ON a.id = j.admin_id
       LEFT JOIN subscriptions s ON s.admin_id = a.id WHERE j.admin_id = $1`, [adminId],
    );
    const job = result.rows[0];
    if (!job) return true;
    const advance = async (stage: DeletionStage) => {
      await client.query("UPDATE account_deletions SET stage = $2 WHERE admin_id = $1", [adminId, stage]);
      job.stage = stage;
    };
    const domains = await client.query<{ name: string; stalwart_id: string | null }>(
      `SELECT name, stalwart_id FROM domains WHERE admin_id = $1 AND state = 'removing' AND ownership_verified_at IS NOT NULL`, [adminId],
    );
    if (job.stage === "stalwart") {
      const boxes = await client.query<{ address: string }>(
        "SELECT address FROM mailboxes WHERE admin_id = $1 AND status <> 'deleted' AND stalwart_id IS NOT NULL", [adminId],
      );
      if ((boxes.rowCount || domains.rows.some((domain) => domain.stalwart_id)) && !config.stalwart) throw new Error("Stalwart is unavailable");
      if (config.stalwart) {
        for (const box of boxes.rows) await destroyMailbox(config.stalwart, box.address);
        for (const domain of domains.rows) if (domain.stalwart_id) await destroyDomain(config.stalwart, domain.name);
      }
      await advance("identity");
    }
    if (job.stage === "identity") {
      if (job.identity_subject) {
        if (!config.identity?.serviceAccount) throw new Error("Google identity deletion is unavailable");
        await createIdentityClient(config.identity).deleteUser(job.identity_subject);
      }
      await advance("billing");
    }
    if (job.stage === "billing") {
      if (job.stripe_customer_id || job.stripe_subscription_id) {
        if (!config.stripe) throw new Error("Stripe deletion is unavailable");
        await deleteStripeAccount(config.stripe, job.stripe_customer_id, job.stripe_subscription_id);
      }
      await advance("brevo");
    }
    if (job.stage === "brevo") {
      if (config.brevoMode === "live") {
        if (!config.brevo) throw new Error("Brevo deletion is unavailable");
        for (const domain of domains.rows) await deleteSenderDomain(config.brevo.apiKey, domain.name);
      }
      await advance("database");
    }

    await client.query("BEGIN");
    await client.query("DELETE FROM abuse_events WHERE admin_id = $1", [adminId]);
    await client.query("DELETE FROM usage_reservations WHERE admin_id = $1", [adminId]);
    await client.query("DELETE FROM sessions WHERE admin_id = $1 OR mailbox_id IN (SELECT id FROM mailboxes WHERE admin_id = $1)", [adminId]);
    await client.query("DELETE FROM api_keys WHERE admin_id = $1", [adminId]);
    await client.query("DELETE FROM messages WHERE mailbox_id IN (SELECT id FROM mailboxes WHERE admin_id = $1)", [adminId]);
    await client.query("DELETE FROM events WHERE mailbox_id IN (SELECT id FROM mailboxes WHERE admin_id = $1)", [adminId]);
    await client.query("DELETE FROM service_messages WHERE domain_id IN (SELECT id FROM domains WHERE admin_id = $1)", [adminId]);
    await client.query("DELETE FROM directory_accounts WHERE address IN (SELECT address FROM mailboxes WHERE admin_id = $1 AND status <> 'deleted')", [adminId]);
    await client.query("DELETE FROM subscriptions WHERE admin_id = $1", [adminId]);
    await client.query("DELETE FROM mailboxes WHERE admin_id = $1", [adminId]);
    await client.query("DELETE FROM domains WHERE admin_id = $1", [adminId]);
    await audit(client, "superadmin", "admin.delete", adminId, job.reason);
    await client.query("DELETE FROM admins WHERE id = $1", [adminId]);
    await client.query("COMMIT");
    return true;
  } catch {
    await client.query("ROLLBACK").catch(() => undefined);
    await client.query(
      `UPDATE account_deletions SET attempts = attempts + 1,
       next_attempt_at = now() + LEAST(60, 1 << LEAST(attempts, 6)) * interval '1 minute' WHERE admin_id = $1`, [adminId],
    );
    console.error("Account deletion will retry", adminId);
    return false;
  } finally {
    let discard = false;
    try { if (locked) await client.query("SELECT pg_advisory_unlock(hashtext($1))", [lock]); }
    catch { discard = true; }
    client.release(discard);
  }
}

export async function retryAccountDeletions(db: pg.Pool, config: Config): Promise<void> {
  const jobs = await db.query<{ admin_id: string }>(
    "SELECT admin_id FROM account_deletions WHERE next_attempt_at <= now() ORDER BY next_attempt_at LIMIT 3",
  );
  for (const row of jobs.rows) await processAccountDeletion(db, config, row.admin_id);
}

export async function disableMailbox(db: pg.Pool, mailboxId: string, reason: string, config: Config): Promise<void> {
  const updated = await db.query("UPDATE mailboxes SET status = 'disabled' WHERE id = $1 AND status = 'active'", [mailboxId]);
  if (updated.rowCount !== 1) throw new AppError(404, "That mailbox does not exist or is already disabled.");
  await db.query("DELETE FROM sessions WHERE mailbox_id = $1", [mailboxId]);
  await audit(db, "superadmin", "mailbox.disable", mailboxId, reason);
  await retryMailboxFreeze(db, config, mailboxId);
}

export async function retryMailboxFreeze(db: pg.Pool, config: Config, mailboxId?: string): Promise<void> {
  if (!config.stalwart) return;
  const rows = await db.query<{ id: string; stalwart_id: string }>(
    `SELECT m.id, m.stalwart_id FROM mailboxes m JOIN admins a ON a.id = m.admin_id
     WHERE m.status = 'disabled' AND m.native_disabled_at IS NULL AND m.stalwart_id IS NOT NULL
       AND a.status <> 'disabled' AND ($1::uuid IS NULL OR m.id = $1) ORDER BY m.created_at LIMIT 5`,
    [mailboxId ?? null],
  );
  for (const row of rows.rows) {
    try {
      await disableStalwartMailbox(config.stalwart, row.stalwart_id);
      await db.query("UPDATE mailboxes SET native_disabled_at = now() WHERE id = $1", [row.id]);
    } catch {
      console.error("Native mailbox freeze will retry", row.id);
      if (mailboxId) throw new AppError(503, "Mailbox access was disabled in Mtnmail. The mail server update will retry.");
    }
  }
}

export async function resolveUncertainDelivery(db: pg.Pool, queueId: string, accepted: boolean, reason: string): Promise<void> {
  if (!reason.trim() || !queueId || queueId.length > 200) throw new AppError(400, "A delivery id and a reason are required.");
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const state = accepted ? "spent" : "released";
    const updated = await client.query(
      "UPDATE usage_reservations SET state = $2, updated_at = now() WHERE queue_id = $1 AND state = 'uncertain' AND channel = 'external'",
      [queueId, state],
    );
    if (!updated.rowCount) throw new AppError(404, "That external delivery is not waiting for a decision.");
    await audit(client, "superadmin", `delivery.${state}`, queueId, reason.trim().slice(0, 500));
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function superadminView(db: Db): Promise<Record<string, unknown>> {
  const current = await settings(db);
  const room = await capacity(db);
  const admins = await db.query("SELECT id, email, status, created_at FROM admins ORDER BY created_at DESC LIMIT 100");
  const domains = await db.query("SELECT id, admin_id, name, state, created_at FROM domains WHERE state <> 'removed' ORDER BY created_at DESC LIMIT 200");
  const mailboxes = await db.query(
    "SELECT id, admin_id, domain_id, address, status, api_access, disk_quota_bytes::text, created_at FROM mailboxes WHERE status <> 'deleted' ORDER BY created_at DESC LIMIT 500",
  );
  const usage = await db.query(
    `SELECT channel, state, count(*)::int AS n FROM usage_reservations
     WHERE created_at >= now() - interval '7 days' GROUP BY channel, state`,
  );
  const held = await db.query(
    `SELECT r.queue_id, m.address, r.channel, r.state, r.created_at
     FROM usage_reservations r JOIN mailboxes m ON m.id = r.mailbox_id
     WHERE r.state IN ('held', 'uncertain') ORDER BY (r.state = 'uncertain') DESC, r.created_at DESC LIMIT 50`,
  );
  const auditRows = await db.query("SELECT actor, action, object_id, detail, created_at FROM audit_log ORDER BY created_at DESC LIMIT 50");
  const lastEvent = await db.query<{ created_at: Date }>("SELECT created_at FROM abuse_events ORDER BY created_at DESC LIMIT 1");
  return {
    capacity: { used: room.used.toString(), total: room.total.toString(), full: room.full, tight: room.tight },
    circuitOpen: current.circuit_open,
    brevoDailyCeiling: current.brevo_daily_ceiling,
    lastWebhookAt: lastEvent.rows[0]?.created_at ?? null,
    gate: "mtnmail-gate",
    admins: admins.rows,
    domains: domains.rows,
    mailboxes: mailboxes.rows,
    usage: usage.rows,
    queue: held.rows,
    audit: auditRows.rows,
  };
}

export async function dashboard(db: Db): Promise<{
  capacity: Awaited<ReturnType<typeof capacity>>;
  circuitOpen: boolean;
  ceiling: number | null;
  webhookSecret: string;
  verifyingDomains: number;
  admins: { id: string; email: string; status: string; domains: number; mailboxes: number; created_at: Date }[];
  events: { event_type: string; sender: string | null; created_at: Date }[];
  audit: { actor: string; action: string; object_id: string | null; detail: string; created_at: Date }[];
}> {
  const current = await settings(db);
  const admins = await db.query<{ id: string; email: string; status: string; domains: number; mailboxes: number; created_at: Date }>(
    `SELECT a.id, a.email, a.status, a.created_at,
            (SELECT count(*)::int FROM domains d WHERE d.admin_id = a.id AND d.state <> 'removed') AS domains,
            (SELECT count(*)::int FROM mailboxes m WHERE m.admin_id = a.id AND m.status = 'active') AS mailboxes
     FROM admins a ORDER BY a.created_at DESC LIMIT 100`,
  );
  const verifying = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM domains WHERE state = 'verifying'");
  const events = await db.query<{ event_type: string; sender: string | null; created_at: Date }>(
    "SELECT event_type, sender, created_at FROM abuse_events ORDER BY created_at DESC LIMIT 20",
  );
  const audit = await db.query<{ actor: string; action: string; object_id: string | null; detail: string; created_at: Date }>(
    "SELECT actor, action, object_id, detail, created_at FROM audit_log ORDER BY created_at DESC LIMIT 20",
  );
  return {
    capacity: await capacity(db),
    circuitOpen: current.circuit_open,
    ceiling: current.brevo_daily_ceiling,
    webhookSecret: current.webhook_secret,
    verifyingDomains: verifying.rows[0]?.n ?? 0,
    admins: admins.rows,
    events: events.rows,
    audit: audit.rows,
  };
}

export async function recheckDueDomains(db: pg.Pool, config: Config): Promise<number> {
  const due = await db.query<{ id: string; admin_id: string }>(
    `SELECT id, admin_id FROM domains
     WHERE state = 'verifying'
        OR (state = 'verified' AND (checked_at IS NULL OR checked_at < now() - interval '1 day'))
     ORDER BY checked_at NULLS FIRST
     LIMIT 20`,
  );
  for (const domain of due.rows) {
    try {
      await recheckDomain(db, domain.admin_id, domain.id, config);
    } catch (error) {
      console.error("domain recheck failed", error instanceof Error ? error.message : "error");
    }
  }
  return due.rows.length;
}

export async function reconcileStalwart(db: pg.Pool, config: Config): Promise<number> {
  if (!config.stalwart) return 0;
  const names = await listDomainNames(config.stalwart);
  const known = await db.query<{ name: string }>("SELECT name FROM domains WHERE state <> 'removed'");
  const owned = new Set(known.rows.map((row) => row.name));
  let alerts = 0;
  for (const name of names) {
    if (owned.has(name)) continue;
    const recent = await db.query(
      "SELECT 1 FROM audit_log WHERE action = 'stalwart.unknown' AND detail = $1 AND created_at > now() - interval '1 day'",
      [name],
    );
    if (recent.rowCount) continue;
    await audit(db, "superadmin", "stalwart.unknown", "domain", name);
    alerts += 1;
  }
  return alerts;
}

export async function noteGate(db: pg.Pool, up: boolean): Promise<void> {
  if (up) {
    await db.query("UPDATE platform_settings SET gate_down_since = NULL WHERE id = 1");
    return;
  }
  await db.query("UPDATE platform_settings SET gate_down_since = coalesce(gate_down_since, now()) WHERE id = 1");
  const down = await db.query<{ gate_down_since: Date | null }>("SELECT gate_down_since FROM platform_settings WHERE id = 1");
  const since = down.rows[0]?.gate_down_since;
  if (!since || Date.now() - since.getTime() < 2 * 60 * 1000) return;
  const recent = await db.query("SELECT 1 FROM audit_log WHERE action = 'gate.down' AND created_at > now() - interval '10 minutes'");
  if (recent.rowCount) return;
  await audit(db, "superadmin", "gate.down", "gate", "The send gate has been down for 2 minutes.");
}
