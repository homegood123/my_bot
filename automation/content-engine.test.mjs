import test from "node:test";
import assert from "node:assert/strict";
import {
  approveDraft,
  buildBilingualPrompt,
  collectIdeas,
  generateBilingualDraft,
  isAllowedSourceUrl,
  parseFeedEntries,
  parseOfficialAnnouncementLinks,
  rejectDraft
} from "./content-engine.mjs";

test("only HTTPS URLs on explicitly allowed hosts are accepted", () => {
  assert.equal(isAllowedSourceUrl("https://www.pubgmobile.com/en-US/home.shtml"), true);
  assert.equal(isAllowedSourceUrl("http://pubgmobile.com/feed.xml"), false);
  assert.equal(isAllowedSourceUrl("https://pubgmobile.com.attacker.example/feed.xml"), false);
  assert.equal(isAllowedSourceUrl("https://attacker.example/feed.xml"), false);
  assert.equal(isAllowedSourceUrl("https://user:pass@pubgmobile.com/feed.xml"), false);
});

test("parses RSS entries and decodes XML entities", () => {
  const xml = `<?xml version="1.0"?><rss><channel><item>
    <title>Version 4.7 Update Announcement</title>
    <link>https://www.pubgmobile.com/en-US/news_detail.html?id=47</link>
    <description><![CDATA[New &amp; improved events <b>for players</b>.]]></description>
    <pubDate>Tue, 11 Nov 2026 00:00:00 GMT</pubDate>
  </item></channel></rss>`;
  const entries = parseFeedEntries(xml, "https://www.pubgmobile.com/feed.xml");
  assert.equal(entries.length, 1);
  assert.equal(entries[0].title, "Version 4.7 Update Announcement");
  assert.equal(entries[0].summary, "New & improved events for players.");
  assert.equal(entries[0].url, "https://www.pubgmobile.com/en-US/news_detail.html?id=47");
});

test("parses Atom link attributes", () => {
  const xml = `<feed><entry><title>New Event Announcement</title>
    <link rel="alternate" href="https://www.pubgmobile.com/event/one"/>
    <summary>Event details</summary><updated>2026-11-20T00:00:00Z</updated>
  </entry></feed>`;
  const entries = parseFeedEntries(xml, "https://www.pubgmobile.com/feed.atom");
  assert.equal(entries.length, 1);
  assert.equal(entries[0].url, "https://www.pubgmobile.com/event/one");
});

test("rejects a feed containing links outside the allowlist", () => {
  const xml = "<rss><channel><item><title>Update</title><link>https://evil.example/post</link></item></channel></rss>";
  assert.deepEqual(parseFeedEntries(xml, "https://www.pubgmobile.com/feed.xml"), []);
});

test("extracts only relevant official announcement links", () => {
  const html = `<a href="/en-US/news/version-4-7">V4.7 Update Announcement</a>
    <a href="https://example.com/login">Login</a>
    <a href="https://evil.example/announcement">Fake announcement</a>`;
  const entries = parseOfficialAnnouncementLinks(html, "https://www.pubgmobile.com/en-US/home.shtml");
  assert.equal(entries.length, 1);
  assert.equal(entries[0].title, "V4.7 Update Announcement");
  assert.equal(entries[0].url, "https://www.pubgmobile.com/en-US/news/version-4-7");
});

test("collects ideas, deduplicates URLs, and reports source failures", async () => {
  const xml = `<rss><channel>
    <item><title>Update Announcement</title><link>https://www.pubgmobile.com/news/47</link><description>Details</description></item>
  </channel></rss>`;
  const result = await collectIdeas({
    sources: [
      { name: "official-feed", type: "rss", url: "https://www.pubgmobile.com/feed.xml" },
      { name: "duplicate-feed", type: "rss", url: "https://www.pubgmobile.com/another.xml" },
      { name: "bad-source", type: "rss", url: "https://bad.example/feed.xml" }
    ],
    fetchImpl: async () => new Response(xml, { status: 200 })
  });
  assert.equal(result.ideas.length, 1);
  assert.equal(result.ideas[0].status, "new");
  assert.equal(result.ideas[0].verificationStatus, "needs_review");
  assert.equal(result.errors.length, 1);
});

test("prompt encodes Iraqi Arabic and independent English editorial requirements", () => {
  const prompt = buildBilingualPrompt({
    title: "V4.7 Update Announcement",
    summary: "New map feature announced.",
    url: "https://www.pubgmobile.com/news/47",
    sourceName: "PUBG MOBILE"
  });
  assert.match(prompt, /Iraqi PUBG player/);
  assert.match(prompt, /Do not translate the Arabic version word-for-word/);
  assert.match(prompt, /zero or one relevant emoji at most/i);
  assert.match(prompt, /Never invent dates/);
});

test("generates bilingual drafts in review-required state", async () => {
  let promptSeen = "";
  const draft = await generateBilingualDraft({
    id: "idea-1",
    title: "V4.7 Update Announcement",
    summary: "New feature announced.",
    url: "https://www.pubgmobile.com/news/47",
    sourceName: "PUBG MOBILE"
  }, async prompt => {
    promptSeen = prompt;
    return JSON.stringify({
      ar: { title: "تحديث جديد", body: "هاي أبرز التفاصيل للاعبين.", hashtags: ["#PUBGM"] },
      en: { title: "A new update", body: "Here is what players need to know.", hashtags: ["#PUBGMOBILE"] },
      editor_note: "Confirm regional rollout dates."
    });
  });
  assert.match(promptSeen, /natural, clear Iraqi dialect/);
  assert.equal(draft.status, "draft");
  assert.equal(draft.approvalRequired, true);
  assert.equal(draft.approvedAt, null);
  assert.equal(draft.ar.body, "هاي أبرز التفاصيل للاعبين.");
  assert.equal(draft.en.body, "Here is what players need to know.");
});

test("rejects malformed or incomplete model output", async () => {
  await assert.rejects(
    generateBilingualDraft({ title: "Update", url: "https://www.pubgmobile.com/news/1" }, async () => "not json"),
    /valid JSON/
  );
  await assert.rejects(
    generateBilingualDraft({ title: "Update", url: "https://www.pubgmobile.com/news/1" }, async () => JSON.stringify({ ar: {}, en: {} })),
    /needs a title and body/
  );
});

test("approval requires a reviewer and only applies to draft content", () => {
  const draft = { status: "draft", approvalRequired: true };
  assert.throws(() => approveDraft(draft), /reviewer ID/);
  const approved = approveDraft(draft, "admin-1", 1234);
  assert.equal(approved.status, "approved");
  assert.equal(approved.approvedBy, "admin-1");
  assert.equal(approved.approvedAt, 1234);
  assert.throws(() => approveDraft(approved, "admin-1"), /Only draft/);
});

test("rejection is recorded and cannot be applied after approval", () => {
  const rejected = rejectDraft({ status: "draft" }, "admin-2", "Needs source confirmation", 5678);
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.rejectionReason, "Needs source confirmation");
  assert.throws(() => rejectDraft(rejected, "admin-2"), /Only draft/);
});
