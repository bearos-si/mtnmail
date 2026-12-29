import assert from "node:assert/strict";
import net from "node:net";
import { after, before, beforeEach, test } from "node:test";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { buildApp, buildSuperadmin } from "../src/app.js";
import { loadConfig, type Config } from "../src/config.js";
import { createPool, resetDatabase } from "../src/db.js";
import { startGate } from "../src/gate.js";
import { setDiskReader } from "../src/service.js";

const databaseUrl = process.env.MTNMAIL_TEST_DATABASE_URL ?? "";
if (!databaseUrl.includes("mtnmail_test")) throw new Error("Refusing to test without mtnmail_test.");

const config: Config = { ...loadConfig(), databaseUrl, devTools: true, brevoMode: "fake", stalwart: null, identity: null, stripe: null, gateHost: "127.0.0.1" };
const agentToken = "superadmin-test-token";

let pool: pg.Pool;
let app: FastifyInstance;
let superadmin: FastifyInstance;
let gate: net.Server;
let gatePort = 0;

before(async () => {
  pool = createPool(databaseUrl, true);
  app = await buildApp(pool, config);
  superadmin = await buildSuperadmin(pool, agentToken, config);
  gate = await startGate(pool, config, 0);
  gatePort = (gate.address() as net.AddressInfo).port;
});

beforeEach(async () => {
  setDiskReader(null);
  await resetDatabase(pool, config);
  await pool.query("UPDATE platform_settings SET brevo_daily_ceiling = 1000 WHERE id = 1");
});

after(async () => {
  const closer = gate as net.Server & { closeAllConnections?: () => void };
  closer.closeAllConnections?.();
  await new Promise<void>((resolve) => gate.close(() => resolve()));
  await app.close();
  await superadmin.close();
  await pool.end();
});

async function line(socket: net.Socket, buffer: { text: string }): Promise<string> {
  const end = buffer.text.indexOf("\r\n");
  if (end >= 0) {
    const value = buffer.text.slice(0, end);
    buffer.text = buffer.text.slice(end + 2);
    return value;
  }
  const chunk = await new Promise<Buffer>((resolve, reject) => {
    socket.once("data", resolve);
    socket.once("error", reject);
  });
  buffer.text += chunk.toString();
  return line(socket, buffer);
}

async function smtp(commands: string[]): Promise<string[]> {
  const socket = net.connect(gatePort, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", () => resolve());
    socket.once("error", reject);
  });
  const buffer = { text: "" };
  const replies = [await line(socket, buffer)];
  for (const command of commands) {
    socket.write(command);
    replies.push(await line(socket, buffer));
  }
  socket.end();
  return replies;
}

test("the gate accepts one remote message and refuses the sixth", async () => {
  const signup = await app.inject({
    method: "POST",
    url: "/register",
    headers: { accept: "application/json", "content-type": "application/json" },
    payload: { email: "jia@example.com", password: "correct-horse" },
  });
  const csrf = signup.json().csrf as string;
  const cookie = `mtnmail_admin=${signup.cookies.find((item) => item.name === "mtnmail_admin")!.value}`;
  const headers = { accept: "application/json", "content-type": "application/json", cookie, "x-mtnmail-csrf": csrf };
  const created = await app.inject({ method: "POST", url: "/domains", headers, payload: { name: "jia.example" } });
  const domainId = created.json().id as string;
  await app.inject({ method: "POST", url: `/domains/${domainId}`, headers, payload: { action: "dev-publish" } });
  await app.inject({ method: "POST", url: `/domains/${domainId}`, headers, payload: { action: "mailbox", local: "jia", password: "mailbox-secret" } });

  for (let i = 0; i < 5; i += 1) {
    const replies = await smtp([
      "EHLO test\r\n",
      "MAIL FROM:<jia@jia.example>\r\n",
      "RCPT TO:<person@outside.test>\r\n",
      "DATA\r\n",
      `Subject: note ${i}\r\n\r\nhello ${i}\r\n.\r\n`,
    ]);
    assert.equal(replies.at(-1)?.startsWith("250"), true, replies.join(" | "));
  }
  const blocked = await smtp([
    "EHLO test\r\n",
    "MAIL FROM:<jia@jia.example>\r\n",
    "RCPT TO:<person@outside.test>\r\n",
    "DATA\r\n",
    "Subject: note 6\r\n\r\nhello 6\r\n.\r\n",
  ]);
  assert.equal(blocked.at(-1)?.startsWith("452"), true, blocked.join(" | "));
});

test("mail between hosted addresses lands in the inbox and removal stops sign-in", async () => {
  const signup = await app.inject({
    method: "POST",
    url: "/register",
    headers: { accept: "application/json", "content-type": "application/json" },
    payload: { email: "lee@example.com", password: "correct-horse" },
  });
  const csrf = signup.json().csrf as string;
  const cookie = `mtnmail_admin=${signup.cookies.find((item) => item.name === "mtnmail_admin")!.value}`;
  const headers = { accept: "application/json", "content-type": "application/json", cookie, "x-mtnmail-csrf": csrf };
  const created = await app.inject({ method: "POST", url: "/domains", headers, payload: { name: "lee.example" } });
  const domainId = created.json().id as string;
  await app.inject({ method: "POST", url: `/domains/${domainId}`, headers, payload: { action: "dev-publish" } });
  const west = await app.inject({ method: "POST", url: `/domains/${domainId}`, headers, payload: { action: "mailbox", local: "west", password: "mailbox-secret" } });
  await app.inject({ method: "POST", url: `/domains/${domainId}`, headers, payload: { action: "mailbox", local: "east", password: "mailbox-secret" } });
  const replies = await smtp([
    "EHLO test\r\n",
    "MAIL FROM:<west@lee.example>\r\n",
    "RCPT TO:<east@lee.example>\r\n",
    "DATA\r\n",
    "Subject: hello east\r\n\r\nfrom the gate\r\n.\r\n",
  ]);
  assert.equal(replies.at(-1)?.startsWith("250"), true, replies.join(" | "));
  const login = await app.inject({
    method: "POST",
    url: "/mail/login",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: "address=east%40lee.example&password=mailbox-secret",
  });
  assert.equal(login.statusCode, 302, login.body);
  const mailCookie = login.cookies.find((item) => item.name === "mtnmail_mail");
  assert.ok(mailCookie);
  const home = await app.inject({ method: "GET", url: "/mail", headers: { cookie: `mtnmail_mail=${mailCookie.value}` } });
  assert.match(home.body, /hello east/);
  assert.match(home.body, /from the gate/);
  const removed = await app.inject({ method: "POST", url: `/mailboxes/${west.json().id}/delete`, headers, payload: {} });
  assert.equal(removed.statusCode, 200, removed.body);
  const blocked = await app.inject({
    method: "POST",
    url: "/mail/login",
    headers: { accept: "application/json", "content-type": "application/json" },
    payload: { address: "west@lee.example", password: "mailbox-secret" },
  });
  assert.equal(blocked.statusCode, 401);
});

test("the agent guide connects a mailbox key and MCP honors account suspension", async () => {
  const signup = await app.inject({
    method: "POST",
    url: "/register",
    headers: { accept: "application/json", "content-type": "application/json" },
    payload: { email: "kai@example.com", password: "correct-horse" },
  });
  const csrf = signup.json().csrf as string;
  const cookie = `mtnmail_admin=${signup.cookies.find((item) => item.name === "mtnmail_admin")!.value}`;
  const headers = { accept: "application/json", "content-type": "application/json", cookie, "x-mtnmail-csrf": csrf };
  const created = await app.inject({ method: "POST", url: "/domains", headers, payload: { name: "kai.example" } });
  const domainId = created.json().id as string;
  await app.inject({ method: "POST", url: `/domains/${domainId}`, headers, payload: { action: "dev-publish" } });
  const mailbox = await app.inject({ method: "POST", url: `/domains/${domainId}`, headers, payload: { action: "mailbox", local: "kai", password: "mailbox-secret" } });
  const mailboxId = mailbox.json().id as string;
  const key = await app.inject({ method: "POST", url: `/mailboxes/${mailboxId}/api-keys`, headers, payload: {} });
  const secret = key.json().secret as string;

  const [guide, markdown] = await Promise.all([
    app.inject({ url: "/agents" }), app.inject({ url: "/agents.md" }),
  ]);
  assert.equal(guide.statusCode, 200);
  assert.match(guide.headers["content-type"] ?? "", /^text\/html/);
  assert.match(guide.body, /<h1>Connect MTNMail to an AI agent<\/h1>/);
  assert.match(guide.body, /href="\/agents\.md"/);
  assert.equal(markdown.statusCode, 200);
  assert.match(markdown.headers["content-type"] ?? "", /^text\/markdown/);
  assert.ok(markdown.body.includes(`${config.publicOrigin}/mcp`));
  for (const page of [guide, markdown]) {
    assert.ok(page.body.includes(`${config.publicOrigin}/mtnmail/settings#api-keys`));
    assert.match(page.body, /Settings → API keys/);
    assert.match(page.body, /Generate API key/);
    assert.doesNotMatch(page.body, /\/mail\/login/);
  }
  assert.ok(!guide.body.includes(secret) && !markdown.body.includes(secret));

  const requests = [...markdown.body.matchAll(/^mtnmail_rpc '(.+)'$/gm)].map((line) => JSON.parse(line[1]!));
  assert.equal(requests.length, 4);
  let connection;
  for (const payload of requests) {
    const response = await app.inject({ method: "POST", url: "/mcp", headers: { authorization: `Bearer ${secret}` }, payload });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().error, undefined, response.body);
    connection = response.json();
  }
  assert.equal(JSON.parse(connection.result.content[0].text).address, "kai@kai.example");

  const sent = await app.inject({
    method: "POST",
    url: "/mcp",
    headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
    payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "send_email", arguments: { to: ["person@outside.test"], subject: "hi", text: "hello" } } },
  });
  assert.equal(sent.statusCode, 200, sent.body);
  assert.equal(sent.json().error, undefined, sent.body);
  const found = await app.inject({
    method: "POST",
    url: "/mcp",
    headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
    payload: { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search_mail", arguments: { query: "hi" } } },
  });
  assert.match(found.body, /hello/);
  const starts = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const ends = new Date(starts.getTime() + 30 * 60 * 1000);
  const event = await app.inject({
    method: "POST",
    url: "/mcp",
    headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
    payload: { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "create_event", arguments: { title: "Standup", startsAt: starts.toISOString(), endsAt: ends.toISOString() } } },
  });
  assert.equal(event.json().error, undefined, event.body);
  const listed = await app.inject({
    method: "POST",
    url: "/mcp",
    headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
    payload: { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "list_events", arguments: {} } },
  });
  assert.match(listed.body, /Standup/);

  const who = await superadmin.inject({
    method: "POST",
    url: "/v1/agent",
    headers: { "content-type": "application/json", authorization: `Bearer ${agentToken}` },
    payload: { action: "list_admins" },
  });
  const adminId = (who.json() as { admins: { id: string }[] }).admins[0]!.id;
  const suspended = await superadmin.inject({
    method: "POST",
    url: "/v1/agent",
    headers: { "content-type": "application/json", authorization: `Bearer ${agentToken}` },
    payload: { action: "suspend_admin", adminId, reason: "test hold" },
  });
  assert.equal(suspended.statusCode, 200, suspended.body);

  const refused = await app.inject({
    method: "POST",
    url: "/mcp",
    headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
    payload: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "send_email", arguments: { to: ["person@outside.test"], subject: "again", text: "no" } } },
  });
  assert.match(refused.json().error.message as string, /paused/);
});

test("the superadmin can delete an account and its email and domain can be registered again", async () => {
  const signup = await app.inject({
    method: "POST",
    url: "/register",
    headers: { accept: "application/json", "content-type": "application/json" },
    payload: { email: "delete@example.com", password: "correct-horse" },
  });
  assert.equal(signup.statusCode, 200, signup.body);
  const csrf = signup.json().csrf as string;
  const cookie = `mtnmail_admin=${signup.cookies.find((item) => item.name === "mtnmail_admin")!.value}`;
  const headers = { accept: "application/json", "content-type": "application/json", cookie, "x-mtnmail-csrf": csrf };
  const created = await app.inject({ method: "POST", url: "/domains", headers, payload: { name: "delete.example" } });
  const domainId = created.json().id as string;
  await app.inject({ method: "POST", url: `/domains/${domainId}`, headers, payload: { action: "dev-publish" } });
  await app.inject({ method: "POST", url: `/domains/${domainId}`, headers, payload: { action: "mailbox", local: "east", password: "mailbox-secret" } });

  const admins = await superadmin.inject({
    method: "POST",
    url: "/v1/agent",
    headers: { "content-type": "application/json", authorization: `Bearer ${agentToken}` },
    payload: { action: "list_admins" },
  });
  const adminId = (admins.json() as { admins: { id: string }[] }).admins[0]!.id;
  const deleted = await superadmin.inject({
    method: "POST",
    url: "/v1/agent",
    headers: { "content-type": "application/json", authorization: `Bearer ${agentToken}` },
    payload: { action: "delete_admin", adminId, reason: "test cleanup" },
  });
  assert.equal(deleted.statusCode, 200, deleted.body);
  assert.deepEqual((await superadmin.inject({ method: "POST", url: "/v1/agent", headers: { "content-type": "application/json", authorization: `Bearer ${agentToken}` }, payload: { action: "list_admins" } })).json(), { admins: [] });
  assert.deepEqual((await superadmin.inject({ method: "POST", url: "/v1/agent", headers: { "content-type": "application/json", authorization: `Bearer ${agentToken}` }, payload: { action: "list_domains" } })).json(), { domains: [] });
  assert.deepEqual((await superadmin.inject({ method: "POST", url: "/v1/agent", headers: { "content-type": "application/json", authorization: `Bearer ${agentToken}` }, payload: { action: "list_mailboxes" } })).json(), { mailboxes: [] });

  const again = await app.inject({
    method: "POST",
    url: "/register",
    headers: { accept: "application/json", "content-type": "application/json" },
    payload: { email: "delete@example.com", password: "correct-horse" },
  });
  assert.equal(again.statusCode, 200, again.body);
  const csrf2 = again.json().csrf as string;
  const cookie2 = `mtnmail_admin=${again.cookies.find((item) => item.name === "mtnmail_admin")!.value}`;
  const headers2 = { accept: "application/json", "content-type": "application/json", cookie: cookie2, "x-mtnmail-csrf": csrf2 };
  const domain2 = await app.inject({ method: "POST", url: "/domains", headers: headers2, payload: { name: "delete.example" } });
  assert.equal(domain2.statusCode, 200, domain2.body);
  const domain2Id = domain2.json().id as string;
  await app.inject({ method: "POST", url: `/domains/${domain2Id}`, headers: headers2, payload: { action: "dev-publish" } });
  const mailbox2 = await app.inject({ method: "POST", url: `/domains/${domain2Id}`, headers: headers2, payload: { action: "mailbox", local: "east", password: "mailbox-secret" } });
  assert.equal(mailbox2.statusCode, 200, mailbox2.body);
  assert.equal(mailbox2.json().address, "east@delete.example");
});
