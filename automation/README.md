# H4_T3 content and recurring-message automation

This work is isolated on `automation-engine`. The branch adds changes to `worker.js` as well as
the `automation/` modules. It has **not** been deployed, merged, or applied to the live Worker,
D1 database, KV namespace, webhook, or Telegram channel.

## Existing capabilities reused

The current bot already has campaign previews, an explicit confirmation button, scheduled
campaigns, batch delivery, and D1 campaign reporting. The new content system reuses that campaign
path rather than creating a second publisher.

## Content Center

- Collects candidate announcement links from the official PUBG MOBILE site, using HTTPS and a
  strict `pubgmobile.com` hostname allowlist. The scheduled handler checks this source every
  six hours and has a manual collection button too.
- Deduplicates links in D1 and keeps the source URL on every idea/draft.
- Fetches the source page again before generation and passes its title, metadata description,
  and bounded text excerpt to the AI model.
- Generates Arabic Iraqi and English posts independently. The English version is not a literal
  translation.
- Requires human review. Approval opens the existing campaign preview; the post is not sent
  until the admin confirms. Rejection is recorded in D1.
- Uses the existing campaign scheduler and updates the automation publication record after an
  immediate or scheduled send, including campaign retries.

## Editorial requirements

- Iraqi Arabic should sound like a real local gaming editor: clear, conversational, and not
  overloaded with slang. Avoid formal press-release language and canned AI hooks.
- English is written independently for international players.
- Prefer useful player information: what changed, when it matters, who it affects, and what
  players should check next.
- No filler, decorative punctuation, excessive emojis, fake urgency, hashtag stuffing, or
  repeated post templates. Zero emojis is the default; one relevant emoji is the maximum.
- Topics may include official updates, maps, modes, events, legitimate rewards, performance
  settings, fair-play gameplay tips, rank advice, and community questions.
- Never fabricate dates, rewards, features, regional availability, or official confirmation.
  Label unconfirmed claims clearly and keep source links attached.
- Do not create or promote cheats, wallhacks, aimbots, mod menus, account theft, bypasses, or
  unfair-advantage tools.
- Do not imply H4_T3 is affiliated with or endorsed by PUBG MOBILE.

## Recurring promotional messages

- Admins can create Arabic, English, or bilingual channel messages.
- Each schedule accepts 1 to 8 explicit daily times in `HH:MM`, interpreted in
  `Asia/Baghdad`.
- Messages can be paused, resumed, edited, deleted, and inspected through a D1 send history.
- A message can include a **Share this post** button whose URL points to the exact Telegram
  channel post, plus a bot link.
- The scheduler reads and writes D1 only. It does not enumerate KV, call `KV.list()`, or write
  user-specific KV state. Its admin wizard sessions also live in D1.
- A D1 lock and unique `(schedule_id, slot_at)` constraint reduce duplicate dispatch risk.

## Scheduled idea and draft creation

- The existing one-minute Cron handler checks the official announcement index every six hours.
- Newly discovered links are stored in D1 and deduplicated by source URL.
- AI draft generation can also run on that cycle when the Workers AI binding is present and
  `AUTO_DRAFT_ENABLED=true`. It creates at most two drafts per cycle, and every draft still
  requires admin approval.
- The default is collection-only plus manual draft generation. This avoids unexpected AI usage
  until the account owner explicitly enables scheduled generation.

## Storage and KV policy

- Automation ideas, drafts, reviews, schedules, and recurring-send history are stored in D1.
- The campaign helper prefers D1 when available and keeps the legacy KV fallback for compatibility
  with older campaigns. AI-draft review/confirmation state is also kept in D1.
- No new KV namespace scans are introduced by Content Center or recurring-message scheduling.
- The existing campaign list and other legacy bot features may still use their pre-existing KV
  fallback paths.

## AI provider

The Worker uses the Cloudflare Workers AI binding named `AI` and defaults to model
`@cf/qwen/qwen3.8-27b`. Set `AI_MODEL` to override the model. No AI key is embedded in source.

The currently deployed Worker settings were inspected read-only: the production script has D1
and KV bindings but no `AI` binding. Therefore actual generation remains unavailable until the
binding is configured as a separately approved deployment change. The code reports this rather
than silently falling back to an unrelated provider.

The runtime readiness check is read-only. It does not create automation tables or alter the
legacy `campaigns` table. `automation/schema.sql` must be applied to a disposable/staging D1
instance first, then reviewed and explicitly migrated to production only after backup and approval.
AI campaign metadata is held in a separate `automation_campaign_metadata` table so retries do not
require new columns in the legacy campaign table.

## Scheduling

The deployed Worker currently has a one-minute Cron Trigger (`* * * * *`). Cloudflare Cron
Triggers invoke the Worker's `scheduled()` handler in UTC. The branch extends that existing
handler to process recurring-message due slots. This new behavior does not run on the deployed
Worker until the branch is deliberately deployed.

## Validation

The latest successful branch CI run checked:

- `node --check worker.js`
- `node --test automation/*.test.mjs` — 24 tests passed
- `automation/schema.sql` in an in-memory SQLite database — all 10 tables were created

This validates JavaScript syntax, unit-level behavior, and SQLite schema syntax. It does not
prove compatibility with the live D1 database, a real Workers AI inference request, Telegram
delivery, or a deployed Cron invocation.

Run tests locally:

```sh
node --check worker.js
node --test automation/*.test.mjs
```

## Rollout boundary

- Do not deploy this branch to the production Worker without explicit approval.
- Do not apply the schema to production D1 without a backup and approved migration.
- Do not send a live test message to the channel during development.
- Keep human approval enabled for all AI-created content.
- Use only original, licensed, or permissioned media.
- TikTok/Instagram/YouTube publishing integrations remain separate work and require current
  official API permissions and account eligibility.
