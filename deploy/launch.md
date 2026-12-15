# Deployment and signup

## Deploy with signup paused

Set `MTNMAIL_PUBLIC_SIGNUP=0` and `MTNMAIL_DEV_TOOLS=0` in production. Keep the superadmin listener on localhost and keep the quota paths blocked at the reverse proxy. The public app no longer mounts these paths.

Back up PostgreSQL and verify the archive in a disposable database before applying migrations. Keep recoverable backups of Stalwart data and `var/data.key`, which protects the DKIM keys in PostgreSQL. The credential file and relay secret belong in private host storage.

Set `MTNMAIL_GATE_SECRET` to a random base64url secret of at least 32 characters. Then configure the existing Stalwart route and restart the app.

```sh
node --env-file=.env --import tsx scripts/configure-relay.ts
sudo systemctl restart mtnmail.service
```

The SMTP gate accepts authenticated traffic from the same host. Stalwart handles local delivery and durable outbound queuing. The gate keeps a durable quota reservation and reports success only after Brevo accepts the message. If the connection drops after the message was handed to Brevo, MTNMail keeps the delivery in an uncertain state for operator review.

The localhost superadmin agent exposes uncertain deliveries through `get_queue`. After checking the provider’s delivery record, use `resolve_delivery` with the queue ID, an `accepted` boolean, and the reason. A released delivery can retry while Stalwart still holds it in its queue.

## Open signup on the test site

Set `MTNMAIL_TEST_SIGNUP_ORIGIN` to the exact HTTPS origin already configured in `MTNMAIL_PUBLIC_ORIGIN`. Configure `MTNMAIL_STRIPE_MODE=test` with matching test keys, a test $1 USD monthly price, and an enabled test webhook using the events below. The relay, identity, HTTPS, and sending checks still apply.

Run the launch check, set `MTNMAIL_PUBLIC_SIGNUP=1`, and restart the service. Use a Stripe test card in Checkout and domains and inboxes you control for mail tests. Set `MTNMAIL_PUBLIC_SIGNUP=0` and restart to pause signup when testing ends.

## Open production signup

Use a dedicated domain under your control for the release test. Publish the full DNS checklist and wait for DNS and Brevo verification. Start billing, create two mailboxes, receive an outside message, send an internal message through MCP and read it in webmail, and send one external message to an inbox you control. Check the shared reservation ledger. Test stale and duplicate Stripe events and confirm that a paid invoice leaves an operator-disabled mailbox disabled.

Unset `MTNMAIL_TEST_SIGNUP_ORIGIN`. Set `MTNMAIL_STRIPE_MODE=live` with matching live keys and a live $1 USD monthly price. Configure `/webhooks/stripe` with its live signing secret and these events.

- `checkout.session.completed`
- `customer.subscription.created`
- `customer.subscription.updated`
- `customer.subscription.deleted`
- `invoice.paid`
- `invoice.payment_failed`

Confirm the live Stripe webhook, Brevo ceiling, Google Identity Platform sign-in, and a disposable account deletion. Test with sandbox credentials first and use a designated test customer for the live check. Set `MTNMAIL_PUBLIC_SIGNUP=1` only after those checks pass, then restart and verify that the landing page offers signup. The app requires live billing, live Brevo, authenticated Stalwart relay configuration, HTTPS, Google identity deletion credentials, and a positive sending ceiling before it exposes production signup.

Run `node --env-file=.env --import tsx scripts/check-launch.ts` to check the configured providers and delivery controls without making payments or submitting a message.

To pause new accounts, set `MTNMAIL_PUBLIC_SIGNUP=0` and restart. Existing accounts can still sign in.
