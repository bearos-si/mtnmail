import type { StalwartConfig, StalwartPasswordPolicy } from "./config.js";
import type { DkimAlgorithm } from "./crypto.js";

export class StalwartFailure extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

type MethodResult = Record<string, unknown>;
const MAIL = "urn:ietf:params:jmap:mail";
const SUBMISSION = "urn:ietf:params:jmap:submission";

function basic(user: string, password: string): string {
  return `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
}

function failedSet(result: MethodResult | undefined): string {
  const notCreated = result?.notCreated;
  const notUpdated = result?.notUpdated;
  const notDestroyed = result?.notDestroyed;
  const parts = [notCreated, notUpdated, notDestroyed].filter(
    (part) => part && typeof part === "object" && Object.keys(part).length > 0,
  );
  return parts.length ? JSON.stringify(parts) : "";
}

export async function jmap(config: StalwartConfig, methodCalls: unknown[][], capabilities = ["urn:stalwart:jmap"]): Promise<Record<string, MethodResult>> {
  let response: Response;
  try {
    response = await fetch(`${config.url}/jmap/`, {
      method: "POST",
      headers: {
        authorization: basic(config.adminUser, config.adminPassword),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        using: ["urn:ietf:params:jmap:core", ...capabilities],
        methodCalls,
      }),
      signal: AbortSignal.timeout(20000),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "connection failed";
    throw new StalwartFailure(503, `The mail server is not reachable (${message}).`);
  }
  const text = await response.text();
  let body: { methodResponses?: unknown[] };
  try {
    body = JSON.parse(text) as { methodResponses?: unknown[] };
  } catch {
    throw new StalwartFailure(502, `The mail server returned a response that is not JSON (${response.status}).`);
  }
  if (!response.ok) throw new StalwartFailure(502, `The mail server rejected the request (${response.status}).`);
  const out: Record<string, MethodResult> = {};
  for (const method of body.methodResponses ?? []) {
    if (!Array.isArray(method) || method.length < 3) continue;
    if (method[0] === "error") throw new StalwartFailure(502, `The mail server returned ${JSON.stringify(method[1])}.`);
    const tag = String(method[2]);
    if (!Object.hasOwn(out, tag)) out[tag] = (method[1] ?? {}) as MethodResult;
  }
  return out;
}

function assertSet(result: MethodResult | undefined, kind: string): void {
  const detail = failedSet(result);
  if (detail) throw new StalwartFailure(502, `${kind} was refused by the mail server: ${detail}`);
}

function assertPasswordSet(
  result: MethodResult | undefined, kind: string, operation: "notCreated" | "notUpdated", id: string,
): void {
  const errors = result?.[operation] as Record<string, MethodResult | undefined> | undefined;
  const error = errors?.[id];
  if (error?.type === "invalidProperties" && Array.isArray(error.properties) && error.properties.includes("secret")
    && typeof error.description === "string") {
    if (/^Password is too weak\.(?:\s|$)/.test(error.description)) {
      const reason = /Short keyboard patterns|Straight rows of keys/.test(error.description)
        ? "This keyboard pattern is easy to guess."
        : "This password is too easy to guess.";
      throw new StalwartFailure(400, `${reason} Try four unrelated words separated by spaces, or generate a random password with a password manager.`);
    }
    const length = /^Password must be (at least|at most) (\d+) characters long\.$/.exec(error.description);
    if (length) {
      const feedback = length[1] === "at most"
        ? "This password is too long. Try a shorter one. Emoji and some letters can take up extra space."
        : `This password is too short. Use at least ${length[2]} characters.`;
      throw new StalwartFailure(400, feedback);
    }
  }
  assertSet(result, kind);
}

export async function readMailboxPasswordPolicy(config: StalwartConfig): Promise<StalwartPasswordPolicy> {
  const { policy } = await jmap(config, [["x:Authentication/get", {
    ids: ["singleton"],
    properties: ["passwordMinLength", "passwordMaxLength", "passwordMinStrength"],
  }, "policy"]]);
  const settings = lists<MethodResult>(policy)[0];
  const minBytes = settings?.passwordMinLength;
  const maxBytes = settings?.passwordMaxLength;
  const minStrength = ["zero", "one", "two", "three", "four"].indexOf(String(settings?.passwordMinStrength));
  if (typeof minBytes !== "number" || !Number.isSafeInteger(minBytes) || minBytes < 0
    || typeof maxBytes !== "number" || !Number.isSafeInteger(maxBytes) || maxBytes < minBytes || minStrength < 0) {
    throw new StalwartFailure(502, "The mail server did not return its password policy.");
  }
  return { minBytes, maxBytes, minStrength };
}

function createdId(result: MethodResult | undefined, clientId: string): string {
  const created = result?.created;
  const row = created && typeof created === "object" ? (created as Record<string, { id?: unknown }>)[clientId] : undefined;
  if (!row || typeof row.id !== "string") throw new StalwartFailure(502, "The mail server did not return an id.");
  return row.id;
}

async function domainId(config: StalwartConfig, name: string): Promise<string | null> {
  const found = await jmap(config, [["x:Domain/query", { filter: { name } }, "q"]]);
  const ids = found.q?.ids;
  return Array.isArray(ids) && typeof ids[0] === "string" ? ids[0] : null;
}

export async function ensureDomain(config: StalwartConfig, name: string, dkimPrivatePem: string, algorithm: DkimAlgorithm = "rsa"): Promise<string> {
  let id = await domainId(config, name);
  if (!id) {
    const created = await jmap(config, [[
      "x:Domain/set",
      {
        create: {
          domain: {
            name,
            isEnabled: true,
            certificateManagement: { "@type": "Manual" },
            dkimManagement: { "@type": "Manual" },
            dnsManagement: { "@type": "Manual" },
          },
        },
      },
      "c",
    ]]);
    assertSet(created.c, "Domain");
    id = createdId(created.c, "domain");
  }
  await ensureDkim(config, id, dkimPrivatePem, algorithm);

  // Stalwart 0.16.16 can retain a cached domain miss after creation. Clear it
  // before MTNMail records this domain as provisioned, including on retries.
  const refreshed = await jmap(config, [[
    "x:Action/set",
    { create: { refresh: { "@type": "InvalidateNegativeCaches" } } },
    "refresh",
  ]]);
  assertSet(refreshed.refresh, "Domain lookup refresh");
  const completed = refreshed.refresh?.created;
  if (!completed || !Object.hasOwn(completed, "refresh")) {
    throw new StalwartFailure(502, "The mail server did not confirm the domain lookup refresh.");
  }
  return id;
}

async function ensureDkim(config: StalwartConfig, domain: string, privatePem: string, algorithm: DkimAlgorithm): Promise<void> {
  const listed = await jmap(config, [[
    "x:DkimSignature/get",
    { properties: ["id", "selector", "domainId"] },
    "k",
  ]]);
  const rows = Array.isArray(listed.k?.list) ? listed.k.list as Array<Record<string, unknown>> : [];
  if (rows.some((row) => row.selector === "mtnmail" && row.domainId === domain)) return;
  const created = await jmap(config, [[
    "x:DkimSignature/set",
    {
      create: {
        dkim: {
          "@type": algorithm === "ed25519" ? "Dkim1Ed25519Sha256" : "Dkim1RsaSha256",
          domainId: domain,
          selector: "mtnmail",
          stage: "active",
          privateKey: { "@type": "Text", secret: privatePem },
        },
      },
    },
    "c",
  ]]);
  assertSet(created.c, "DKIM");
}

export async function destroyDomain(config: StalwartConfig, name: string): Promise<void> {
  const id = await domainId(config, name);
  if (!id) return;
  const listed = await jmap(config, [["x:DkimSignature/get", { properties: ["id", "domainId"] }, "k"]]);
  const rows = Array.isArray(listed.k?.list) ? listed.k.list as Array<Record<string, unknown>> : [];
  const keys = rows.flatMap((row) => (row.domainId === id && typeof row.id === "string" ? [row.id] : []));
  if (keys.length) {
    const removed = await jmap(config, [["x:DkimSignature/set", { destroy: keys }, "k"]]);
    assertSet(removed.k, "DKIM");
  }
  const result = await jmap(config, [["x:Domain/set", { destroy: [id] }, "d"]]);
  assertSet(result.d, "Domain");
}

export async function destroyMailbox(config: StalwartConfig, address: string): Promise<void> {
  const at = address.lastIndexOf("@");
  const local = address.slice(0, at);
  const domain = await domainId(config, address.slice(at + 1));
  if (!domain) return;
  const found = await jmap(config, [["x:Account/query", { filter: { name: local, domainId: domain } }, "q"]]);
  const ids = found.q?.ids;
  const id = Array.isArray(ids) && typeof ids[0] === "string" ? ids[0] : "";
  if (!id) return;
  const result = await jmap(config, [["x:Account/set", { destroy: [id] }, "d"]]);
  assertSet(result.d, "Mailbox");
}

export async function ensureMailbox(config: StalwartConfig, address: string, password: string, quotaBytes: number, senderName: string): Promise<string> {
  const at = address.lastIndexOf("@");
  const local = address.slice(0, at);
  const domainName = address.slice(at + 1);
  const domain = await domainId(config, domainName);
  if (!domain) throw new StalwartFailure(502, "That domain is not on the mail server yet.");
  const found = await jmap(config, [["x:Account/query", { filter: { name: local, domainId: domain } }, "q"]]);
  const ids = found.q?.ids;
  if (Array.isArray(ids) && typeof ids[0] === "string") {
    const id = ids[0];
    const updated = await jmap(config, [["x:Account/set", { update: { [id]: {
      description: senderName || address,
      credentials: { "0": { "@type": "Password", secret: password } },
    } } }, "u"]]);
    assertPasswordSet(updated.u, "Mailbox", "notUpdated", id);
    return id;
  }
  const created = await jmap(config, [[
    "x:Account/set",
    {
      create: {
        mailbox: {
          "@type": "User",
          name: local,
          domainId: domain,
          roles: { "@type": "User" },
          quotas: { maxDiskQuota: quotaBytes },
          credentials: { "0": { "@type": "Password", secret: password } },
          description: senderName || address,
        },
      },
    },
    "c",
  ]]);
  assertPasswordSet(created.c, "Mailbox", "notCreated", "mailbox");
  return createdId(created.c, "mailbox");
}

export async function replaceDefaultSenderName(config: StalwartConfig, accountId: string, address: string): Promise<void> {
  const oldName = "Mtnmail mailbox";
  const accounts = await jmap(config, [["x:Account/get", { ids: [accountId], properties: ["description"] }, "a"]]);
  const account = lists<{ description?: string }>(accounts.a)[0];
  if (!account) return;
  const name = account.description === oldName ? address : account.description || address;
  if (account.description === oldName) {
    const updated = await jmap(config, [["x:Account/set", { update: { [accountId]: { description: name } } }, "a"]]);
    assertSet(updated.a, "Mailbox");
  }
  const identities = await jmap(config, [["Identity/get", { accountId, properties: ["id", "email", "name"] }, "i"]], [SUBMISSION]);
  const legacy = lists<{ id: string; name: string; email: string }>(identities.i)
    .filter((identity) => identity.name === oldName && identity.email.toLowerCase() === address);
  if (!legacy.length) return;
  const update = Object.fromEntries(legacy.map(({ id }) => [id, { name }]));
  const updated = await jmap(config, [["Identity/set", { accountId, update }, "i"]], [SUBMISSION]);
  assertSet(updated.i, "Sender name");
}

export async function setMailboxSecret(config: StalwartConfig, address: string, password: string): Promise<void> {
  const at = address.lastIndexOf("@");
  const domain = await domainId(config, address.slice(at + 1));
  if (!domain) throw new StalwartFailure(404, "That domain is not on the mail server.");
  const found = await jmap(config, [["x:Account/query", { filter: { name: address.slice(0, at), domainId: domain } }, "q"]]);
  const ids = found.q?.ids;
  const id = Array.isArray(ids) && typeof ids[0] === "string" ? ids[0] : "";
  if (!id) throw new StalwartFailure(404, "That mailbox is not on the mail server.");
  const result = await jmap(config, [[
    "x:Account/set",
    { update: { [id]: { credentials: { "0": { "@type": "Password", secret: password } } } } },
    "u",
  ]]);
  assertPasswordSet(result.u, "Password", "notUpdated", id);
}

export async function disableStalwartMailbox(config: StalwartConfig, accountId: string): Promise<void> {
  const current = await jmap(config, [["x:Account/get", { ids: [accountId], properties: ["id", "permissions"] }, "account"]]);
  const accounts = Array.isArray(current.account?.list) ? current.account.list : [];
  if (!accounts.length) return;
  const permissions = accounts[0]?.permissions ?? { "@type": "Inherit" };
  const updated = await jmap(config, [["x:Account/set", { update: { [accountId]: {
    permissions: {
      ...permissions,
      "@type": permissions["@type"] === "Replace" ? "Replace" : "Merge",
      disabledPermissions: { ...permissions.disabledPermissions, authenticate: true, emailSend: true },
    },
  } } }, "update"]]);
  assertSet(updated.update, "Mailbox access");
}

export async function listDomainNames(config: StalwartConfig): Promise<string[]> {
  const found = await jmap(config, [["x:Domain/query", {}, "q"]]);
  const ids = Array.isArray(found.q?.ids) ? found.q.ids.filter((id): id is string => typeof id === "string") : [];
  if (!ids.length) return [];
  const got = await jmap(config, [["x:Domain/get", { ids, properties: ["name"] }, "g"]]);
  const rows = Array.isArray(got.g?.list) ? got.g.list as Array<Record<string, unknown>> : [];
  return rows.flatMap((row) => (typeof row.name === "string" ? [row.name] : []));
}

export async function verifyMailboxPassword(config: StalwartConfig, address: string, password: string, accountId: string): Promise<boolean> {
  let response: Response;
  try {
    response = await fetch(`${config.url}/jmap/session`, {
      headers: { authorization: basic(address, password) },
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "connection failed";
    throw new StalwartFailure(503, `The mail server is not reachable (${message}).`);
  }
  if (response.status === 401 || response.status === 403) return false;
  if (!response.ok) throw new StalwartFailure(502, `The mail server rejected sign-in (${response.status}).`);
  const session = await response.json() as { primaryAccounts?: Record<string, string> };
  return session?.primaryAccounts?.[MAIL] === accountId;
}

type MailRole = "inbox" | "sent" | "drafts";
export type JmapMail = {
  id: string;
  from?: { email: string }[];
  to?: { email: string }[];
  subject?: string;
  preview?: string;
  receivedAt?: string;
  keywords?: Record<string, boolean>;
  textBody?: { partId: string }[];
  bodyValues?: Record<string, { value: string }>;
  attachments?: { blobId: string; name?: string; type?: string; size: number }[];
};

function lists<T>(result: MethodResult | undefined): T[] {
  return Array.isArray(result?.list) ? result.list as T[] : [];
}

async function mailFolders(config: StalwartConfig, accountId: string): Promise<Map<MailRole, string>> {
  const result = await jmap(config, [["Mailbox/get", { accountId, properties: ["id", "role"] }, "folders"]], [MAIL]);
  return new Map(lists<{ id: string; role: MailRole }>(result.folders).map(({ id, role }) => [role, id]));
}

export async function readJmapMail(
  config: StalwartConfig, accountId: string, options: { role?: MailRole; text?: string; id?: string },
): Promise<JmapMail[]> {
  const filter: Record<string, string> = {};
  if (options.role) {
    const folder = (await mailFolders(config, accountId)).get(options.role);
    if (!folder) return [];
    filter.inMailbox = folder;
  }
  if (options.text) filter.text = options.text;
  const get = {
    accountId,
    properties: ["id", "from", "to", "subject", "preview", "receivedAt", "keywords", "textBody", "bodyValues", "attachments"],
    fetchTextBodyValues: Boolean(options.id),
    maxBodyValueBytes: 100_000,
  };
  const calls = options.id ? [["Email/get", { ...get, ids: [options.id] }, "get"]] : [
    ["Email/query", { accountId, filter, limit: 30, sort: [{ property: "receivedAt", isAscending: false }] }, "ids"],
    ["Email/get", { ...get, "#ids": { resultOf: "ids", name: "Email/query", path: "/ids" } }, "get"],
  ];
  return lists<JmapMail>((await jmap(config, calls, [MAIL])).get);
}

export async function setJmapSeen(config: StalwartConfig, accountId: string, id: string, seen: boolean): Promise<boolean> {
  const response = await jmap(config, [["Email/set", { accountId, update: { [id]: { "keywords/$seen": seen || null } } }, "set"]], [MAIL]);
  return Object.hasOwn(response.set?.updated ?? {}, id);
}

async function importJmapMail(config: StalwartConfig, accountId: string, folderId: string, raw: string, keywords: Record<string, boolean>): Promise<string> {
  const upload = await fetch(`${config.url}/jmap/upload/${encodeURIComponent(accountId)}/`, {
    method: "POST", headers: { authorization: basic(config.adminUser, config.adminPassword), "content-type": "message/rfc822" },
    body: raw, signal: AbortSignal.timeout(20000), redirect: "error",
  });
  if (!upload.ok) throw new StalwartFailure(502, "The mail server rejected the message upload.");
  const blob = await upload.json() as { blobId?: string };
  if (!blob.blobId) throw new StalwartFailure(502, "The mail server did not return an upload id.");
  const response = await jmap(config, [["Email/import", {
    accountId, emails: { message: { blobId: blob.blobId, mailboxIds: { [folderId]: true }, keywords } },
  }, "import"]], [MAIL]);
  assertSet(response.import, keywords.$draft ? "Draft" : "Message");
  return createdId(response.import, "message");
}

function saveJmapDraft(config: StalwartConfig, accountId: string, drafts: string, raw: string): Promise<string> {
  return importJmapMail(config, accountId, drafts, raw, { "$draft": true, "$seen": true });
}

export async function deliverJmapInbox(config: StalwartConfig, accountId: string, raw: string): Promise<void> {
  const inbox = (await mailFolders(config, accountId)).get("inbox");
  if (!inbox) throw new StalwartFailure(503, "The mailbox has no inbox folder.");
  await importJmapMail(config, accountId, inbox, raw, {});
}

export async function createJmapDraft(config: StalwartConfig, accountId: string, raw: string): Promise<string> {
  const drafts = (await mailFolders(config, accountId)).get("drafts");
  if (!drafts) throw new StalwartFailure(503, "The mailbox has no drafts folder.");
  return saveJmapDraft(config, accountId, drafts, raw);
}

export async function submitJmapMail(
  config: StalwartConfig, accountId: string, input: { from: string; recipients: string[]; raw: string },
): Promise<void> {
  const [folders, identities] = await Promise.all([
    mailFolders(config, accountId),
    jmap(config, [["Identity/get", { accountId, properties: ["id", "email"] }, "identities"]], [SUBMISSION]),
  ]);
  const drafts = folders.get("drafts");
  const sent = folders.get("sent");
  const identityId = lists<{ id: string; email: string }>(identities.identities)
    .find((identity) => identity.email.toLowerCase() === input.from)?.id;
  if (!drafts || !sent || !identityId) throw new StalwartFailure(503, "The mailbox is still being set up.");
  const emailId = await saveJmapDraft(config, accountId, drafts, input.raw);
  const result = await jmap(config, [["EmailSubmission/set", {
    accountId, create: { send: {
      identityId, emailId,
      envelope: { mailFrom: { email: input.from }, rcptTo: input.recipients.map((email) => ({ email })) },
    } },
    onSuccessUpdateEmail: {
      "#send": { "keywords/$draft": null, [`mailboxIds/${drafts}`]: null, [`mailboxIds/${sent}`]: true },
    },
  }, "send"]], [MAIL, SUBMISSION]);
  assertSet(result.send, "Send");
  createdId(result.send, "send");
}

export async function readJmapAttachment(config: StalwartConfig, accountId: string, blobId: string): Promise<string> {
  const response = await fetch(`${config.url}/jmap/download/${encodeURIComponent(accountId)}/${encodeURIComponent(blobId)}/attachment`, {
    headers: { authorization: basic(config.adminUser, config.adminPassword) }, signal: AbortSignal.timeout(15000), redirect: "error",
  });
  if (!response.ok || !response.body) throw new StalwartFailure(502, "The attachment could not be downloaded.");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 1024 * 1024) throw new StalwartFailure(413, "That attachment is larger than 1 MiB.");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks).toString("base64");
}
