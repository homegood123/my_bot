# H4_T3 Automation Engine (isolated branch)

This branch contains an isolated content-automation layer. It does not modify `worker.js`,
production bindings, the deployed Worker, Telegram webhook, or any live database.

## Existing bot capabilities reused later

The current Worker already has campaign previews, explicit confirmation, scheduled campaigns,
batch delivery, and D1-backed reporting with a KV compatibility path. The automation engine
must create editorial drafts and pass approved content to that existing publishing path rather
than implement a second campaign scheduler.

## Current isolated modules

- `pipeline.mjs`: campaign attribution helpers, job state transitions, and publish guards.
- `content-engine.mjs`: allowlisted source collection, RSS/Atom parsing, official announcement
  link extraction, bilingual draft prompting, output validation, and human approval/rejection.
- `content-store.mjs`: D1 persistence, duplicate suppression, collection-to-draft orchestration,
  review-queue listing, and approve/reject updates. It can retry ideas that have no draft yet.
- `schema.sql`: staging-only D1 tables for ideas, source polling state, bilingual drafts,
  publications, attribution, and daily metrics.
- `*.test.mjs`: dependency-free Node.js tests.

The isolated CI currently passes 24 Node.js tests and validates all six tables in an in-memory
SQLite database. This does not validate a real Cloudflare D1 instance.

Run tests:

```sh
node --test automation/*.test.mjs
```

## Editorial rules

- Iraqi Arabic should sound like a real local gaming editor: clear, conversational, and not
  overloaded with slang. Avoid formal press-release language and canned AI hooks.
- English is written independently for international players, not translated word-for-word.
- Prefer useful player information: what changed, when it matters, who it affects, and what
  players should check next.
- No filler, decorative punctuation, excessive emojis, fake urgency, hashtag stuffing, or
  repeated post templates. Zero emojis is the default; one relevant emoji is the maximum.
- Topics may include official updates, maps, modes, events, legitimate rewards, performance
  settings, gameplay tips, rank advice, and community questions.
- Never fabricate dates, rewards, features, regional availability, or official confirmation.
  Label leaks and rumours clearly and keep source links attached to drafts.
- Do not create or promote cheats, wallhacks, mod menus, account theft, bypasses, or exploits.
- Do not imply H4_T3 is affiliated with or endorsed by PUBG MOBILE.

## Source collection

The first configured source is the official PUBG MOBILE announcement index:
`https://www.pubgmobile.com/en-US/home.shtml`

The collector is deliberately allowlisted to HTTPS hosts. Additional sources must be reviewed
and explicitly added to the allowlist before collection. It does not crawl arbitrary URLs,
follow redirects, or treat social posts and rumours as verified facts. A fetched announcement
index can return zero links if the site's markup changes; that is a source-adapter issue, not
proof that there are no announcements.

## Provider boundary

Draft generation accepts an injected `generateText(prompt, options)` provider. No AI provider,
API key, or Cloudflare binding is assumed or embedded in source. The next integration step is
to choose an available provider and test its output in staging. All generated drafts remain
`draft` with `approvalRequired: true` until a human admin approves them.

## Safety and rollout

- Never publish automatically in this phase.
- Keep human approval enabled.
- Use only original, licensed, or permissioned footage/audio.
- Store API credentials as Worker secrets, never in source control.
- Do not run D1 migrations against production from this branch.
- Do not deploy this branch to the existing production Worker.
- Validate SQL on a disposable SQLite/D1 database before any staging migration.
- Do not assume TikTok or Instagram publishing is available without current official API
  permissions and account eligibility.

## Next stages

1. Validate schema and parser tests in isolation.
2. Add staging persistence and a scheduled source poll with deduplication.
3. Add an admin review surface for ideas and Arabic/English drafts.
4. Connect an AI text provider through a secret or binding, never hard-code credentials.
5. Pass approved drafts into the existing campaign preview/confirmation flow.
6. Add media rendering and platform-specific publishing adapters only after separate API review.
