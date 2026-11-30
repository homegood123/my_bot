import test from "node:test";
import assert from "node:assert/strict";
import {
  buildTelegramStartLink,
  parseCampaignPayload,
  transitionJob,
  canPublish,
  calculateEngagementRate
} from "./pipeline.mjs";

test("builds and parses a Telegram campaign deep link", () => {
  const link = buildTelegramStartLink("@H4_T3_Files_Bot", "yt_short_001");
  assert.equal(link, "https://t.me/H4_T3_Files_Bot?start=src_yt_short_001");
  assert.equal(parseCampaignPayload("src_yt_short_001"), "yt_short_001");
  assert.equal(parseCampaignPayload("ordinary_payload"), null);
});

test("rejects invalid campaign inputs", () => {
  assert.throws(() => buildTelegramStartLink("bad username", "campaign"));
  assert.throws(() => buildTelegramStartLink("H4_T3_Files_Bot", "contains space"));
});

test("enforces approval before queueing", () => {
  const unapproved = { status: "approved", approval_required: 1 };
  assert.throws(() => transitionJob(unapproved, "queued"));
  const approved = { ...unapproved, approved_at: 123 };
  assert.equal(transitionJob(approved, "queued", 456).updated_at, 456);
});

test("rejects invalid state transitions", () => {
  assert.throws(() => transitionJob({ status: "draft" }, "published"));
});

test("publishing requires approved ready media", () => {
  const publication = { status: "pending" };
  assert.equal(canPublish({ status: "ready", media_object_key: "media/a.mp4", approved_at: 1 }, publication), true);
  assert.equal(canPublish({ status: "ready", media_object_key: "media/a.mp4", approval_required: 1 }, publication), false);
  assert.equal(canPublish({ status: "producing", media_object_key: "media/a.mp4", approved_at: 1 }, publication), false);
});

test("calculates engagement rate and handles zero views", () => {
  assert.equal(calculateEngagementRate({ views: 1000, likes: 40, comments: 5, shares: 5 }), 5);
  assert.equal(calculateEngagementRate({ views: 0, likes: 40 }), 0);
});

test("rejected drafts are terminal and cannot enter the publishing pipeline", () => {
  assert.equal(transitionJob({ status: "draft" }, "rejected").status, "rejected");
  assert.throws(() => transitionJob({ status: "rejected" }, "queued"));
});
