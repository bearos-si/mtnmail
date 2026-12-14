import assert from "node:assert/strict";
import { test } from "node:test";
import { brevoDomainAlreadyExists, mapBrevoDns } from "../src/brevo.js";

test("a domain Brevo already has is not treated as a rejection", () => {
  assert.equal(brevoDomainAlreadyExists(409, ""), true);
  assert.equal(brevoDomainAlreadyExists(400, "bad request"), true);
  assert.equal(brevoDomainAlreadyExists(404, '{"message":"Domain with same name already exists"}'), true);
  assert.equal(brevoDomainAlreadyExists(404, "not found"), false);
  assert.equal(brevoDomainAlreadyExists(500, "already exists"), false);
});

test("Brevo DNS records keep TXT and CNAME values separate", () => {
  const records = mapBrevoDns({
    dns_records: {
      brevo_code: { type: "TXT", value: "brevo-code:example", host_name: "NA" },
      dkim_record: { type: "CNAME", value: "b1.dkim.brevo.com", host_name: "brevo._domainkey" },
    },
  });
  assert.deepEqual(records, [
    { type: "TXT", host: "@", value: "brevo-code:example", source: "brevo" },
    { type: "CNAME", host: "brevo._domainkey", value: "b1.dkim.brevo.com", source: "brevo" },
  ]);
});
