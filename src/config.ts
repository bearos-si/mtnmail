import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { resolve } from "node:path";

export type StalwartConfig = {
  url: string;
  adminUser: string;
  adminPassword: string;
  passwordPolicy?: StalwartPasswordPolicy;
};

export type StalwartPasswordPolicy = {
  minBytes: number;
  maxBytes: number;
  minStrength: number;
};

export type BrevoConfig = {
  accountEmail: string;
  apiKey: string;
  smtpLogin: string;
  smtpKey: string;
};

export type IdentityServiceAccount = {
  clientEmail: string;
  privateKey: string;
  tokenUri: string;
};

export type IdentityConfig = {
  projectId: string;
  apiKey: string;
  googleClientId: string;
  origins: string[];
  serviceAccount: IdentityServiceAccount | null;
};

export type StripeMode = "test" | "live";

export type StripeConfig = {
  secretKey: string;
  publishableKey?: string;
  webhookSecret: string;
  priceId: string;
  mode?: StripeMode;
};

export type Config = {
  databaseUrl: string;
  platformDomain: string;
  publicOrigin: string;
  googleAnalyticsId?: string;
  dnsEgressIp?: string;
  devTools: boolean;
  publicSignup?: boolean;
  testSignupOrigin?: string;
  brevoMode: "fake" | "live";
  brevo: BrevoConfig | null;
  port: number;
  superadminPort: number;
  superadminPassword: string;
  host: string;
  stalwart: StalwartConfig | null;
  gatePort: number;
  gateHost: string;
  gateSecret?: string;
  identity: IdentityConfig | null;
  stripe: StripeConfig | null;
  stripeSandbox?: StripeConfig | null;
  stripeTestCleanupSecretKey?: string;
  dataKey: Buffer;
};

function loadEnvFile(): void {
  if (process.env.MTNMAIL_DATABASE_URL) return;
  try {
    const text = readFileSync(resolve(process.cwd(), ".env"), "utf8");
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq < 1) continue;
      const key = trimmed.slice(0, eq);
      if (process.env[key] === undefined) process.env[key] = trimmed.slice(eq + 1);
    }
  } catch {
    // Tests and production set the environment themselves.
  }
}

export function loadConfig(): Config {
  loadEnvFile();
  const databaseUrl = process.env.MTNMAIL_DATABASE_URL ?? "";
  if (!databaseUrl) throw new Error("MTNMAIL_DATABASE_URL is required.");
  const brevoMode = process.env.MTNMAIL_BREVO_MODE === "live" ? "live" : "fake";
  const apiKey = process.env.MTNMAIL_BREVO_API_KEY ?? "";
  const smtpLogin = process.env.MTNMAIL_BREVO_SMTP_LOGIN ?? "";
  const smtpKey = process.env.MTNMAIL_BREVO_SMTP_KEY ?? "";
  const brevo = apiKey && smtpLogin && smtpKey
    ? { accountEmail: process.env.MTNMAIL_BREVO_ACCOUNT ?? "", apiKey, smtpLogin, smtpKey }
    : null;
  if (brevoMode === "live" && !brevo) {
    throw new Error("Live Brevo mode needs MTNMAIL_BREVO_API_KEY, MTNMAIL_BREVO_SMTP_LOGIN, and MTNMAIL_BREVO_SMTP_KEY.");
  }
  const superadminPassword = process.env.MTNMAIL_SUPERADMIN_PASSWORD ?? "";
  if (superadminPassword.length < 8) {
    throw new Error("MTNMAIL_SUPERADMIN_PASSWORD must be at least 8 characters.");
  }
  const stalwartUrl = process.env.MTNMAIL_STALWART_URL?.replace(/\/$/, "") ?? "";
  const stalwartUser = process.env.MTNMAIL_STALWART_ADMIN ?? "";
  const stalwartPassword = process.env.MTNMAIL_STALWART_PASSWORD ?? "";
  const stalwart = stalwartUrl
    ? { url: stalwartUrl, adminUser: stalwartUser, adminPassword: stalwartPassword }
    : null;
  if (stalwart && (!stalwart.adminUser || stalwart.adminPassword.length < 8)) {
    throw new Error("MTNMAIL_STALWART_ADMIN and MTNMAIL_STALWART_PASSWORD are required when MTNMAIL_STALWART_URL is set.");
  }
  const platformDomain = (process.env.MTNMAIL_PLATFORM_DOMAIN ?? "mtnmail.test").toLowerCase();
  const publicOrigin = (process.env.MTNMAIL_PUBLIC_ORIGIN ?? `https://app.${platformDomain}`).replace(/\/$/, "");
  const googleAnalyticsId = process.env.MTNMAIL_GOOGLE_ANALYTICS_ID?.trim() || undefined;
  if (googleAnalyticsId && !/^G-[A-Z0-9]{4,20}$/.test(googleAnalyticsId)) {
    throw new Error("MTNMAIL_GOOGLE_ANALYTICS_ID must be a GA4 Measurement ID starting with G-.");
  }
  const dnsEgressIp = process.env.MTNMAIL_DNS_EGRESS_IP?.trim() || undefined;
  if (dnsEgressIp && !isIP(dnsEgressIp)) throw new Error("MTNMAIL_DNS_EGRESS_IP must be an IP address.");
  const gateSecret = process.env.MTNMAIL_GATE_SECRET || undefined;
  if (gateSecret && !/^[A-Za-z0-9_-]{32,128}$/.test(gateSecret)) throw new Error("MTNMAIL_GATE_SECRET must be a random base64url string of at least 32 characters.");
  const stripeTestCleanupSecretKey = process.env.MTNMAIL_STRIPE_TEST_CLEANUP_SECRET_KEY?.trim() || undefined;
  if (stripeTestCleanupSecretKey && !/^(sk|rk)_test_[A-Za-z0-9_]+$/.test(stripeTestCleanupSecretKey)) {
    throw new Error("MTNMAIL_STRIPE_TEST_CLEANUP_SECRET_KEY must be a Stripe sandbox secret key.");
  }
  return {
    databaseUrl,
    platformDomain,
    publicOrigin,
    googleAnalyticsId,
    dnsEgressIp,
    devTools: process.env.MTNMAIL_DEV_TOOLS === "1",
    publicSignup: process.env.MTNMAIL_PUBLIC_SIGNUP === undefined ? undefined : process.env.MTNMAIL_PUBLIC_SIGNUP === "1",
    testSignupOrigin: process.env.MTNMAIL_TEST_SIGNUP_ORIGIN,
    brevoMode,
    brevo,
    port: Number(process.env.MTNMAIL_PORT ?? 8091),
    superadminPort: Number(process.env.MTNMAIL_SUPERADMIN_PORT ?? 9090),
    superadminPassword,
    host: process.env.MTNMAIL_HOST ?? "127.0.0.1",
    stalwart,
    gatePort: Number(process.env.MTNMAIL_GATE_PORT ?? 2526),
    gateHost: process.env.MTNMAIL_GATE_HOST ?? "127.0.0.1",
    gateSecret,
    identity: readIdentity(),
    stripe: readStripe(),
    stripeSandbox: readStripeSandbox(),
    stripeTestCleanupSecretKey,
    dataKey: readDataKey(),
  };
}

export function sandboxSignupAllowed(config: Config): boolean {
  return config.publicOrigin.startsWith("https:") && config.testSignupOrigin === config.publicOrigin;
}

export function stripeProfile(config: Config, mode: StripeMode | null): StripeConfig | null {
  if (config.stripe && mode === (config.stripe.mode ?? "test")) return config.stripe;
  return mode === "test" ? config.stripeSandbox ?? null : null;
}

export function stripeWebhookPath(config: Config, mode: StripeMode): string {
  return mode === "test" && config.stripeSandbox ? "/webhooks/stripe/sandbox" : "/webhooks/stripe";
}

function readIdentity(): IdentityConfig | null {
  const names = ["MTNMAIL_IDENTITY_PROJECT_ID", "MTNMAIL_IDENTITY_API_KEY", "MTNMAIL_GOOGLE_CLIENT_ID", "MTNMAIL_AUTH_ORIGINS"] as const;
  if (!names.some((name) => process.env[name])) return null;
  const missing = names.filter((name) => !process.env[name]);
  if (missing.length) throw new Error("Missing configuration: " + missing.join(", "));
  const projectId = process.env.MTNMAIL_IDENTITY_PROJECT_ID!;
  const apiKey = process.env.MTNMAIL_IDENTITY_API_KEY!;
  const googleClientId = process.env.MTNMAIL_GOOGLE_CLIENT_ID!;
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId)) throw new Error("MTNMAIL_IDENTITY_PROJECT_ID is invalid.");
  if (!/^[A-Za-z0-9_-]{20,200}$/.test(apiKey)) throw new Error("MTNMAIL_IDENTITY_API_KEY is invalid.");
  if (!/^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(googleClientId)) throw new Error("MTNMAIL_GOOGLE_CLIENT_ID is invalid.");
  const origins = process.env.MTNMAIL_AUTH_ORIGINS!.split(",").map((value) => value.trim());
  for (const origin of origins) {
    const url = new URL(origin);
    if (url.origin !== origin || url.protocol !== "https:") throw new Error("MTNMAIL_AUTH_ORIGINS must be HTTPS origins.");
  }
  return { projectId, apiKey, googleClientId, origins, serviceAccount: readIdentityServiceAccount() };
}

function readIdentityServiceAccount(): IdentityServiceAccount | null {
  const json = process.env.MTNMAIL_IDENTITY_SERVICE_ACCOUNT_JSON ?? "";
  const file = process.env.MTNMAIL_IDENTITY_SERVICE_ACCOUNT_FILE ?? "";
  if (!json && !file) return null;
  if (json && file) throw new Error("Set only one of MTNMAIL_IDENTITY_SERVICE_ACCOUNT_JSON or MTNMAIL_IDENTITY_SERVICE_ACCOUNT_FILE.");
  const raw = json || readFileSync(resolve(process.cwd(), file), "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("MTNMAIL_IDENTITY_SERVICE_ACCOUNT_JSON is not valid JSON.");
  }
  if (!parsed || typeof parsed !== "object") throw new Error("MTNMAIL_IDENTITY_SERVICE_ACCOUNT_JSON is invalid.");
  const record = parsed as Record<string, unknown>;
  const clientEmail = typeof record.client_email === "string" ? record.client_email : "";
  const privateKey = typeof record.private_key === "string" ? record.private_key : "";
  const tokenUri = typeof record.token_uri === "string" && record.token_uri ? record.token_uri : "https://oauth2.googleapis.com/token";
  if (!clientEmail.includes("@") || !privateKey.includes("PRIVATE KEY")) {
    throw new Error("MTNMAIL_IDENTITY_SERVICE_ACCOUNT_JSON is missing client_email or private_key.");
  }
  if (!tokenUri.startsWith("https://")) throw new Error("MTNMAIL_IDENTITY_SERVICE_ACCOUNT_JSON has an invalid token_uri.");
  return { clientEmail, privateKey, tokenUri };
}

function readStripe(): StripeConfig | null {
  const names = ["MTNMAIL_STRIPE_SECRET_KEY", "MTNMAIL_STRIPE_PUBLISHABLE_KEY", "MTNMAIL_STRIPE_PRICE_ID", "MTNMAIL_STRIPE_WEBHOOK_SECRET"] as const;
  if (!names.some((name) => process.env[name])) return null;
  const missing = names.filter((name) => !process.env[name]);
  if (missing.length) throw new Error("Missing configuration: " + missing.join(", "));
  const secretKey = process.env.MTNMAIL_STRIPE_SECRET_KEY!;
  const publishableKey = process.env.MTNMAIL_STRIPE_PUBLISHABLE_KEY!;
  const priceId = process.env.MTNMAIL_STRIPE_PRICE_ID!;
  const webhookSecret = process.env.MTNMAIL_STRIPE_WEBHOOK_SECRET!;
  const mode = process.env.MTNMAIL_STRIPE_MODE ?? "test";
  if (mode !== "test" && mode !== "live") throw new Error("MTNMAIL_STRIPE_MODE must be test or live.");
  if (!secretKey.startsWith(`sk_${mode}_`) || !publishableKey.startsWith(`pk_${mode}_`)) throw new Error("Stripe keys must match MTNMAIL_STRIPE_MODE.");
  if (!priceId.startsWith("price_") || !webhookSecret.startsWith("whsec_")) throw new Error("Invalid Stripe price or webhook secret.");
  return { secretKey, publishableKey, priceId, webhookSecret, mode };
}

function readStripeSandbox(): StripeConfig | null {
  const secretKey = process.env.MTNMAIL_STRIPE_TEST_SECRET_KEY?.trim();
  const priceId = process.env.MTNMAIL_STRIPE_TEST_PRICE_ID?.trim();
  const webhookSecret = process.env.MTNMAIL_STRIPE_TEST_WEBHOOK_SECRET?.trim();
  if (!secretKey && !priceId && !webhookSecret) return null;
  if (!secretKey || !/^(sk|rk)_test_[A-Za-z0-9_]+$/.test(secretKey) || !priceId?.startsWith("price_") || !webhookSecret?.startsWith("whsec_")) {
    throw new Error("Configure a sandbox secret key, price, and webhook secret together.");
  }
  if (process.env.MTNMAIL_STRIPE_MODE !== "live") throw new Error("Configure live Stripe as the default when adding a sandbox profile.");
  if (webhookSecret === process.env.MTNMAIL_STRIPE_WEBHOOK_SECRET) throw new Error("Stripe environments require different webhook secrets.");
  return { secretKey, priceId, webhookSecret, mode: "test" };
}

function readDataKey(): Buffer {
  const fromEnv = process.env.MTNMAIL_DATA_KEY ?? "";
  if (/^[0-9a-f]{64}$/i.test(fromEnv)) return Buffer.from(fromEnv, "hex");
  const path = resolve(process.cwd(), "var/data.key");
  try {
    const stored = readFileSync(path);
    if (stored.length === 32) return stored;
  } catch {
    // Created below on first boot. The key stays out of the database.
  }
  mkdirSync(resolve(process.cwd(), "var"), { recursive: true });
  const key = randomBytes(32);
  writeFileSync(path, key, { mode: 0o600 });
  return key;
}

export const GIB = 1024 * 1024 * 1024;
export const MAILBOX_QUOTA_BYTES = GIB;
export const MAX_DOMAINS = 5;
export const MAX_MAILBOXES_PER_DOMAIN = 20;
export const EXTERNAL_PER_DAY = 5;
export const EXTERNAL_PER_WEEK = 30;
export const MAX_RECIPIENTS = 5;
export const INTERNAL_PER_DAY = 100;
export const MESSAGE_BYTES = 25 * 1024 * 1024;
export const TRIAL_DAYS = 3;
export const DISK_BYTES_DEFAULT = 300 * GIB;
export const IDENTICAL_BODY_HOLD = 5;
