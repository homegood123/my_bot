# H4_T3 Worker source and operations

## Source of truth
- `worker.js` is the module entrypoint currently deployed as Cloudflare Worker `hussain`.
- The existing `H.js` and `hussain.js` files are older snapshots and are not the active deployed entrypoint.
- Do not deploy the old snapshots over the active Worker.

## Runtime bindings
- `BOT_TOKEN`: Cloudflare secret; never commit.
- `WEBHOOK_SECRET`: Cloudflare secret; must match Telegram's webhook secret token.
- `ADMIN_IDS`: Cloudflare plain-text binding.
- `DB`: Cloudflare D1 binding.
- `FILES_KV`: Cloudflare KV binding.

## Operational notes
- Campaigns should page recipient IDs from D1 in bounded batches. Existing campaigns with a KV cursor should be allowed to finish on their legacy cursor path.
- CSV exports should read users and campaigns from D1 where available and retain KV fallback only for migration compatibility.
- File-level metrics are reconciled using the greater of the persisted KV counter and durable D1 aggregate, avoiding double counting.
- Webhook verification must fail closed once `WEBHOOK_SECRET` is provisioned. Telegram must send `X-Telegram-Bot-Api-Secret-Token` matching that secret.
- Never store tokens, secrets, or personal data in Git.

## Deployment safety
1. Upload a new Worker version and confirm Cloudflare accepts it.
2. Deploy the version only after checking its bindings.
3. Verify webhook delivery, D1 reads/writes, KV content reads, campaign batching, and CSV export.
4. Roll back by deploying the previous known-good Worker version if health checks fail.
