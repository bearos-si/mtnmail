import { statfs } from "node:fs/promises";
import type { Resolver } from "node:dns/promises";
import type pg from "pg";
import {
  MAILBOX_QUOTA_BYTES,
  MAX_DOMAINS,
  MAX_MAILBOXES_PER_DOMAIN,
  sandboxSignupAllowed,
  stripeProfile,
  TRIAL_DAYS,
  type Config,
  type StripeConfig,
  type StripeMode,
} from "./config.js";
import { BillingError, changeSeatQuantity, deleteStripeAccount } from "./billing.js";
import { createIdentityClient, IdentityError } from "./identity.js";
import { dkimAlgorithm, dkimKeypair, hashPassword, openSecret, randomToken, sealSecret, sha256, verifyPassword } from "./crypto.js";
import { asSystem, scoped, type Db } from "./db.js";
import { detectDnsProvider, lookupNameservers, providerLabel, publicResolver, publicVerificationResolvers, publishDnsRecords, type DnsCredential, type DnsUpdateProgress } from "./dns-provider.js";
import { dnsPlan, fakeBrevoRecords, mergeSpf, normalizeDomain, normalizeEmail, normalizeLocalPart, type DnsRecord } from "./records.js";
import { authenticateSenderDomain, BrevoFailure, deleteSenderDomain, registerSenderDomain } from "./brevo.js";
import { destroyDomain, destroyMailbox, disableStalwartMailbox, ensureDomain, ensureMailbox, listDomainNames, replaceDefaultSenderName, setMailboxSecret, StalwartFailure, verifyMailboxPassword } from "./stalwart.js";
import { stripeReady } from "./launch.js";

function mailError(error: unknown): never {
  if (error instanceof StalwartFailure) throw new AppError(error.status, error.message);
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
  ownership_verified_at: Date | null;
  dkim_public: string;
  mx_host: string | null;
  brevo_records: DnsRecord[];
  dns_observed: string;
  dns_verified: boolean;
  dns_api_published_at: Date | null;
  dns_record_checks: boolean[];
};

export function publicDnsObservation(observed: string): string {
  // Domains can still have a status message saved by an older release.
  return observed
    .replace("Checking with Brevo", "Finishing domain verification")
    .replace("Brevo is temporarily unavailable", "Domain verification is temporarily unavailable")
    .replace("Waiting for Brevo to confirm your domain", "Waiting for domain verification to finish")
    .replace("DNS records and Brevo verification passed.", "Your DNS records and email setup passed verification.")
    .replace("SPF (include spf.brevo.com)", "SPF (check the value in the checklist)");
}

type Settings = {
  platform_domain: string;
  disk_bytes: string;
  circuit_open: boolean;
  brevo_daily_ceiling: number | null;
  webhook_secret: string;
  stripe_mode: StripeMode | null;
};

async function settings(db: Db): Promise<Settings> {
  const result = await db.query<Settings>("SELECT platform_domain, disk_bytes, circuit_open, brevo_daily_ceiling, webhook_secret, stripe_mode FROM platform_settings WHERE id = 1");
  const row = result.rows[0];
  if (!row) throw new AppError(500, "Platform settings are missing.");
  return row;
}

export async function platform(db: Db): Promise<Settings> {
  return settings(db);
}

export async function selectedStripeMode(db: Db, config: Config): Promise<StripeMode | null> {
  const result = await db.query<{ stripe_mode: StripeMode | null }>("SELECT stripe_mode FROM platform_settings WHERE id = 1");
  return result.rows[0]?.stripe_mode ?? (config.stripe ? config.stripe.mode ?? "test" : null);
}

export async function activeStripe(db: Db, config: Config): Promise<StripeConfig | null> {
  const mode = await selectedStripeMode(db, config);
  const profile = stripeProfile(config, mode);
  if (mode && !profile) throw new AppError(503, "The selected Stripe environment is unavailable.");
  return profile;
}

export async function setStripeMode(db: pg.Pool, config: Config, mode: string | undefined): Promise<void> {
  if (mode !== "live" && mode !== "test") throw new AppError(400, "Choose Live or Sandbox.");
  const stripe = stripeProfile(config, mode);
  if (!stripe) throw new AppError(409, "Set up that Stripe environment on the server first.");
  if (!(await stripeReady(config, stripe).catch(() => false))) {
    throw new AppError(503, "Stripe could not verify the selected environment’s price and webhook.");
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const changed = await client.query("UPDATE platform_settings SET stripe_mode = $1 WHERE id = 1 AND stripe_mode IS DISTINCT FROM $1", [mode]);
    if (changed.rowCount) await audit(client, "superadmin", "platform.stripe_mode", "1", mode === "live" ? "Live" : "Sandbox");
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function signupIsOpen(db: Db, config: Config, stripe?: StripeConfig | null): Promise<boolean> {
  if (config.publicSignup === false) return false;
  if (config.brevoMode === "fake" && !config.devTools) return false;
  if (config.brevoMode === "live") {
    if (!config.publicSignup || config.devTools || !config.stalwart || !config.gateSecret ||
        !config.identity?.serviceAccount || !config.publicOrigin.startsWith("https:")) return false;
    const mode = stripe === undefined ? await selectedStripeMode(db, config) : stripe?.mode ?? (stripe ? "test" : null);
    if (!stripeProfile(config, mode) || (mode === "test" && !sandboxSignupAllowed(config))) return false;
  }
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

export function requirePasswordConfirmation(password: string, confirmation: string | undefined): void {
  if (!confirmation) throw new AppError(400, "Confirm your password.");
  if (password !== confirmation) throw new AppError(400, "Passwords must match.");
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
    `UPDATE admins SET email_verified = email_verified OR ($2 AND email = $3)
     WHERE identity_subject = $1 AND status <> 'disabled' RETURNING id, email`,
    [claim.sub, claim.emailVerified, email],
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
  const ownedElsewhere = await asSystem(() => db.query(
    "SELECT 1 FROM domains WHERE name = $1 AND admin_id <> $2 AND state <> 'removed' AND ownership_verified_at IS NOT NULL",
    [name, adminId],
  ));
  if (ownedElsewhere.rowCount) throw new AppError(400, "This domain is already registered.");
  const provider = detectDnsProvider(await lookupNameservers(name));
  const keys = await dkimKeypair(provider === "dynadot" ? "ed25519" : "rsa");
  const client = await db.connect();
  let domain: DomainRow;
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
      `INSERT INTO domains (admin_id, name, state, dkim_public, dkim_private_pem, mx_host)
       VALUES ($1, $2, 'verifying', $3, $4, (SELECT 'mx.' || platform_domain FROM platform_settings WHERE id = 1))
       RETURNING id, admin_id, name, state, brevo_authenticated, brevo_verified, dev_dns_ok, dkim_public, mx_host, brevo_records, dns_observed, ownership_verified_at, dns_verified, dns_api_published_at, dns_record_checks`,
      [adminId, name, keys.publicB64, sealSecret(config.dataKey, keys.privatePem)],
    );
    domain = inserted.rows[0]!;
    await audit(client, adminId, "domain.create", domain.id, name);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  try {
    return await prepareDomainRecords(db, domain, config);
  } catch (error) {
    if (!(error instanceof BrevoFailure)) throw error;
    return domain;
  }
}

export async function listDomains(db: Db, adminId: string): Promise<DomainRow[]> {
  const result = await db.query<DomainRow>(
    `SELECT id, admin_id, name, state, brevo_authenticated, brevo_verified, dev_dns_ok, dkim_public, mx_host, brevo_records, dns_observed, ownership_verified_at, dns_verified, dns_api_published_at, dns_record_checks
     FROM domains WHERE admin_id = $1 AND state <> 'removed' ORDER BY created_at`,
    [adminId],
  );
  return result.rows;
}

export async function getDomain(db: Db, adminId: string, domainId: string): Promise<DomainRow> {
  const result = await db.query<DomainRow>(
    `SELECT id, admin_id, name, state, brevo_authenticated, brevo_verified, dev_dns_ok, dkim_public, mx_host, brevo_records, dns_observed, ownership_verified_at, dns_verified, dns_api_published_at, dns_record_checks
     FROM domains WHERE id = $1 AND admin_id = $2 AND state <> 'removed'`,
    [domainId, adminId],
  );
  const row = result.rows[0];
  if (!row) throw new AppError(404, "That domain is not on this account.");
  return row;
}

async function prepareDomainRecords(db: pg.Pool, domain: DomainRow, config: Config): Promise<DomainRow> {
  if (domain.brevo_records.length) return domain;
  if (config.brevoMode === "fake") {
    const records = fakeBrevoRecords(domain.name);
    await db.query("UPDATE domains SET brevo_records = $2::jsonb WHERE id = $1 AND state IN ('verifying', 'verified')", [domain.id, JSON.stringify(records)]);
    return getDomain(db, domain.admin_id, domain.id);
  }
  if (!config.brevo) throw new BrevoFailure("Brevo is not configured.");
  const apiKey = config.brevo.apiKey;
  const client = await asSystem(() => db.connect());
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`brevo-domain:${domain.name}`]);
    const pending = await client.query(
      "SELECT 1 FROM domains WHERE id = $1 AND admin_id = $2 AND state IN ('verifying', 'verified') FOR UPDATE",
      [domain.id, domain.admin_id],
    );
    if (!pending.rowCount) throw new AppError(409, "This domain is being removed.");
    const claimed = await client.query(
      "SELECT 1 FROM domains WHERE name = $1 AND admin_id <> $2 AND state <> 'removed' AND ownership_verified_at IS NOT NULL",
      [domain.name, domain.admin_id],
    );
    if (claimed.rowCount) throw new AppError(409, "This domain is already connected to another account.");
    const cached = await client.query<{ records: DnsRecord[] }>(
      "SELECT records FROM brevo_domain_registrations WHERE name = $1", [domain.name],
    );
    let records = cached.rows[0]?.records;
    if (!records?.length) {
      const registered = await registerSenderDomain(apiKey, domain.name);
      records = registered.records;
      await client.query(
        `INSERT INTO brevo_domain_registrations (name, records, managed) VALUES ($1, $2::jsonb, $3)
         ON CONFLICT (name) DO UPDATE SET records = EXCLUDED.records, managed = brevo_domain_registrations.managed OR EXCLUDED.managed`,
        [domain.name, JSON.stringify(records), registered.created],
      );
    }
    await client.query("UPDATE domains SET brevo_records = $2::jsonb WHERE id = $1", [domain.id, JSON.stringify(records)]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  return getDomain(db, domain.admin_id, domain.id);
}

async function requiredDnsRecords(db: Db, domain: DomainRow): Promise<DnsRecord[]> {
  if (!domain.brevo_records.length) return [];
  const mxHost = domain.mx_host ?? `mx.${(await settings(db)).platform_domain}`;
  return dnsPlan({
    domain: domain.name,
    mxHost,
    dkimPublic: domain.dkim_public,
    brevoRecords: domain.brevo_records,
  });
}

export async function recordsFor(db: Db, domain: DomainRow): Promise<DnsRecord[]> {
  const plan = await requiredDnsRecords(db, domain);
  if (!plan.length) return plan;
  try {
    const dns = publicResolver();
    const txt = (await dns.resolveTxt(domain.name)).map((parts) => parts.join(""));
    const spf = txt.filter((row) => row.toLowerCase().startsWith("v=spf1"));
    if (spf.length === 1) {
      const row = plan.find((record) => record.type === "TXT" && record.host === domain.name && record.value.startsWith("v=spf1"));
      if (row) row.value = spf[0]!.includes("include:spf.brevo.com") ? spf[0]! : mergeSpf(spf[0]!);
    }
  } catch {
    // The checklist still shows the records to publish when DNS cannot be read.
  }
  return plan;
}

async function prepareDynadotRecords(db: pg.Pool, domain: DomainRow, config: Config): Promise<DnsRecord[]> {
  const keys = await dkimKeypair("ed25519");
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`brevo-domain:${domain.name}`]);
    // Only change keys before the domain's ownership has been verified.
    await client.query(
      `UPDATE domains SET dkim_public = $2, dkim_private_pem = $3
       WHERE id = $1 AND state = 'verifying' AND ownership_verified_at IS NULL AND dkim_public = $4`,
      [domain.id, keys.publicB64, sealSecret(config.dataKey, keys.privatePem), domain.dkim_public],
    );
    const updated = await getDomain(client, domain.admin_id, domain.id);
    if (updated.state === "removing") throw new AppError(409, "This domain is being removed.");
    const records = await requiredDnsRecords(client, updated);
    await client.query("COMMIT");
    return records;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function connectDomainDns(
  db: pg.Pool, adminId: string, domainId: string, config: Config, credential: DnsCredential,
  onProgress?: (progress: DnsUpdateProgress) => void,
): Promise<DomainRow> {
  const domain = await getDomain(db, adminId, domainId);
  const nameservers = await lookupNameservers(domain.name);
  const detected = detectDnsProvider(nameservers);
  if (!detected) {
    throw new AppError(400, "Automatic DNS is available for Name.com, Hostinger, GoDaddy, and Dynadot. Use Manual setup for this host.");
  }
  if (credential.provider !== detected) {
    throw new AppError(400, `These nameservers belong to ${providerLabel(detected)}.`);
  }
  if (domain.state === "removing") throw new AppError(409, "This domain is being removed.");
  const records = await requiredDnsRecords(db, domain);
  if (!records.length) throw new AppError(503, "We’re still preparing your DNS records. Try again in a moment.");
  const needsCompactKey = detected === "dynadot" && !domain.ownership_verified_at && dkimAlgorithm(domain.dkim_public) === "rsa";
  try {
    await publishDnsRecords({
      zone: domain.name, credential,
      records: needsCompactKey ? () => prepareDynadotRecords(db, domain, config) : records,
      onProgress: (completed, total) => onProgress?.({ stage: "publishing", completed, total }),
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    const message = error instanceof Error ? error.message : "The DNS provider rejected the record update.";
    throw new AppError(502, message);
  }
  await db.query(
    "UPDATE domains SET dns_api_published_at = now() WHERE id = $1 AND state IN ('verifying', 'verified')",
    [domain.id],
  );
  onProgress?.({ stage: "checking" });
  return recheckDomain(db, adminId, domainId, config, () => onProgress?.({ stage: "verifying" }));
}

export function canSimulateDns(config: Pick<Config, "devTools" | "brevoMode">): boolean {
  return config.devTools && config.brevoMode === "fake";
}

export async function markDevDns(db: Db, adminId: string, domainId: string, enabled: boolean): Promise<void> {
  if (!enabled) throw new AppError(404, "Not found.");
  const updated = await db.query("UPDATE domains SET dev_dns_ok = true WHERE id = $1 AND admin_id = $2", [domainId, adminId]);
  if (updated.rowCount !== 1) throw new AppError(404, "That domain is not on this account.");
}

export async function recheckDomain(
  db: pg.Pool, adminId: string, domainId: string, config: Config, onDnsVerified?: () => void,
): Promise<DomainRow> {
  let domain = await getDomain(db, adminId, domainId);
  if (domain.state === "removing") throw new AppError(409, "This domain is being removed.");
  if (!domain.brevo_records.length) {
    try {
      domain = await prepareDomainRecords(db, domain, config);
      if (!domain.brevo_records.length) throw new BrevoFailure("Brevo has not returned your DNS records yet.");
    } catch (error) {
      await db.query("UPDATE domains SET checked_at = now() WHERE id = $1", [domain.id]);
      if (error instanceof BrevoFailure) throw new AppError(502, "We couldn’t prepare your DNS records. Try again in a moment.");
      throw error;
    }
  }
  const client = await db.connect();
  const lock = `brevo-domain:${domain.name}`;
  let locked = false;
  try {
    locked = (await client.query<{ locked: boolean }>("SELECT pg_try_advisory_lock(hashtext($1)) AS locked", [lock])).rows[0]!.locked;
    if (!locked) return await getDomain(client, adminId, domainId);
    domain = await getDomain(client, adminId, domainId);
    if (domain.state === "removing") throw new AppError(409, "This domain is being removed.");
    return await verifyPublishedDomain(client, domain, config, onDnsVerified);
  } finally {
    let discard = false;
    try { if (locked) await client.query("SELECT pg_advisory_unlock(hashtext($1))", [lock]); }
    catch { discard = true; }
    client.release(discard);
  }
}

async function verifyPublishedDomain(db: Db, domain: DomainRow, config: Config, onDnsVerified?: () => void): Promise<DomainRow> {
  const simulated = canSimulateDns(config) && domain.dev_dns_ok;
  const result = simulated ? { ok: true, observed: "Development switch: DNS treated as published.", matches: [] }
    : await lookupPublished(domain, await requiredDnsRecords(db, domain));
  if (!result.ok) {
    await db.query(
      `UPDATE domains SET dns_verified = false, dns_observed = $2, state = 'verifying',
         brevo_authenticated = false, brevo_verified = false, checked_at = now(), dns_record_checks = $3::jsonb
       WHERE id = $1 AND state IN ('verifying', 'verified')`,
      [domain.id, result.observed, JSON.stringify(result.matches)],
    );
    return getDomain(db, domain.admin_id, domain.id);
  }
  if (!domain.ownership_verified_at) {
    try {
      const claimed = await db.query(
        "UPDATE domains SET ownership_verified_at = now() WHERE id = $1 AND state = 'verifying' AND ownership_verified_at IS NULL",
        [domain.id],
      );
      if (!claimed.rowCount) throw new AppError(409, "This domain is being removed.");
    } catch (error) {
      if (typeof error === "object" && error && "code" in error && error.code === "23505") {
        throw new AppError(409, "This domain is already connected to another account.");
      }
      throw error;
    }
  }
  const updated = await db.query(
    `UPDATE domains SET dns_verified = true, dns_observed = 'DNS records verified. Checking email sending authentication…', checked_at = now(), dns_record_checks = $2::jsonb
     WHERE id = $1 AND state IN ('verifying', 'verified')`,
    [domain.id, JSON.stringify(result.matches)],
  );
  if (!updated.rowCount) throw new AppError(409, "This domain is being removed.");
  onDnsVerified?.();
  let authenticated = config.brevoMode === "fake";
  let verified = authenticated;
  let brevoRecords = domain.brevo_records;
  if (config.brevoMode === "live") {
    try {
      if (!config.brevo) throw new BrevoFailure("Brevo is not configured.");
      const check = await authenticateSenderDomain(config.brevo.apiKey, domain.name);
      authenticated = check.authenticated;
      verified = check.verified;
      if (check.records.length) brevoRecords = check.records;
    } catch (error) {
      if (!(error instanceof BrevoFailure)) throw error;
      await db.query(
        `UPDATE domains SET dns_observed = 'DNS records verified. The sending authentication service is temporarily unavailable. We’ll retry automatically.', checked_at = now()
         WHERE id = $1 AND state IN ('verifying', 'verified')`,
        [domain.id],
      );
      return getDomain(db, domain.admin_id, domain.id);
    }
  }
  const state = authenticated && verified ? "verified" : "verifying";
  const observed = state === "verified" ? "Your DNS records and email setup passed verification."
    : "DNS records verified. Waiting for confirmation that your domain can send email.";
  await db.query(
    `UPDATE domains
     SET dns_observed = $2, brevo_authenticated = $3, brevo_verified = $4, state = $5, brevo_records = $6::jsonb, checked_at = now()
     WHERE id = $1 AND state <> 'removing' AND state <> 'removed'`,
    [domain.id, observed, authenticated, verified, state, JSON.stringify(brevoRecords)],
  );
  await audit(db, domain.admin_id, "domain.recheck", domain.id, state);
  return getDomain(db, domain.admin_id, domain.id);
}

async function lookupPublished(domain: DomainRow, plan: DnsRecord[]): Promise<{ ok: boolean; observed: string; matches: boolean[] }> {
  const checks = publicVerificationResolvers().map((dns) => missingDnsRecords(dns, domain, plan));
  const first = await Promise.race(checks);
  const best = first.every((value) => !value) ? first : (await Promise.all(checks))
    .reduce((current, candidate) => candidate.filter(Boolean).length < current.filter(Boolean).length ? candidate : current, first);
  const missing = best.filter(Boolean);
  return {
    ok: missing.length === 0,
    observed: missing.length ? `Still waiting for ${missing.join(", ")}. Compare the pending records below with your DNS provider.`
      : "All required DNS records are published.",
    matches: best.map((value) => !value),
  };
}

async function missingDnsRecords(dns: Resolver, domain: DomainRow, plan: DnsRecord[]): Promise<string[]> {
  const hostName = (value: string) => value.toLowerCase().replace(/\.$/, "");
  const txtByHost = new Map<string, Promise<string[]>>();
  const checks = await Promise.all(plan.map(async (record) => {
    const label = `${record.type} at ${record.host}`;
    if (record.type === "MX") {
      const [priority, target] = record.value.split(/\s+/);
      const mx = await dns.resolveMx(record.host).catch(() => []);
      return target && mx.some((row) => row.priority === Number(priority) && hostName(row.exchange) === hostName(target)) ? "" : label;
    }
    if (record.type === "CNAME") {
      const values = await dns.resolveCname(record.host).catch(() => []);
      return values.some((value) => hostName(value) === hostName(record.value)) ? "" : label;
    }
    if (!txtByHost.has(record.host)) {
      txtByHost.set(record.host, dns.resolveTxt(record.host).then((rows) => rows.map((parts) => parts.join("").trim())).catch(() => []));
    }
    const values = await txtByHost.get(record.host)!;
    if (record.host === domain.name && /^v=spf1\b/i.test(record.value)) {
      const spf = values.filter((value) => /^v=spf1\b/i.test(value));
      if (spf.length > 1) return "SPF (keep one SPF record)";
      return /(?:^|\s)include:spf\.brevo\.com(?:\s|$)/i.test(spf[0] ?? "") ? "" : "SPF (check the value in the checklist)";
    }
    if (/^v=dmarc1\b/i.test(record.value)) {
      const dmarc = values.filter((value) => /^v=dmarc1\b/i.test(value));
      const reports = (value: string) => (/\brua\s*=\s*([^;]+)/i.exec(value)?.[1] ?? "").toLowerCase().split(",").map((address) => address.trim());
      return dmarc.length === 1 && /(?:^|;)\s*p\s*=\s*(none|quarantine|reject)\s*(?:;|$)/i.test(dmarc[0]!)
        && reports(record.value).filter(Boolean).every((address) => reports(dmarc[0]!).includes(address)) ? "" : "DMARC";
    }
    const normalize = (value: string) => record.host.includes("._domainkey.") ? value.replace(/\s/g, "") : value.trim();
    return values.some((value) => normalize(value) === normalize(record.value)) ? "" : label;
  }));
  return checks;
}

export type PromoCodeView = { code: string; starts_on: string; ends_on: string; status: "Scheduled" | "Active" | "Expired" };

function normalizePromoCode(value: string): string | null {
  const trimmed = value.trim();
  return /^[A-Za-z0-9_-]{1,64}$/.test(trimmed) ? trimmed.toUpperCase() : null;
}

function validPromoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(value);
}

export async function savePromoCode(db: pg.Pool, value: string, startsOn: string, endsOn: string): Promise<void> {
  const code = normalizePromoCode(value);
  if (!code) throw new AppError(400, "Use up to 64 letters, numbers, hyphens, or underscores for the promo code.");
  if (!validPromoDate(startsOn) || !validPromoDate(endsOn) || endsOn < startsOn) {
    throw new AppError(400, "Enter a valid start date and a last day on or after it.");
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('mtnmail-capacity'))");
    const saved = await client.query<{ id: string }>(
      `INSERT INTO promo_codes (code, starts_on, ends_on) VALUES ($1, $2, $3)
       ON CONFLICT (code) DO UPDATE SET starts_on = EXCLUDED.starts_on, ends_on = EXCLUDED.ends_on
       RETURNING id`,
      [code, startsOn, endsOn],
    );
    await audit(client, "superadmin", "promo.save", saved.rows[0]!.id, `${startsOn} to ${endsOn} UTC`);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function redeemablePromoId(client: pg.PoolClient, value: string): Promise<string | null> {
  if (!value.trim()) return null;
  const code = normalizePromoCode(value);
  const invalid = new AppError(400, "That promo code is invalid or unavailable. Check it and try again.");
  if (!code) throw invalid;
  await client.query("SELECT set_config('mtnmail.promo_code', $1, true)", [code]);
  const found = await client.query<{ id: string }>(
    `SELECT id FROM promo_codes WHERE code = $1
       AND (statement_timestamp() AT TIME ZONE 'UTC')::date BETWEEN starts_on AND ends_on`,
    [code],
  );
  const id = found.rows[0]?.id;
  if (!id) throw invalid;
  return id;
}

type MailboxPromoGrant = { id: string; sessionHash: string };

export async function verifyMailboxPromo(db: pg.Pool, adminId: string, domainId: string, sessionHash: string, value: string): Promise<void> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const domain = await getDomain(client, adminId, domainId);
    if (domain.state !== "verified") throw new AppError(400, "Verify your domain before applying a promo code.");
    const code = normalizePromoCode(value);
    if (!code) throw new AppError(400, "Enter a valid promo code.");
    await redeemablePromoId(client, code);
    await client.query(
      `INSERT INTO mailbox_promo_grants (session_hash, admin_id, domain_id, code, expires_at)
       VALUES ($1, $2, $3, $4, now() + interval '30 minutes')
       ON CONFLICT (session_hash, domain_id) DO UPDATE
       SET id = gen_random_uuid(), code = EXCLUDED.code, expires_at = EXCLUDED.expires_at`,
      [sessionHash, adminId, domainId, code],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function mailboxPromoGrantId(db: Db, adminId: string, domainId: string, sessionHash: string): Promise<string | undefined> {
  // The dates are read only for the code already approved for this account, domain, and browser session.
  const result = await asSystem(() => db.query<{ id: string }>(
    `SELECT g.id FROM mailbox_promo_grants g JOIN promo_codes p ON p.code = g.code
     WHERE g.session_hash = $1 AND g.admin_id = $2 AND g.domain_id = $3 AND g.expires_at > now()
       AND (statement_timestamp() AT TIME ZONE 'UTC')::date BETWEEN p.starts_on AND p.ends_on`,
    [sessionHash, adminId, domainId],
  ));
  return result.rows[0]?.id;
}

export type MailboxView = {
  id: string;
  address: string;
  sender_name: string | null;
  status: string;
  api_access: string;
  disk_quota_bytes: string;
  promo_applied: boolean;
};

export async function listMailboxes(db: Db, adminId: string, domainId: string): Promise<MailboxView[]> {
  const result = await db.query<MailboxView>(
    `SELECT id, address, sender_name, status, api_access, disk_quota_bytes::text, promo_code_id IS NOT NULL AS promo_applied
     FROM mailboxes WHERE admin_id = $1 AND domain_id = $2 AND status <> 'deleted' ORDER BY address`,
    [adminId, domainId],
  );
  return result.rows;
}

export async function createMailbox(db: pg.Pool, adminId: string, domainId: string, localRaw: string, password: string, config: Config, senderNameRaw = "", promo: string | MailboxPromoGrant = "", expectedStripeMode?: string): Promise<MailboxView> {
  const local = normalizeLocalPart(localRaw);
  if (!local) throw new AppError(400, "Use a mailbox name of letters and numbers. postmaster, abuse, dmarc, and noreply are reserved.");
  if (password.length < 8) throw new AppError(400, "Use a mailbox password of at least 8 characters.");
  const senderName = senderNameRaw.trim();
  if (senderName.length > 100 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(senderNameRaw)) {
    throw new AppError(400, "Use a single-line sender name of 100 characters or fewer.");
  }
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('mtnmail-capacity'))");
    const domain = await getDomain(client, adminId, domainId);
    if (domain.state === "removing") throw new AppError(409, "This domain is being removed.");
    if (domain.state !== "verified") throw new AppError(400, "Verify your domain before creating a mailbox.");
    const room = await capacity(client);
    if (room.full) throw new AppError(409, "New addresses are paused because the server is full.");
    const count = await client.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM mailboxes WHERE domain_id = $1 AND status = 'active'",
      [domainId],
    );
    if ((count.rows[0]?.n ?? 0) >= MAX_MAILBOXES_PER_DOMAIN) {
      throw new AppError(400, "This domain already has 20 addresses.");
    }
    let promoCode: string;
    if (typeof promo === "string") {
      promoCode = promo;
    } else {
      // Consume inside the mailbox transaction so a failed create can be retried safely.
      const grant = await client.query<{ code: string }>(
        `DELETE FROM mailbox_promo_grants WHERE session_hash = $1 AND admin_id = $2 AND domain_id = $3
           AND id::text = $4 AND expires_at > now() RETURNING code`,
        [promo.sessionHash, adminId, domainId, promo.id],
      );
      if (!grant.rows[0]) throw new AppError(400, "This promo approval expired or was already used. Verify your code again.");
      promoCode = grant.rows[0].code;
    }
    const promoId = await redeemablePromoId(client, promoCode);
    const stripe = promoId ? null : await activeStripe(client, config);
    const stripeMode = stripe?.mode ?? "test";
    if (stripe && expectedStripeMode !== undefined && expectedStripeMode !== stripeMode) {
      throw new AppError(409, "The billing environment changed. Review it before creating the mailbox.");
    }
    const sub = promoId ? null : await client.query<{ quantity: number; status: string; stripe_subscription_id: string | null }>(
      "SELECT quantity, status, stripe_subscription_id FROM subscriptions WHERE admin_id = $1 AND stripe_mode = $2 FOR UPDATE",
      [adminId, stripeMode],
    );
    const seat = sub?.rows[0];
    if (stripe && (!seat?.stripe_subscription_id || (seat.status !== "trialing" && seat.status !== "active"))) {
      throw new AppError(402, "Start your trial in Checkout before creating a mailbox.");
    }
    const address = `${local}@${domain.name}`;
    if ((await client.query("SELECT 1 FROM mailboxes WHERE address = $1 AND status <> 'deleted'", [address])).rowCount) {
      throw new AppError(400, "That address already exists.");
    }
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
          const published = await ensureDomain(config.stalwart, domain.name, openSecret(config.dataKey, domainStore.dkim_private_pem), dkimAlgorithm(domain.dkim_public));
          await client.query("UPDATE domains SET stalwart_id = $2 WHERE id = $1", [domainId, published]);
        }
        stalwartId = await ensureMailbox(config.stalwart, address, password, MAILBOX_QUOTA_BYTES, senderName);
      } catch (error) {
        mailError(error);
      }
    }
    const inserted = await client.query<MailboxView>(
      `INSERT INTO mailboxes (admin_id, domain_id, address, local_part, disk_quota_bytes, status, stalwart_id, sender_name, native_sender_name_synced, promo_code_id, stripe_mode)
       VALUES ($1, $2, $3, $4, $5, 'active', $6, $7, $8, $9, $10)
       RETURNING id, address, sender_name, status, api_access, disk_quota_bytes::text, promo_code_id IS NOT NULL AS promo_applied`,
      [adminId, domainId, address, local, MAILBOX_QUOTA_BYTES, stalwartId, senderName || null, stalwartId !== null, promoId, promoId ? null : stripeMode],
    );
    if (!config.stalwart) {
      await client.query(
        `INSERT INTO directory_accounts (address, password_hash, quota_bytes) VALUES ($1, $2, $3)`,
        [address, await hashPassword(password), MAILBOX_QUOTA_BYTES],
      );
    }
    if (promoId) {
      await audit(client, adminId, "promo.redeem", promoId, inserted.rows[0]!.id);
    } else if (stripe && seat?.stripe_subscription_id) {
      const live = await client.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM mailboxes WHERE admin_id = $1 AND status = 'active' AND promo_code_id IS NULL AND stripe_mode = $2",
        [adminId, stripeMode],
      );
      const next = live.rows[0]?.n ?? 1;
      if (next > seat.quantity) {
        await changeSeatQuantity(stripe, seat.stripe_subscription_id, next);
        await client.query("UPDATE subscriptions SET quantity = $2, updated_at = now() WHERE admin_id = $1 AND stripe_mode = $3", [adminId, next, stripeMode]);
      }
    } else if (!seat) {
      await client.query(
        `INSERT INTO subscriptions (admin_id, quantity, status, trial_ends_at)
         VALUES ($1, 1, 'trialing', now() + ($2 || ' days')::interval)`,
        [adminId, String(TRIAL_DAYS)],
      );
    } else {
      await client.query("UPDATE subscriptions SET quantity = quantity + 1, updated_at = now() WHERE admin_id = $1 AND stripe_mode = $2", [adminId, stripeMode]);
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

export async function mailboxApiKeys(db: Db, mailboxId: string) {
  const result = await db.query<{
    api_access: string; id: string | null; description: string; created_at: Date; creator: string;
  }>(
    `SELECT m.api_access, k.id, COALESCE(k.description, k.prefix || '…') AS description, k.created_at, k.creator
     FROM mailboxes m LEFT JOIN api_keys k ON k.mailbox_id = m.id AND k.revoked_at IS NULL
     WHERE m.id = $1 AND m.status = 'active' ORDER BY k.created_at DESC`,
    [mailboxId],
  );
  if (!result.rows.length) throw new AppError(404, "That mailbox does not exist.");
  return {
    locked: result.rows[0]!.api_access === "locked",
    keys: result.rows.flatMap(({ id, description, created_at, creator }) =>
      id ? [{ id, description, createdAt: created_at, creator }] : []),
  };
}

// Take the mailbox row lock before changing keys so an admin lock cannot miss a concurrent creation.
async function keyTransaction<T>(pool: pg.Pool, run: (db: pg.PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const result = await run(db);
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
}

type KeyOwner = { adminId: string; mailboxId?: never } | { mailboxId: string; adminId?: never };

export async function createApiKey(pool: pg.Pool, owner: KeyOwner, mailboxId: string, description?: string) {
  const name = description?.trim();
  if (description !== undefined && (!name || name.length > 200 || /[\u0000-\u001f\u007f]/.test(name))) {
    throw new AppError(400, "Enter a key name of 1 to 200 characters.");
  }
  return keyTransaction(pool, (db) => insertApiKey(db, owner, mailboxId, name));
}

async function insertApiKey(db: pg.PoolClient, owner: KeyOwner, mailboxId: string, name?: string) {
  const mailbox = await db.query<{ id: string; admin_id: string; api_access: string; address: string }>(
    "SELECT id, admin_id, api_access, address FROM mailboxes WHERE id = $1 AND status = 'active' FOR UPDATE",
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
    `INSERT INTO api_keys (mailbox_id, creator, secret_hash, prefix, admin_id, description) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [row.id, creator, sha256(secret), prefix, row.admin_id, name ?? null],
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

export async function setApiAccess(pool: pg.Pool, adminId: string, mailboxId: string, access: "allowed" | "locked"): Promise<void> {
  await keyTransaction(pool, async (db) => {
    const updated = await db.query("UPDATE mailboxes SET api_access = $3 WHERE id = $1 AND admin_id = $2 AND status = 'active'", [
      mailboxId, adminId, access,
    ]);
    if (updated.rowCount !== 1) throw new AppError(404, "That mailbox does not exist.");
    if (access === "locked") {
      await db.query("UPDATE api_keys SET revoked_at = now() WHERE mailbox_id = $1 AND revoked_at IS NULL", [mailboxId]);
    }
    await audit(db, adminId, "mailbox.api_access", mailboxId, access);
  });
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
  if (!row || (config.stalwart && !row.stalwart_id)) throw new AppError(401, "The address or password is wrong.");
  if (row.stalwart_id) {
    if (!config.stalwart) throw new AppError(503, "Mailbox sign-in is temporarily unavailable.");
    let ok = false;
    try {
      ok = await verifyMailboxPassword(config.stalwart, row.address, password, row.stalwart_id);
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
  const missing = await db.query<{ id: string; name: string; dkim_private_pem: string; dkim_public: string }>(
    "SELECT id, name, dkim_private_pem, dkim_public FROM domains WHERE state IN ('verifying', 'verified') AND ownership_verified_at IS NOT NULL AND stalwart_id IS NULL",
  );
  let synced = 0;
  for (const domain of missing.rows) {
    const id = await ensureDomain(config.stalwart, domain.name, openSecret(config.dataKey, domain.dkim_private_pem), dkimAlgorithm(domain.dkim_public));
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
    const found = await client.query<{ address: string; stalwart_id: string | null; promo_code_id: string | null; stripe_mode: StripeMode | null }>(
      "SELECT address, stalwart_id, promo_code_id, stripe_mode FROM mailboxes WHERE id = $1 AND admin_id = $2 AND status <> 'deleted' FOR UPDATE",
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
    if (!row.promo_code_id) {
      const mode = row.stripe_mode ?? "test";
      const seat = await client.query<{ quantity: number; stripe_subscription_id: string | null }>(
        "SELECT quantity, stripe_subscription_id FROM subscriptions WHERE admin_id = $1 AND stripe_mode = $2 FOR UPDATE",
        [adminId, mode],
      );
      const next = Math.max((seat.rows[0]?.quantity ?? 1) - 1, 0);
      if (seat.rows[0]?.stripe_subscription_id) {
        const stripe = stripeProfile(config, mode);
        if (!stripe) throw new AppError(503, "The Stripe environment for this mailbox is unavailable.");
        await changeSeatQuantity(stripe, seat.rows[0].stripe_subscription_id, next);
      }
      await client.query(
        `UPDATE subscriptions
         SET quantity = $2,
             status = CASE WHEN $2 = 0 THEN 'canceled' ELSE status END,
             updated_at = now()
         WHERE admin_id = $1 AND stripe_mode = $3`,
        [adminId, next, mode],
      );
    }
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
  try {
    await releaseBrevoRegistration(db, config, domain.name, domain.id);
  } catch (error) {
    if (error instanceof BrevoFailure) throw new AppError(503, "Domain removal is still in progress. We’ll retry automatically.");
    throw error;
  }
  await db.query("UPDATE domains SET state = 'removed' WHERE id = $1 AND admin_id = $2", [domain.id, adminId]);
  await audit(db, adminId, "domain.remove", domain.id, domain.name);
}

async function releaseBrevoRegistration(db: pg.Pool, config: Config, name: string, removingId?: string): Promise<void> {
  if (config.brevoMode !== "live") return;
  const client = await asSystem(() => db.connect());
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`brevo-domain:${name}`]);
    const result = await client.query<{ managed: boolean }>(
      `SELECT managed FROM brevo_domain_registrations WHERE name = $1
       AND NOT EXISTS (SELECT 1 FROM domains WHERE name = $1 AND state <> 'removed' AND id IS DISTINCT FROM $2::uuid)`,
      [name, removingId ?? null],
    );
    const registration = result.rows[0];
    if (registration) {
      if (registration.managed) {
        if (!config.brevo) throw new BrevoFailure("Brevo is not configured.");
        await deleteSenderDomain(config.brevo.apiKey, name);
      }
      await client.query("DELETE FROM brevo_domain_registrations WHERE name = $1", [name]);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function cleanupBrevoRegistrations(db: pg.Pool, config: Config): Promise<void> {
  if (config.brevoMode !== "live" || !config.brevo) return;
  const orphaned = await db.query<{ name: string }>(
    `SELECT r.name FROM brevo_domain_registrations r WHERE next_cleanup_at <= now()
     AND NOT EXISTS (SELECT 1 FROM domains d WHERE d.name = r.name AND d.state <> 'removed')
     ORDER BY next_cleanup_at LIMIT 5`,
  );
  for (const { name } of orphaned.rows) {
    try {
      await releaseBrevoRegistration(db, config, name);
    } catch {
      await db.query("UPDATE brevo_domain_registrations SET next_cleanup_at = now() + interval '5 minutes' WHERE name = $1", [name]);
      console.error("Brevo registration cleanup will retry", name);
    }
  }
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
    const found = await client.query<{ identity_subject: string | null; has_stripe_billing: boolean }>(
      `SELECT a.identity_subject, EXISTS (SELECT 1 FROM subscriptions s WHERE s.admin_id = a.id
          AND (s.stripe_customer_id IS NOT NULL OR s.stripe_subscription_id IS NOT NULL)) AS has_stripe_billing
       FROM admins a WHERE a.id = $1 FOR UPDATE`, [adminId],
    );
    const row = found.rows[0];
    if (!row) throw new AppError(404, "Account not found.");
    if (row.identity_subject && !config.identity?.serviceAccount) throw new AppError(503, "Google identity deletion is not configured.");
    if (row.has_stripe_billing && !config.stripe && !config.stripeTestCleanupSecretKey) {
      throw new AppError(503, "Stripe account deletion is not configured.");
    }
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
  const pending = await processAccountDeletion(db, config, adminId);
  if (pending) throw new AppError(503, pending);
}

type DeletionStage = "stalwart" | "identity" | "billing" | "brevo" | "database";

function stripeDeletionKey(config: Config, mode: StripeMode): string {
  const key = stripeProfile(config, mode)?.secretKey ?? (mode === "test" ? config.stripeTestCleanupSecretKey : undefined);
  if (key) return key;
  const environment = mode === "test" ? "a Stripe sandbox key" : "the matching Stripe secret key";
  throw new AppError(503, `Account access has been disabled. Cleanup will retry when ${environment} is configured.`);
}

async function processAccountDeletion(db: pg.Pool, config: Config, adminId: string): Promise<string | null> {
  const pending = "Account access has been disabled. Cleanup will retry automatically.";
  const client = await db.connect();
  const lock = `delete-admin:${adminId}`;
  let locked = false;
  let stage: DeletionStage | undefined;
  try {
    locked = (await client.query<{ ready: boolean }>("SELECT pg_try_advisory_lock(hashtext($1)) AS ready", [lock])).rows[0]?.ready ?? false;
    if (!locked) return pending;
    const result = await client.query<{
      stage: DeletionStage; reason: string; identity_subject: string | null;
    }>(
      `SELECT j.stage, j.reason, a.identity_subject
       FROM account_deletions j JOIN admins a ON a.id = j.admin_id WHERE j.admin_id = $1`, [adminId],
    );
    const job = result.rows[0];
    if (!job) return null;
    stage = job.stage;
    const advance = async (nextStage: DeletionStage) => {
      await client.query("UPDATE account_deletions SET stage = $2 WHERE admin_id = $1", [adminId, nextStage]);
      stage = nextStage;
    };
    const domains = await client.query<{ id: string; name: string; stalwart_id: string | null }>(
      "SELECT id, name, stalwart_id FROM domains WHERE admin_id = $1 AND state = 'removing'", [adminId],
    );
    if (stage === "stalwart") {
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
    if (stage === "identity") {
      if (job.identity_subject) {
        if (!config.identity?.serviceAccount) throw new Error("Google identity deletion is unavailable");
        await createIdentityClient(config.identity).deleteUser(job.identity_subject);
      }
      await advance("billing");
    }
    if (stage === "billing") {
      const billing = await client.query<{ stripe_customer_id: string | null; stripe_subscription_id: string | null; stripe_mode: StripeMode }>(
        `SELECT stripe_customer_id, stripe_subscription_id, stripe_mode FROM subscriptions WHERE admin_id = $1
         AND (stripe_customer_id IS NOT NULL OR stripe_subscription_id IS NOT NULL)`, [adminId],
      );
      const profiles = billing.rows.map((row) => ({ ...row, key: stripeDeletionKey(config, row.stripe_mode) }));
      for (const row of profiles) {
        await deleteStripeAccount(row.key, row.stripe_customer_id, row.stripe_subscription_id);
      }
      await advance("brevo");
    }
    if (stage === "brevo") {
      for (const domain of domains.rows) await releaseBrevoRegistration(db, config, domain.name, domain.id);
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
    return null;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    await client.query(
      `UPDATE account_deletions SET attempts = attempts + 1,
       next_attempt_at = now() + LEAST(60, 1 << LEAST(attempts, 6)) * interval '1 minute' WHERE admin_id = $1`, [adminId],
    );
    console.error("Account deletion will retry", { adminId, stage });
    return stage === "billing" && error instanceof AppError ? error.message : pending;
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

export type DashboardAdmin = {
  id: string; email: string; status: string; deleting: boolean; domains: number; mailboxes: number; created_at: Date;
  domain_details: { name: string; mailboxes: { address: string; status: string }[] }[];
};

export async function dashboard(db: Db): Promise<{
  capacity: Awaited<ReturnType<typeof capacity>>;
  circuitOpen: boolean;
  ceiling: number | null;
  webhookSecret: string;
  verifyingDomains: number;
  promoCodes: PromoCodeView[];
  stripeMode: StripeMode | null;
  admins: DashboardAdmin[];
  events: { event_type: string; sender: string | null; created_at: Date }[];
  audit: { actor: string; action: string; object_id: string | null; detail: string; created_at: Date }[];
}> {
  const current = await settings(db);
  const admins = await db.query<DashboardAdmin>(
    `SELECT a.id, a.email, a.status, a.created_at,
            EXISTS (SELECT 1 FROM account_deletions j WHERE j.admin_id = a.id) AS deleting,
            (SELECT count(*)::int FROM domains d WHERE d.admin_id = a.id AND d.state <> 'removed') AS domains,
            (SELECT count(*)::int FROM mailboxes m WHERE m.admin_id = a.id AND m.status = 'active') AS mailboxes,
            COALESCE((
              SELECT jsonb_agg(jsonb_build_object('name', d.name, 'mailboxes', COALESCE((
                SELECT jsonb_agg(jsonb_build_object('address', m.address, 'status', m.status) ORDER BY m.address)
                FROM mailboxes m WHERE m.domain_id = d.id AND m.admin_id = a.id AND m.status <> 'deleted'
              ), '[]'::jsonb)) ORDER BY d.name)
              FROM domains d WHERE d.admin_id = a.id AND d.state <> 'removed'
            ), '[]'::jsonb) AS domain_details
     FROM admins a ORDER BY a.created_at DESC LIMIT 100`,
  );
  const verifying = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM domains WHERE state = 'verifying'");
  const promos = await db.query<PromoCodeView>(
    `SELECT code, starts_on::text, ends_on::text,
       CASE WHEN (now() AT TIME ZONE 'UTC')::date < starts_on THEN 'Scheduled'
            WHEN (now() AT TIME ZONE 'UTC')::date > ends_on THEN 'Expired'
            ELSE 'Active' END AS status
     FROM promo_codes ORDER BY starts_on DESC, code`,
  );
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
    promoCodes: promos.rows,
    stripeMode: current.stripe_mode,
    admins: admins.rows,
    events: events.rows,
    audit: audit.rows,
  };
}

export async function recheckDueDomains(db: pg.Pool, config: Config): Promise<number> {
  // Wait for publication or the first manual check before querying a prepared domain.
  // Otherwise the worker can fill public DNS caches with missing records before setup.
  const due = await db.query<{ id: string; admin_id: string }>(
    `SELECT id, admin_id FROM domains
     WHERE state IN ('verifying', 'verified')
       AND (state = 'verified' OR checked_at IS NOT NULL OR dns_api_published_at IS NOT NULL OR brevo_records = '[]'::jsonb)
       AND (checked_at IS NULL OR checked_at <= now() - CASE
         WHEN state = 'verified' THEN interval '1 day'
         WHEN dns_api_published_at > now() - interval '2 minutes' THEN interval '10 seconds'
         ELSE interval '1 minute'
       END)
     ORDER BY checked_at NULLS FIRST
     LIMIT 20`,
  );
  const concurrency = 4;
  for (let offset = 0; offset < due.rows.length; offset += concurrency) {
    await Promise.all(due.rows.slice(offset, offset + concurrency).map(async (domain) => {
      try {
        await recheckDomain(db, domain.admin_id, domain.id, config);
      } catch (error) {
        console.error("domain recheck failed", error instanceof Error ? error.message : "error");
      }
    }));
  }
  return due.rows.length;
}

export async function reconcileStalwart(db: pg.Pool, config: Config): Promise<number> {
  if (!config.stalwart) return 0;
  const legacy = await db.query<{ id: string; address: string; stalwart_id: string }>(
    `SELECT id, address, stalwart_id FROM mailboxes
     WHERE status = 'active' AND stalwart_id IS NOT NULL AND NOT native_sender_name_synced
     ORDER BY id LIMIT 25`,
  );
  for (const mailbox of legacy.rows) {
    try {
      await replaceDefaultSenderName(config.stalwart, mailbox.stalwart_id, mailbox.address);
      await db.query("UPDATE mailboxes SET native_sender_name_synced = true WHERE id = $1", [mailbox.id]);
    } catch {
      console.error("Could not update the default sender name for mailbox", mailbox.id);
    }
  }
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
