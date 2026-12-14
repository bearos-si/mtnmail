import { loadConfig } from "../src/config.js";
import { jmap } from "../src/stalwart.js";

const config = loadConfig();
if (!config.stalwart || !config.gateSecret) throw new Error("Stalwart and MTNMAIL_GATE_SECRET must be configured.");

try {
  const result = await jmap(config.stalwart, [["x:MtaRoute/get", {}, "routes"]]);
  const routes = Array.isArray(result.routes?.list) ? result.routes.list : [];
  const route = routes.find((item) => item?.name === "mtnmail-gate");
  if (typeof route?.id !== "string") throw new Error("Relay is missing.");
  const secret = { "@type": "Value", secret: config.gateSecret };
  const credentials = Object.hasOwn(route, "address")
    ? { authUsername: "mtnmail-gate", authSecret: secret }
    : { auth: { "@type": "Basic", username: "mtnmail-gate", secret } };
  const updated = await jmap(config.stalwart, [["x:MtaRoute/set", { update: {
    [route.id]: {
      ...credentials,
      allowInvalidCerts: false,
    },
  } }, "route"]]);
  if (!Object.hasOwn(updated.route?.updated ?? {}, route.id)) throw new Error("Relay update was refused.");
  const reloaded = await jmap(config.stalwart, [["x:Action/set", { create: { reload: { "@type": "ReloadSettings" } } }, "reload"]]);
  const created = reloaded.reload?.created;
  if (!created || !Object.hasOwn(created, "reload")) throw new Error("Relay reload was refused.");
  console.log("Stalwart relay authentication is configured.");
} catch {
  console.error("Could not set and reload Stalwart relay authentication.");
  process.exitCode = 1;
}
