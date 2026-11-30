import test from "node:test";
import assert from "node:assert/strict";
import {
  createDraftJob,
  listDraftsForReview,
  reviewDraft,
  runEditorialCycle,
  saveIdeas
} from "./content-store.mjs";

function fakeDb() {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      return {
        bind(...values) {
          return {
            async run() {
              calls.push({ sql, values });
              return { meta: { changes: 1 } };
            },
            async all() {
              calls.push({ sql, values });
              return { results: [{ id: "draft-1", title: "Test" }] };
            },
            async first() {
              calls.push({ sql, values });
              return { id: "idea-existing" };
            }
          };
        }
      };
    }
  };
}

test("saves ideas using dedupe keys and parameterized SQL", async () => {
  const db = fakeDb();
  const result = await saveIdeas(db, [{
    title: "Update 4.7",
    summary: "New update",
    url: "https://www.pubgmobile.com/news/47",
    sourceName: "PUBG MOBILE",
    idempotencyKey: "https://www.pubgmobile.com/news/47"
  }], { idFactory: () => "idea-1", now: 100 });
  assert.equal(result.inserted, 1);
  assert.equal(result.received, 1);
  assert.equal(result.ideas[0].id, "idea-1");
  assert.equal(result.ideas[0].isNew, true);
  assert.match(db.calls[0].sql, /INSERT OR IGNORE/);
  assert.equal(db.calls[0].values[0], "idea-1");
});

test("stores bilingual draft as draft and forces approval_required", async () => {
  const db = fakeDb();
  const result = await createDraftJob(db,
    { id: "idea-1", sourceName: "PUBG MOBILE", url: "https://www.pubgmobile.com/news/47" },
    {
      status: "draft",
      approvalRequired: true,
      ar: { title: "تحديث", body: "التفاصيل", hashtags: [] },
      en: { title: "Update", body: "Details", hashtags: [] },
      editorNote: "Check timing",
      source: { name: "PUBG MOBILE", url: "https://www.pubgmobile.com/news/47" }
    },
    { idFactory: () => "job-1", now: 200 }
  );
  assert.deepEqual(result, { id: "job-1", status: "draft", approvalRequired: true });
  assert.match(db.calls[0].sql, /bilingual_content_json/);
  assert.equal(db.calls[0].values[12], "draft");
  assert.equal(db.calls[0].values[13], 1);
});

test("does not store a draft that bypasses review", async () => {
  const db = fakeDb();
  await assert.rejects(createDraftJob(db, {}, { status: "approved", approvalRequired: false }), /review-required/);
  assert.equal(db.calls.length, 0);
});

test("lists only drafts requiring review", async () => {
  const db = fakeDb();
  const rows = await listDraftsForReview(db, 500);
  assert.equal(rows.length, 1);
  assert.match(db.calls[0].sql, /status='draft' AND approval_required=1/);
  assert.equal(db.calls[0].values[0], 100);
});

test("review updates only a pending draft", async () => {
  const db = fakeDb();
  const approved = await reviewDraft(db, { jobId: "job-1", decision: "approve", reviewerId: "admin-1", now: 300 });
  assert.deepEqual(approved, { changed: true, status: "approved" });
  assert.match(db.calls[0].sql, /WHERE id=\? AND status='draft' AND approval_required=1/);
  const rejected = await reviewDraft(db, { jobId: "job-2", decision: "reject", reviewerId: "admin-1", reason: "Check source" });
  assert.deepEqual(rejected, { changed: true, status: "rejected" });
  await assert.rejects(reviewDraft(db, { jobId: "job-1", decision: "publish", reviewerId: "admin-1" }), /Decision must be/);
});

test("runs a full isolated collection-to-bilingual-draft cycle", async () => {
  const db = fakeDb();
  db.prepare = function(sql) {
    return {
      bind(...values) {
        return {
          async run() {
            db.calls.push({ sql, values });
            return { meta: { changes: 1 } };
          },
          async all() {
            db.calls.push({ sql, values });
            return { results: [{
              id: "idea-1",
              source_name: "PUBG MOBILE",
              source_url: "https://www.pubgmobile.com/news/47",
              topic: "V4.7 Update Announcement",
              summary: "A new update was announced."
            }] };
          },
          async first() {
            db.calls.push({ sql, values });
            return { id: "idea-1" };
          }
        };
      }
    };
  };
  let nextId = 0;
  const result = await runEditorialCycle(db, {
    sources: [{ name: "official", type: "html", url: "https://www.pubgmobile.com/en-US/home.shtml" }],
    fetchImpl: async () => new Response('<a href="/news/47">V4.7 Update Announcement</a>', { status: 200 }),
    generateText: async () => JSON.stringify({
      ar: { title: "تحديث 4.7", body: "هاي أهم التفاصيل للاعبين.", hashtags: ["#PUBGM"] },
      en: { title: "Update 4.7", body: "Here are the key details for players.", hashtags: ["#PUBGMOBILE"] },
      editor_note: "Confirm rollout timing."
    }),
    idFactory: () => "test-id-" + (++nextId),
    now: 1000,
    maxDrafts: 2
  });
  assert.equal(result.discovered, 1);
  assert.equal(result.draftsCreated, 1);
  assert.equal(result.draftJobs[0].status, "draft");
  assert.equal(result.draftJobs[0].approvalRequired, true);
  assert.equal(db.calls.some(call => /INSERT INTO automation_content_jobs/.test(call.sql)), true);
  assert.equal(db.calls.some(call => /UPDATE automation_ideas SET status='selected'/.test(call.sql)), true);
});
