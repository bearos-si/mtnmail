import { verifyBrevoRelay } from "./brevo.js";
import { stripeWebhookPath, type Config, type StripeConfig } from "./config.js";
import { jmap } from "./stalwart.js";

const stripeEvents = [
  "checkout.session.completed", "customer.subscription.created", "customer.subscription.updated",
  "customer.subscription.deleted", "invoice.paid", "invoice.payment_failed",
];

export async function stripeReady(config: Config, stripe: StripeConfig | null): Promise<boolean> {
  if (!stripe) return false;
  const mode = stripe.mode ?? "test";
  const live = mode === "live";
  const request = async (path: string) => {
    const response = await fetch("https://api.stripe.com" + path, {
      headers: { authorization: "Bearer " + stripe.secretKey }, signal: AbortSignal.timeout(8000), redirect: "error",
    });
    return response.ok ? await response.json() : null;
  };
  const [price, hooks] = await Promise.all([
    request("/v1/prices/" + encodeURIComponent(stripe.priceId)),
    request("/v1/webhook_endpoints?limit=100"),
  ]);
  const target = Array.isArray(hooks?.data)
    ? hooks.data.find((item: { url: string; status: string; livemode: boolean }) =>
      item.url === config.publicOrigin + stripeWebhookPath(config, mode) && item.status === "enabled" && item.livemode === live)
    : null;
  return price?.livemode === live && price.active === true && price.currency === "usd" && price.unit_amount === 100
    && price.recurring?.interval === "month" && price.recurring?.interval_count === 1
    && Array.isArray(target?.enabled_events)
    && (target.enabled_events.includes("*") || stripeEvents.every((event) => target.enabled_events.includes(event)));
}

async function relayReady(config: Config): Promise<boolean> {
  if (!config.stalwart || !config.gateSecret) return false;
  const routes = await jmap(config.stalwart, [["x:MtaRoute/get", {}, "routes"]]);
  const rows = Array.isArray(routes.routes?.list) ? routes.routes.list : [];
  return rows.some((route) => route.name === "mtnmail-gate" && (route.host ?? route.address) === config.gateHost
    && route.port === config.gatePort && (
      (route.auth?.["@type"] === "Basic" && route.auth.username === "mtnmail-gate")
      || (route.authUsername === "mtnmail-gate" && Boolean(route.authSecret?.["@type"]) && route.authSecret["@type"] !== "None")
    ));
}

export async function launchProviders(config: Config, profile: StripeConfig | null = config.stripe): Promise<{ stripe: boolean; stalwart: boolean; brevo: boolean }> {
  const [stripe, stalwart, brevo] = await Promise.allSettled([
    stripeReady(config, profile),
    relayReady(config),
    config.brevo ? verifyBrevoRelay(config.brevo) : false,
  ]);
  const passed = (result: PromiseSettledResult<boolean>) => result.status === "fulfilled" && result.value;
  return { stripe: passed(stripe), stalwart: passed(stalwart), brevo: passed(brevo) };
}
