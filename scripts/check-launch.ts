import { loadConfig } from "../src/config.js";
import { createPool } from "../src/db.js";
import { launchProviders } from "../src/launch.js";
import { activeStripe } from "../src/service.js";

const config = loadConfig();
const db = createPool(config.databaseUrl);
try {
  const stripe = await activeStripe(db, config);
  const provider = await launchProviders(config, stripe);
  const { rows } = await db.query<{ brevo_daily_ceiling: number | null; circuit_open: boolean }>(
    "SELECT brevo_daily_ceiling, circuit_open FROM platform_settings WHERE id = 1",
  );
  const settings = rows[0];
  const checks = {
    [stripe?.mode === "live" ? "liveStripePriceAndWebhook" : "testStripePriceAndWebhook"]: provider.stripe,
    authenticatedStalwartRelay: provider.stalwart,
    liveBrevoRelay: config.brevoMode === "live" && provider.brevo,
    googleIdentityDeletionCredential: Boolean(config.identity?.serviceAccount),
    https: config.publicOrigin.startsWith("https:"),
    developmentSimulationDisabled: !config.devTools,
    quotaAndCircuit: Boolean(settings && !settings.circuit_open && (settings.brevo_daily_ceiling ?? 0) > 0),
  };
  for (const [check, result] of Object.entries(checks)) console.log(check + " " + (result ? "pass" : "blocked"));
  process.exitCode = Object.values(checks).every(Boolean) ? 0 : 1;
} finally {
  await db.end();
}
