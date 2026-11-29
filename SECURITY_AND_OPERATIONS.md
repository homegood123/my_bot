# H4_T3 Worker source and operations

## Source of truth
- `worker.js` is the active Cloudflare Worker `hussain` entrypoint, synced from the deployed production version.
- The existing `H.js` and `hussain.js` files are older snapshots and are not the deployed entrypoint. Do not deploy them over the active Worker.

## Production bindings
- `BOT_TOKEN`: Cloudflare secret; never commit.
- `WEBHOOK_SECRET`: Cloudflare secret; never commit.
- `ADMIN_IDS`: Cloudflare plain-text binding.
- `DB`: Cloudflare D1 binding.
- `FILES_KV`: Cloudflare KV binding.

## Security and data handling
- Telegram webhook verification fails closed when `WEBHOOK_SECRET` is missing or the `X-Telegram-Bot-Api-Secret-Token` header does not match.
- The scheduled handler configures Telegram's webhook to the active workers.dev URL with the secret token and only the update types handled by this bot.
- Admin callback actions are checked against `ADMIN_IDS`.
- CSV cells beginning with spreadsheet formula characters are prefixed to prevent formula execution when opened in spreadsheet software.
- Never store tokens, secrets, or unnecessary personal data in Git.

## KV and D1 migration
- New user-targeted campaigns page recipients from D1 using stable keyset pagination in bounded batches.
- Existing campaigns with legacy KV cursors continue on their original KV path until completion; they are not rewritten mid-flight.
- User and campaign CSV exports read from D1 when available and retain a KV fallback for migration compatibility.
- File-level statistics reconcile the larger of the existing KV counter and durable D1 aggregate per file to avoid double counting.

## Deployment safety
1. Upload a new Worker version and confirm Cloudflare accepts it.
2. Verify bindings, especially both secrets, D1, and KV.
3. Deploy only after version validation.
4. Verify webhook delivery, D1 reads/writes, KV content reads, campaign batching, and CSV export.
5. Roll back by deploying the previous known-good Worker version if health checks fail.

## Current production release
- Worker: `hussain`
- Deployed version: `33`
- Release focus: webhook secret enforcement, D1 campaign pagination, D1-backed reporting, and metric reconciliation.
