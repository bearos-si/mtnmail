# Mtnmail

Hosted mail and calendar for people who own a domain. Domain admins manage setup and billing at `/users`. Mailbox users open webmail at `/mtnmail/`. Agents use mailbox-scoped keys at `/mcp`.

See [SPEC.md](SPEC.md) for the product design and [deployment and launch checks](deploy/launch.md) for the running system.

## Run locally

Use Node 22 or later and PostgreSQL. Copy `.env.example` to `.env` and point the app and tests at separate databases.

```sh
npm ci
npm run typecheck
npm test
npm start
```

The public app listens on `127.0.0.1:8091`. The superadmin dashboard listens on `127.0.0.1:9090`. Tests reset the schema of the configured `mtnmail_test` database. Use a disposable database.

Local development uses fake Brevo and PostgreSQL-backed mail. In production, Stalwart processes SMTP and stores mail and calendar data. Webmail and the agent use that same store. PostgreSQL holds accounts, domain setup, billing, sessions, and send reservations.

## Domain setup

1. Add the ownership TXT record in your DNS provider.
2. After ownership is verified, start billing and create your mailboxes.
3. When the mailboxes are ready, publish the mail records and switch MX.
4. Open webmail with the full mailbox address and password.

Hosted mail can arrive after MX points to Mtnmail. Outbound mail stays paused for a domain until MX, SPF, and Brevo verification pass.
