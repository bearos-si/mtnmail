import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { Config } from "./config.js";
import * as local from "./mailstore.js";
import { jmap } from "./stalwart.js";

const capabilities = ["urn:ietf:params:jmap:calendars"];
type RemoteEvent = {
  id: string; title?: string; start: string; timeZone?: string; duration?: string; status?: string;
  participants?: Record<string, { calendarAddress?: string }>;
};

function dateInZone(start: string, timeZone?: string): Date {
  if (/Z$|[+-]\d{2}:\d{2}$/.test(start)) return new Date(start);
  const time = new Date(start + "Z").getTime();
  if (!timeZone || !Number.isFinite(time)) return new Date(time);
  const format = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  });
  let adjusted = time;
  for (let i = 0; i < 2; i++) {
    const part = Object.fromEntries(format.formatToParts(adjusted).map(({ type, value }) => [type, Number(value)]));
    const localTime = Date.UTC(part.year!, part.month! - 1, part.day!, part.hour!, part.minute!, part.second!);
    adjusted += time - localTime;
  }
  return new Date(adjusted);
}

function stored(item: RemoteEvent): local.StoredEvent {
  const start = dateInZone(item.start, item.timeZone);
  const [, weeks, days, hours, minutes, seconds] = item.duration?.match(/^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/)?.map((value) => value ?? "0") ?? [];
  const length = (Number(weeks ?? 0) * 604800 + Number(days ?? 0) * 86400 + Number(hours ?? 0) * 3600 + Number(minutes ?? 0) * 60 + Number(seconds ?? 0)) * 1000;
  return { id: `jmap:${item.id}`, title: item.title ?? "Untitled event", starts_at: start, ends_at: new Date(start.getTime() + length), cancelled: item.status === "cancelled" };
}

function eventFields(title: string, startsAt: string, endsAt: string) {
  const start = new Date(startsAt);
  const end = new Date(endsAt);
  if (!title.trim() || !Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || start >= end) {
    throw new Error("Enter a title, a start time, and an end time after the start.");
  }
  return {
    title: title.trim().slice(0, 200), start: start.toISOString().slice(0, 19), timeZone: "Etc/UTC",
    duration: `PT${Math.round((end.getTime() - start.getTime()) / 1000)}S`,
  };
}

export async function mailboxCalendar(db: pg.Pool, config: Config, mailboxId: string, address: string) {
  const server = await local.mailboxServer(db, config, mailboxId);
  const call = async (method: string, args: Record<string, unknown>) => {
    if (!server) throw new Error("No mail server is configured.");
    return (await jmap(server.config, [[method, { accountId: server.accountId, ...args }, "calendar"]], capabilities)).calendar;
  };
  const calendars = async (): Promise<{ id: string; name: string; isDefault?: boolean; myRights?: { mayAddItems?: boolean } }[]> => {
    if (!server) return [{ id: mailboxId, name: address }];
    const result = await call("Calendar/get", { properties: ["id", "name", "isDefault", "myRights"] });
    return Array.isArray(result?.list) ? result.list : [];
  };
  const remoteEvent = async (id: string): Promise<RemoteEvent | null> => {
    const response = await call("CalendarEvent/get", { ids: [id.slice(5)] });
    return Array.isArray(response?.list) ? response.list[0] as RemoteEvent ?? null : null;
  };
  const update = async (id: string, fields: Record<string, unknown>, sendSchedulingMessages = false) => {
    const response = await call("CalendarEvent/set", { update: { [id.slice(5)]: fields }, sendSchedulingMessages });
    return Object.hasOwn(response?.updated ?? {}, id.slice(5));
  };
  return {
    calendars,
    async list() {
      if (!server) return local.listEvents(db, mailboxId);
      const result = await jmap(server.config, [
        ["CalendarEvent/query", { accountId: server.accountId, filter: { after: new Date(Date.now() - 86400_000).toISOString() }, limit: 50 }, "ids"],
        ["CalendarEvent/get", { accountId: server.accountId, "#ids": { resultOf: "ids", name: "CalendarEvent/query", path: "/ids" } }, "events"],
      ], capabilities);
      return (Array.isArray(result.events?.list) ? result.events.list as RemoteEvent[] : [])
        .map(stored).filter((event) => !event.cancelled && Number.isFinite(event.starts_at.getTime()))
        .sort((a, b) => a.starts_at.getTime() - b.starts_at.getTime());
    },
    async get(id: string) {
      if (!server || !id.startsWith("jmap:")) return local.getEvent(db, mailboxId, id);
      const event = await remoteEvent(id);
      return event ? stored(event) : null;
    },
    async create(title: string, startsAt: string, endsAt: string) {
      if (!server) return local.createEvent(db, mailboxId, title, startsAt, endsAt);
      const folders = (await calendars()).filter((folder) => folder.myRights?.mayAddItems !== false);
      const calendar = folders.find((folder) => folder.isDefault) ?? folders[0];
      if (!calendar) throw new Error("There is no writable calendar for this mailbox.");
      const fields = eventFields(title, startsAt, endsAt);
      const response = await call("CalendarEvent/set", { create: { event: {
        "@type": "Event", uid: randomUUID(), calendarIds: { [calendar.id]: true }, ...fields,
      } }, sendSchedulingMessages: false });
      const id = (response?.created as { event?: { id?: string } } | undefined)?.event?.id;
      if (!id) throw new Error("The calendar could not create that event.");
      return stored({ id, ...fields });
    },
    async update(id: string, title: string, startsAt: string, endsAt: string) {
      if (!server || !id.startsWith("jmap:")) return local.updateEvent(db, mailboxId, id, title, startsAt, endsAt);
      return update(id, eventFields(title, startsAt, endsAt));
    },
    async cancel(id: string) {
      if (!server || !id.startsWith("jmap:")) return local.cancelEvent(db, mailboxId, id);
      return update(id, { status: "cancelled" });
    },
    async rsvp(id: string, answer: string) {
      if (!server || !id.startsWith("jmap:")) return local.rsvpEvent(db, mailboxId, id, answer);
      const choices = new Map([["yes", "accepted"], ["no", "declined"], ["maybe", "tentative"]]);
      const status = choices.get(answer.toLowerCase());
      if (!status) throw new Error("Choose yes, no, or maybe.");
      const event = await remoteEvent(id);
      const attendee = Object.entries(event?.participants ?? {}).find(([, item]) => item.calendarAddress?.toLowerCase() === `mailto:${address.toLowerCase()}`);
      if (!attendee) return false;
      const key = attendee[0].replaceAll("~", "~0").replaceAll("/", "~1");
      return update(id, { [`participants/${key}/participationStatus`]: status }, true);
    },
  };
}
