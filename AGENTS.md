# MTNMail repository guide

## Start here

- [README.md](README.md) covers local setup. [SPEC.md](SPEC.md) records the product design. [deploy/launch.md](deploy/launch.md) is the deployment and signup runbook.
- MTNMail is a Node.js 22+ TypeScript and Fastify app. `src/main.ts` starts the public app, the localhost superadmin dashboard, the SMTP gate, and maintenance jobs.
- Public entry points are `/` for the landing page, `/users` for domain and billing management, `/mtnmail/` for hosted webmail, and `/mcp` for mailbox-scoped agent access. Hosted webmail manages MCP keys in Settings. With Stalwart configured, `/mail` and `/mail/login` redirect to webmail. Local development without Stalwart serves fallback webmail at `/mail`.
- Stalwart owns production mail and calendars. Webmail and MCP use the same store. PostgreSQL owns accounts, domain setup, sessions, API-key hashes, billing, the quota ledger, and cleanup jobs. Local development can use fake Brevo and PostgreSQL-backed mail.

## Development and tests

- Use `npm ci` to install dependencies, `npm run typecheck` to check types, and `npm test` to run the tests. Use `npm start` for local development with a local `.env`.
- Point `MTNMAIL_TEST_DATABASE_URL` at a disposable PostgreSQL database named `mtnmail_test`. The integration tests drop and recreate its `public` schema. Use fake providers or controlled fixtures for automated tests.
- Keep schema updates compatible with existing data. `src/db.ts` applies revisions from `src/schema.sql`. Rehearse schema changes against a restored backup before deploying.

## Product and security boundaries

- Prepare the Brevo records when an admin adds a domain and include MX in the same DNS checklist. Confirm the full checklist, including the unique MTNMail DKIM record, before verifying with Brevo. Require a verified domain before checkout and mailbox creation. Keep simulated DNS verification confined to fake Brevo development.
- Share a pending Brevo registration by domain name. Clean up registrations created by MTNMail after the last setup is gone.
- Keep domain-admin sessions separate from mailbox sessions. Preserve the tenant context in `src/db.ts` and the fail-closed PostgreSQL row policies. Use `asSystem` only for trusted operations with a clearly defined scope.
- Keep the superadmin listener on localhost and quota operations off the public HTTP app. Caddy also blocks the quota paths. Stalwart submits external mail through the authenticated SMTP gate.
- Preserve atomic quota reservations and provider event deduplication. Mark a delivery spent after Brevo accepts it. Keep ambiguous deliveries for operator review. Stripe events must preserve operator-imposed mailbox freezes.
- Keep `.env`, private keys, relay credentials, and contents of `var/` out of commits and logs. Keep Google Identity deletion credentials scoped to the deletion permission.

## Production changes

- Follow [deploy/launch.md](deploy/launch.md). The systemd app is `mtnmail.service`. The public app listens on `127.0.0.1:8091` behind Caddy and the superadmin dashboard listens on `127.0.0.1:9090`.
- Keep signup paused during launch validation. Run `node --env-file=.env --import tsx scripts/check-launch.ts` for provider checks. Before opening production signup, verify live Stripe pricing and webhooks, the authenticated relay, and end-to-end delivery with a domain and test inboxes you control. Test signup requires an explicit HTTPS test origin and matching Stripe test configuration.
