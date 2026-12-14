// One-shot setup for the local community Stalwart.
// Usage: node scripts/provision-stalwart.mjs <admin-user> <admin-password-file>
// During bootstrap, the password file holds the recovery password and the user is "admin".
// After bootstrap, the script prints the permanent admin on stdout as "user\tpassword" once.

const url = "http://127.0.0.1:8080";
const phase = process.argv[2];
const user = process.argv[3];
const password = process.argv[4];
if (!phase || !user || !password) {
  console.error("usage: provision-stalwart.mjs bootstrap|lock <user> <password>");
  process.exit(2);
}

const authorization = `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;

async function jmap(methodCalls) {
  const response = await fetch(`${url}/jmap/`, {
    method: "POST",
    headers: { authorization, "content-type": "application/json" },
    body: JSON.stringify({ using: ["urn:ietf:params:jmap:core", "urn:stalwart:jmap"], methodCalls }),
    signal: AbortSignal.timeout(20000),
  });
  const text = await response.text();
  const body = JSON.parse(text);
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 400)}`);
  const out = {};
  for (const method of body.methodResponses ?? []) {
    if (method[0] === "error") throw new Error(JSON.stringify(method[1]));
    out[method[2]] = method[1];
  }
  return out;
}

function assertSet(result, kind) {
  const bad = ["notCreated", "notUpdated", "notDestroyed"].filter((key) => result?.[key] && Object.keys(result[key]).length);
  if (bad.length) throw new Error(`${kind} failed: ${JSON.stringify(result)}`);
}

if (phase === "bootstrap") {
  const current = await jmap([["x:Bootstrap/get", {}, "g"]]);
  const row = current.g?.list?.[0];
  if (!row?.id) throw new Error(`bootstrap get returned ${JSON.stringify(current.g).slice(0, 400)}`);
  const updated = await jmap([[
    "x:Bootstrap/set",
    {
      update: {
        [row.id]: {
          serverHostname: "mx.mtnmail.microdetect.xyz",
          defaultDomain: "mtnmail.microdetect.xyz",
          requestTlsCertificate: false,
          generateDkimKeys: false,
          dataStore: { "@type": "RocksDb", path: "/var/lib/mtnmail-stalwart/data" },
          blobStore: { "@type": "Default" },
          searchStore: { "@type": "Default" },
          inMemoryStore: { "@type": "Default" },
          directory: { "@type": "Internal" },
          tracer: { "@type": "Log", path: "/var/log/mtnmail-stalwart", prefix: "stalwart", enable: true, ansi: false },
          dnsServer: { "@type": "Manual" },
        },
      },
    },
    "s",
  ]]);
  assertSet(updated.s, "Bootstrap");
  const saved = updated.s?.updated?.[row.id];
  if (!saved?.username || !saved?.secret) throw new Error(`bootstrap did not return an admin: ${JSON.stringify(updated.s).slice(0, 500)}`);
  process.stdout.write(`${saved.username}\n${saved.secret}\n`);
} else if (phase === "lock") {
  const listeners = await jmap([["x:NetworkListener/get", { properties: ["id", "name"] }, "g"]]);
  const rows = listeners.g?.list ?? [];
  const bind = {
    smtp: "127.0.0.1:2525",
    submissions: "127.0.0.1:2465",
    imaps: "127.0.0.1:2993",
    pop3s: "127.0.0.1:2995",
    sieve: "127.0.0.1:4190",
    http: "127.0.0.1:8080",
    https: "127.0.0.1:8443",
  };
  const update = {};
  for (const row of rows) {
    if (bind[row.name]) update[row.id] = { bind: { [bind[row.name]]: true } };
  }
  if (Object.keys(update).length) {
    const patched = await jmap([["x:NetworkListener/set", { update }, "s"]]);
    assertSet(patched.s, "NetworkListener");
  }
  const routes = await jmap([["x:MtaRoute/get", { properties: ["id", "name"] }, "r"]]);
  const existing = (routes.r?.list ?? []).find((row) => row.name === "mtnmail-gate");
  const relay = {
    "@type": "Relay",
    name: "mtnmail-gate",
    host: process.env.MTNMAIL_GATE_HOST || "127.0.0.1",
    address: process.env.MTNMAIL_GATE_HOST || "127.0.0.1",
    port: 2526,
    protocol: "smtp",
    implicitTls: false,
    allowInvalidCerts: true,
    description: "Local gate. Remote mail queues here until the gate is running.",
  };
  if (existing?.id) {
    const { name: _name, "@type": _type, ...fields } = relay;
    const patched = await jmap([["x:MtaRoute/set", { update: { [existing.id]: fields } }, "route"]]);
    assertSet(patched.route, "MtaRoute");
  } else {
    const created = await jmap([["x:MtaRoute/set", { create: { gate: relay } }, "route"]]);
    assertSet(created.route, "MtaRoute");
  }
  const quote = (value) => `'${value}'`;
  const strategy = await jmap([[
    "x:MtaOutboundStrategy/get",
    {},
    "g",
  ]]);
  const strategyId = strategy.g?.list?.[0]?.id ?? "singleton";
  const routed = await jmap([[
    "x:MtaOutboundStrategy/set",
    {
      update: {
        [strategyId]: {
          "route/else": quote("mtnmail-gate"),
          "route/match/0/if": "is_local_domain(rcpt_domain)",
          "route/match/0/then": quote("local"),
        },
      },
    },
    "s",
  ]]);
  assertSet(routed.s, "MtaOutboundStrategy");
  // Inbound SMTP is forwarded to port 2525. The default rule treats every port
  // other than 25 as submission and rejects MAIL FROM until the client logs in.
  const authRequire = {
    match: { "0": { if: "listener != 'smtp'", then: "true" } },
    else: "false",
  };
  const auth = await jmap([["x:MtaStageAuth/get", {}, "auth"]]);
  const authId = auth.auth?.list?.[0]?.id;
  const authSet = authId
    ? { update: { [authId]: { require: authRequire } } }
    : { create: { auth: { require: authRequire } } };
  const staged = await jmap([["x:MtaStageAuth/set", authSet, "authset"]]);
  assertSet(staged.authset, "MtaStageAuth");
  const reload = await jmap([["x:Action/set", { create: { reload: { "@type": "ReloadSettings" } } }, "reload"]]);
  if (!reload.reload?.created?.reload) throw new Error(`reload failed: ${JSON.stringify(reload.reload)}`);
  process.stdout.write("locked\n");
} else {
  throw new Error(`unknown phase ${phase}`);
}
