import { loadConfig } from "../src/config.js";
import { jmap } from "../src/stalwart.js";

const config = loadConfig();
const rsvpUrl = new URL("/calendar/rsvp", config.publicOrigin);
if (!config.stalwart || rsvpUrl.protocol !== "https:") {
  throw new Error("Configure Stalwart and an HTTPS MTNMail public origin first.");
}

const updated = await jmap(config.stalwart, [["x:CalendarScheduling/set", {
  update: { singleton: { httpRsvpUrl: rsvpUrl.href } },
}, "calendar"]]);
if (!Object.hasOwn(updated.calendar?.updated ?? {}, "singleton")) throw new Error("Stalwart refused the calendar URL.");

const reloaded = await jmap(config.stalwart, [["x:Action/set", {
  create: { reload: { "@type": "ReloadSettings" } },
}, "reload"]]);
if (!Object.hasOwn(reloaded.reload?.created ?? {}, "reload")) throw new Error("Stalwart could not reload the calendar settings.");
console.log(`Calendar invitations use ${rsvpUrl.href}`);
