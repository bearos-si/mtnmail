import assert from "node:assert/strict";
import { test } from "node:test";
import { ensureDomain } from "../src/stalwart.js";

test("domain provisioning retries a failed lookup refresh without recreating the domain", async (t) => {
  const config = { url: "http://127.0.0.1:8080", adminUser: "fixture", adminPassword: "fixture" };
  const responses: Array<[string, unknown]> = [
    ["x:Domain/query", { ids: [] }],
    ["x:Domain/set", { created: { domain: { id: "domain-id" } } }],
    ["x:DkimSignature/get", { list: [] }],
    ["x:DkimSignature/set", { created: { dkim: { id: "dkim-id" } } }],
    ["x:Action/set", { notCreated: { refresh: { type: "serverFail" } } }],
    ["x:Domain/query", { ids: ["domain-id"] }],
    ["x:DkimSignature/get", { list: [{ selector: "mtnmail", domainId: "domain-id" }] }],
    ["x:Action/set", { created: { refresh: {} } }],
  ];

  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const { methodCalls: [[name, args, tag]] } = JSON.parse(String(init.body));
    const response = responses.shift();
    assert.ok(response, `Unexpected JMAP call ${name}`);
    assert.equal(name, response[0]);
    if (name === "x:Action/set") {
      assert.deepEqual(args, { create: { refresh: { "@type": "InvalidateNegativeCaches" } } });
    }
    return Response.json({ methodResponses: [[name, response[1], tag]] });
  });

  await assert.rejects(ensureDomain(config, "example.com", "fixture-key"), /Domain lookup refresh was refused/);
  assert.equal(await ensureDomain(config, "example.com", "fixture-key"), "domain-id");
  assert.equal(responses.length, 0);
});
