# H4_T3 Automation Engine (isolated branch)

This directory is an isolated first implementation of the content and growth automation layer.
It does not modify `worker.js`, production bindings, the deployed Worker, Telegram webhook,
or any live database.

## Scope of this first slice

- D1 schema for content ideas, production jobs, platform publication attempts, and acquisition attribution.
- Small dependency-free helpers for campaign deep links and safe content-job state transitions.
- Unit tests runnable with Node.js built-in test runner.
- A staged integration plan. No social platform is called and no content is published by this slice.

## Local tests

```sh
node --test automation/*.test.mjs
```

## Architecture boundary

The existing bot remains the delivery and file-access system. The automation engine is a separate
producer: it creates draft content records, then a review/scheduling layer may dispatch approved
assets through each platform's official API. D1 is the source of truth for workflow state.
R2 (or another object store) should hold rendered media; D1 stores metadata and object keys, not
large video blobs. Cloudflare Queues are preferred for asynchronous production/publishing work.
Cron should enqueue bounded jobs, not render media inside a Worker request.

## Safety and rollout

- Never publish automatically until platform credentials, permissions, and account eligibility
  are verified and a dry-run succeeds.
- Keep human approval enabled for the first release.
- Use only original, licensed, or permissioned footage/audio.
- Store API credentials as Worker secrets, never in source control.
- Do not run D1 migrations against production from this branch.
- Do not deploy this branch to the existing production Worker.

## Planned integration stages

1. Apply schema to a disposable D1 database and validate queries.
2. Add authenticated admin endpoints for idea review and job creation.
3. Add source adapters for official PUBG announcements and other vetted sources.
4. Add script generation with factual-source references and duplicate checks.
5. Render media using a dedicated rendering service; upload outputs to object storage.
6. Add platform adapters one at a time, starting with Telegram and YouTube after API checks.
7. Add metrics ingestion and campaign attribution.
8. Run shadow mode, then limited approved publishing.

TikTok and Instagram publishing are conditional on the account type, app review, permissions,
and current official API capabilities. No scraping or browser automation is assumed.
