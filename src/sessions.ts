import { scoped, setCustomerScope, type Db } from "./db.js";
import { randomToken, sha256 } from "./crypto.js";

export type SessionKind = "admin" | "mailbox" | "superadmin";

export type Session = {
  kind: SessionKind;
  adminId: string | null;
  mailboxId: string | null;
  csrf: string;
};

export function publicCookie(origin: string) {
  return { httpOnly: true, sameSite: "lax" as const, path: "/", secure: origin.startsWith("https:") };
}

export async function throttleLogin(db: Db, ip: string, identifier: string, route: string): Promise<boolean> {
  const value = identifier.trim().toLowerCase().slice(0, 254);
  const target = route === "/mail/login" ? "mail" : route === "superadmin" ? "operator" : route === "promo" ? "promo" : "account";
  const ipBucket = sha256(route === "promo" ? `promo:ip:${ip}` : `ip:${ip}`);
  const buckets = value
    ? [ipBucket, sha256(`principal:${target}:${value}`)]
    : [ipBucket];
  const result = await db.query<{ bucket: string; attempts: number }>(
    `INSERT INTO login_limits (bucket, window_at, attempts)
     SELECT bucket, date_trunc('minute', NOW()), 1 FROM unnest($1::text[]) bucket ORDER BY bucket
     ON CONFLICT (bucket, window_at) DO UPDATE SET attempts = login_limits.attempts + 1
     RETURNING bucket, attempts`,
    [buckets],
  );
  return result.rows.every((row) => row.attempts <= (row.bucket === buckets[0] ? 60 : 12));
}

export async function openSession(
  db: Db,
  kind: SessionKind,
  ids: { adminId?: string; mailboxId?: string },
): Promise<{ token: string; csrf: string }> {
  const token = randomToken();
  const csrf = randomToken(16);
  await db.query(
    `INSERT INTO sessions (token_hash, kind, admin_id, mailbox_id, csrf, expires_at)
     VALUES ($1, $2, $3, $4, $5, now() + interval '12 hours')`,
    [sha256(token), kind, ids.adminId ?? null, ids.mailboxId ?? null, csrf],
  );
  return { token, csrf };
}

export async function readSession(db: Db, kind: SessionKind, token: string | undefined): Promise<Session | null> {
  if (!token) return null;
  const found = await db.query<{ admin_id: string | null; mailbox_id: string | null; csrf: string }>(
    `SELECT s.admin_id, s.mailbox_id, s.csrf FROM sessions s
     LEFT JOIN admins a ON a.id = s.admin_id
     WHERE s.token_hash = $1 AND s.kind = $2 AND s.expires_at > now()
       AND (s.kind <> 'admin' OR a.status <> 'disabled')`,
    [sha256(token), kind],
  );
  const row = found.rows[0];
  if (!row) return null;
  if (kind === "mailbox" && row.mailbox_id) {
    const valid = await scoped({ mailbox: row.mailbox_id }, () => db.query("SELECT 1 FROM mailboxes WHERE id = $1 AND status = 'active'", [row.mailbox_id]));
    if (!valid.rowCount) return null;
    setCustomerScope({ mailbox: row.mailbox_id });
  } else if (kind === "admin" && row.admin_id) {
    setCustomerScope({ admin: row.admin_id });
  }
  return { kind, adminId: row.admin_id, mailboxId: row.mailbox_id, csrf: row.csrf };
}

export async function closeSession(db: Db, token: string | undefined): Promise<void> {
  if (!token) return;
  await db.query("DELETE FROM sessions WHERE token_hash = $1", [sha256(token)]);
}

export function assertCsrf(session: Session, sent: unknown): void {
  if (typeof sent !== "string" || sent !== session.csrf) {
    throw new Error("csrf");
  }
}
