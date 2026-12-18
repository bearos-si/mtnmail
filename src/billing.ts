import type pg from "pg";
import { TRIAL_DAYS, type StripeConfig, type StripeMode } from "./config.js";
import { stripeSignatureMatches } from "./crypto.js";

export class BillingError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

type StripeObject = Record<string, unknown>;

export type Subscription = {
  status: string;
  trial_ends_at: Date | null;
  stripe_subscription_id: string | null;
  stripe_mode: "test" | "live";
};

export async function readSubscription(db: pg.Pool, adminId: string, mode: StripeMode): Promise<Subscription | null> {
  const result = await db.query<Subscription>(
    "SELECT status, trial_ends_at, stripe_subscription_id, stripe_mode FROM subscriptions WHERE admin_id = $1 AND stripe_mode = $2",
    [adminId, mode],
  );
  return result.rows[0] ?? null;
}

export function hasActiveSubscription(subscription: Subscription | null, mode: "test" | "live" = "test"): boolean {
  return Boolean(subscription?.stripe_mode === mode && subscription.stripe_subscription_id && (subscription.status === "trialing" || subscription.status === "active"));
}

async function stripe(secret: string, method: string, path: string, params?: URLSearchParams, options: { allowMissing?: boolean; idempotencyKey?: string } = {}): Promise<StripeObject> {
  let response: Response;
  try {
    response = await fetch(`https://api.stripe.com${path}`, {
      method,
      headers: {
        authorization: `Bearer ${secret}`,
        ...(options.idempotencyKey ? { "idempotency-key": options.idempotencyKey } : {}),
        ...(params ? { "content-type": "application/x-www-form-urlencoded" } : {}),
      },
      body: params,
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    throw new BillingError(503, "Billing is temporarily unavailable.");
  }
  const body = (await response.json()) as StripeObject;
  if (!response.ok) {
    if (options.allowMissing && response.status === 404) return {};
    throw new BillingError(502, "Stripe did not accept the billing request.");
  }
  return body;
}

export async function startCheckout(db: pg.Pool, stripeConfig: StripeConfig, origin: string, adminId: string, email: string, returnPath = "/users"): Promise<string> {
  const existing = await db.query<{ stripe_customer_id: string | null; trial_ends_at: Date | null; status: string }>(
    "SELECT stripe_customer_id, trial_ends_at, status FROM subscriptions WHERE admin_id = $1 AND stripe_mode = $2",
    [adminId, stripeConfig.mode ?? "test"],
  );
  const row = existing.rows[0];
  if (row && row.status !== "canceled" && row.stripe_customer_id) {
    throw new BillingError(409, "This account already has a subscription. New addresses update its quantity.");
  }
  const attempt = await db.query<{ attempt_id: string; return_path: string; branded_checkout: boolean }>(
    `INSERT INTO stripe_checkout_attempts (admin_id, return_path, expires_at, stripe_mode, branded_checkout)
     VALUES ($1, $2, now() + interval '25 hours', $3, true)
     ON CONFLICT (admin_id, stripe_mode) DO UPDATE SET
       attempt_id = CASE WHEN stripe_checkout_attempts.expires_at <= now() THEN gen_random_uuid() ELSE stripe_checkout_attempts.attempt_id END,
       return_path = CASE WHEN stripe_checkout_attempts.expires_at <= now() THEN EXCLUDED.return_path ELSE stripe_checkout_attempts.return_path END,
       expires_at = CASE WHEN stripe_checkout_attempts.expires_at <= now() THEN EXCLUDED.expires_at ELSE stripe_checkout_attempts.expires_at END,
       branded_checkout = stripe_checkout_attempts.branded_checkout OR stripe_checkout_attempts.expires_at <= now()
     RETURNING attempt_id, return_path, branded_checkout`,
    [adminId, returnPath, stripeConfig.mode ?? "test"],
  );
  const current = attempt.rows[0]!;
  const params = new URLSearchParams({
    mode: "subscription",
    "line_items[0][price]": stripeConfig.priceId,
    "line_items[0][quantity]": "1",
    client_reference_id: adminId,
    "metadata[admin_id]": adminId,
    "subscription_data[metadata][admin_id]": adminId,
    success_url: `${origin}${current.return_path}?billing=success`,
    cancel_url: `${origin}${current.return_path}?billing=canceled`,
    payment_method_collection: "always",
  });
  if (current.branded_checkout) params.set("branding_settings[display_name]", "MTNMail");
  if (!row?.trial_ends_at) params.set("subscription_data[trial_period_days]", String(TRIAL_DAYS));
  if (row?.stripe_customer_id) params.set("customer", row.stripe_customer_id);
  else params.set("customer_email", email);
  const session = await stripe(stripeConfig.secretKey, "POST", "/v1/checkout/sessions", params, { idempotencyKey: current.attempt_id });
  if (typeof session.url !== "string") throw new BillingError(502, "Stripe did not return a checkout page.");
  return session.url;
}

export async function changeSeatQuantity(stripeConfig: StripeConfig, subscriptionId: string, quantity: number): Promise<void> {
  if (quantity < 1) {
    await stripe(stripeConfig.secretKey, "DELETE", `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`, undefined, { allowMissing: true });
    return;
  }
  const current = await stripe(stripeConfig.secretKey, "GET", `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`);
  const items = (current.items as { data?: Array<{ id?: string }> } | undefined)?.data ?? [];
  const itemId = items[0]?.id;
  if (!itemId) throw new BillingError(502, "Stripe did not return the subscription item.");
  const params = new URLSearchParams({
    "items[0][id]": itemId,
    "items[0][quantity]": String(quantity),
    proration_behavior: "create_prorations",
  });
  await stripe(stripeConfig.secretKey, "POST", `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`, params);
}

export async function deleteStripeAccount(secret: string, customerId: string | null, subscriptionId: string | null): Promise<void> {
  if (customerId) {
    const path = `/v1/customers/${encodeURIComponent(customerId)}`;
    // Stripe retains a deleted customer marker and cancels subscriptions when it deletes the customer.
    const customer = await stripe(secret, "GET", path);
    if (customer.id !== customerId) throw new BillingError(502, "Stripe returned a different customer.");
    if (customer.deleted === true) return;
    const deleted = await stripe(secret, "DELETE", path);
    if (deleted.id !== customerId || deleted.deleted !== true) throw new BillingError(502, "Stripe did not confirm customer deletion.");
  } else if (subscriptionId) {
    const path = `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`;
    const subscription = await stripe(secret, "GET", path);
    if (subscription.id !== subscriptionId) throw new BillingError(502, "Stripe returned a different subscription.");
    if (subscription.status !== "canceled" && subscription.status !== "incomplete_expired") await stripe(secret, "DELETE", path);
  }
}

export function acceptStripeEvent(secret: string, payload: Buffer, header: string | undefined, mode: "test" | "live" = "test"): StripeObject {
  if (!header || !stripeSignatureMatches(secret, payload.toString("utf8"), header)) {
    throw new BillingError(400, "Invalid Stripe webhook signature.");
  }
  const event = JSON.parse(payload.toString("utf8")) as StripeObject;
  if (event.livemode !== (mode === "live")) throw new BillingError(400, "Stripe mode mismatch.");
  return event;
}

export async function applyStripeEvent(db: pg.Pool, config: StripeConfig, event: StripeObject): Promise<void> {
  const type = stringOf(event.type);
  const eventId = stringOf(event.id);
  if (!eventId || !type) throw new BillingError(400, "Stripe webhook is missing its event id or type.");
  const object = (event.data as { object?: StripeObject } | undefined)?.object ?? {};
  const parent = object.parent as { subscription_details?: { subscription?: string } } | undefined;
  const isSubscription = ["customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted"].includes(type);
  const subscriptionId = isSubscription ? stringOf(object.id)
    : type === "checkout.session.completed" || type === "invoice.paid" || type === "invoice.payment_failed"
      ? stringOf(object.subscription) ?? stringOf(parent?.subscription_details?.subscription)
      : null;
  if (!subscriptionId || !/^sub_[A-Za-z0-9_]+$/.test(subscriptionId)) return;
  if ((await db.query("SELECT 1 FROM stripe_events WHERE id = $1", [eventId])).rowCount) return;

  const client = await db.connect();
  try {
    await client.query("BEGIN");
    // Read the provider's current state after taking the per-subscription lock.
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`stripe:${subscriptionId}`]);
    const inserted = await client.query("INSERT INTO stripe_events(id) VALUES ($1) ON CONFLICT DO NOTHING", [eventId]);
    if (!inserted.rowCount) { await client.query("COMMIT"); return; }
    const current = await stripe(config.secretKey, "GET", `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`, undefined, { allowMissing: type === "customer.subscription.deleted" });
    const subscription = current.id === subscriptionId ? current : type === "customer.subscription.deleted" && !current.id ? object : null;
    if (!subscription || subscription.id !== subscriptionId) throw new BillingError(502, "Stripe returned a different subscription.");
    if (typeof subscription.livemode === "boolean" && subscription.livemode !== (config.mode === "live")) throw new BillingError(400, "Stripe subscription mode mismatch.");
    const existing = await client.query<{ admin_id: string }>("SELECT admin_id FROM subscriptions WHERE stripe_subscription_id = $1", [subscriptionId]);
    const adminId = existing.rows[0]?.admin_id ?? (subscription.metadata as { admin_id?: string } | undefined)?.admin_id;
    const customer = stringOf(subscription.customer);
    const providerStatus = stringOf(subscription.status);
    const items = (subscription.items as { data?: { quantity?: number; price?: { id?: string } }[] } | undefined)?.data ?? [];
    const seats = items.filter((item) => item.price?.id === config.priceId);
    if (!adminId || !/^[a-f0-9-]{36}$/i.test(adminId) || !customer || !providerStatus || !seats.length) {
      await client.query("COMMIT");
      return;
    }
    const status = providerStatus === "trialing" ? "trialing" : providerStatus === "active" ? "active" :
      providerStatus === "past_due" || providerStatus === "unpaid" ? "past_due" : "canceled";
    const quantity = status === "canceled" ? 0 : seats.reduce((sum, item) => sum + (item.quantity ?? 0), 0);
    const trialEnd = typeof subscription.trial_end === "number" ? new Date(subscription.trial_end * 1000) : null;
    await client.query(
      `INSERT INTO subscriptions (admin_id, quantity, status, trial_ends_at, stripe_customer_id, stripe_subscription_id, stripe_mode, past_due_since)
       SELECT id, $2, $3, $4, $5, $6, $7, CASE WHEN $3 = 'past_due' THEN now() ELSE NULL END FROM admins WHERE id = $1 AND status <> 'disabled'
       ON CONFLICT (admin_id, stripe_mode) DO UPDATE SET quantity = EXCLUDED.quantity, status = EXCLUDED.status,
         trial_ends_at = COALESCE(EXCLUDED.trial_ends_at, subscriptions.trial_ends_at),
         stripe_customer_id = EXCLUDED.stripe_customer_id, stripe_subscription_id = EXCLUDED.stripe_subscription_id,
         past_due_since = CASE WHEN EXCLUDED.status = 'past_due' THEN COALESCE(subscriptions.past_due_since, now()) END,
         updated_at = now()
       WHERE subscriptions.stripe_subscription_id = EXCLUDED.stripe_subscription_id
         OR (EXCLUDED.status IN ('trialing', 'active') AND (subscriptions.stripe_subscription_id IS NULL OR subscriptions.status = 'canceled'))`,
      [adminId, quantity, status, trialEnd, customer, subscriptionId, config.mode ?? "test"],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

function stringOf(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}
