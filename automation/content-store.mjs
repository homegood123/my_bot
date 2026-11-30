import { collectIdeas, DEFAULT_SOURCES, generateBilingualDraft } from "./content-engine.mjs";

function requireDb(db) {
  if (!db?.prepare) throw new TypeError("A D1-compatible database binding is required");
}

function resultChanges(result) {
  return Number(result?.meta?.changes || 0);
}

export async function saveIdeas(db, ideas, options = {}) {
  requireDb(db);
  const idFactory = options.idFactory || (() => crypto.randomUUID());
  const now = Number(options.now || Date.now());
  let inserted = 0;
  const savedIdeas = [];
  for (const idea of ideas || []) {
    const published = Date.parse(idea.publishedAt || "");
    const dedupeKey = String(idea.idempotencyKey || idea.url || idea.title).slice(0, 1000);
    const candidateId = idFactory();
    const result = await db.prepare(`INSERT OR IGNORE INTO automation_ideas
      (id,source_name,source_url,source_published_at,discovered_at,topic,summary,
       factual_notes_json,rights_status,status,dedupe_key)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(
        candidateId,
        String(idea.sourceName || "unknown").slice(0, 160),
        idea.url || null,
        Number.isFinite(published) ? published : null,
        Number(idea.discoveredAt || now),
        String(idea.title || "").slice(0, 240),
        String(idea.summary || "").slice(0, 4000),
        JSON.stringify([{ title: idea.title, summary: idea.summary || "", url: idea.url }]),
        "unknown",
        "new",
        dedupeKey
      ).run();
    const isNew = resultChanges(result) > 0;
    inserted += Number(isNew);
    const existing = isNew ? null : await db.prepare("SELECT id FROM automation_ideas WHERE dedupe_key=?").bind(dedupeKey).first();
    const id = isNew ? candidateId : existing?.id;
    if (id) savedIdeas.push({ ...idea, id, isNew });
  }
  return { inserted, received: (ideas || []).length, ideas: savedIdeas };
}

export async function collectAndSaveIdeas(db, options = {}) {
  requireDb(db);
  const collected = await collectIdeas({ ...options, sources: options.sources || DEFAULT_SOURCES });
  const saved = await saveIdeas(db, collected.ideas, { now: options?.now, idFactory: options?.idFactory });
  return { ...collected, ...saved };
}

export async function createDraftJob(db, idea, draft, options = {}) {
  requireDb(db);
  if (!draft || draft.status !== "draft" || draft.approvalRequired !== true) {
    throw new Error("Only review-required drafts can be stored");
  }
  const id = (options.idFactory || (() => crypto.randomUUID()))();
  const now = Number(options.now || Date.now());
  const ar = draft.ar;
  await db.prepare(`INSERT INTO automation_content_jobs
    (id,idea_id,title,script_text,language,dialect,format,bilingual_content_json,
     editor_note,source_name,source_url,style_profile,status,approval_required,
     approved_by,approved_at,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .bind(
      id,
      idea?.id || draft.ideaId || null,
      String(ar.title).slice(0, 240),
      String(ar.body).slice(0, 3000),
      "ar+en",
      "iraqi",
      "short_vertical",
      JSON.stringify({ ar: draft.ar, en: draft.en }),
      String(draft.editorNote || "").slice(0, 1000),
      draft.source?.name || idea?.sourceName || null,
      draft.source?.url || idea?.url || null,
      "iraqi_gaming_natural",
      "draft",
      1,
      null,
      null,
      now,
      now
    ).run();
  return { id, status: "draft", approvalRequired: true };
}

export async function generateAndSaveDraft(db, idea, generateText, options = {}) {
  const draft = await generateBilingualDraft(idea, generateText, options);
  return createDraftJob(db, idea, draft, options);
}

export async function listDraftsForReview(db, limit = 20) {
  requireDb(db);
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 20));
  const result = await db.prepare(`SELECT id,idea_id,title,script_text,bilingual_content_json,
      editor_note,source_name,source_url,created_at
    FROM automation_content_jobs
    WHERE status='draft' AND approval_required=1
    ORDER BY created_at DESC LIMIT ?`).bind(safeLimit).all();
  return result?.results || [];
}

export async function reviewDraft(db, input) {
  requireDb(db);
  const { jobId, decision, reviewerId, reason = "", now = Date.now() } = input || {};
  if (!jobId) throw new TypeError("A draft job ID is required");
  if (!reviewerId || !String(reviewerId).trim()) throw new TypeError("A reviewer ID is required");
  if (decision === "approve") {
    const result = await db.prepare(`UPDATE automation_content_jobs
      SET status='approved',approved_by=?,approved_at=?,updated_at=?
      WHERE id=? AND status='draft' AND approval_required=1`)
      .bind(String(reviewerId), Number(now), Number(now), String(jobId)).run();
    return { changed: resultChanges(result) > 0, status: "approved" };
  }
  if (decision === "reject") {
    const result = await db.prepare(`UPDATE automation_content_jobs
      SET status='rejected',rejected_by=?,rejected_at=?,rejection_reason=?,updated_at=?
      WHERE id=? AND status='draft' AND approval_required=1`)
      .bind(String(reviewerId), Number(now), String(reason).slice(0, 500), Number(now), String(jobId)).run();
    return { changed: resultChanges(result) > 0, status: "rejected" };
  }
  throw new TypeError("Decision must be approve or reject");
}

export async function runEditorialCycle(db, options = {}) {
  requireDb(db);
  if (typeof options.generateText !== "function") {
    throw new TypeError("A text-generation provider is required to create drafts");
  }
  const collected = await collectAndSaveIdeas(db, options);
  const maxDrafts = Math.max(1, Math.min(20, Number(options.maxDrafts || 5)));
  const pendingResult = await db.prepare(`SELECT i.id,i.source_name,i.source_url,i.topic,i.summary
    FROM automation_ideas i
    LEFT JOIN automation_content_jobs j ON j.idea_id=i.id
    WHERE i.status='new' AND j.id IS NULL
    ORDER BY i.discovered_at DESC LIMIT ?`).bind(maxDrafts).all();
  const draftJobs = [];
  const errors = [...(collected.errors || [])];
  for (const row of pendingResult?.results || []) {
    const idea = {
      id: row.id,
      sourceName: row.source_name,
      url: row.source_url,
      title: row.topic,
      summary: row.summary
    };
    try {
      const job = await generateAndSaveDraft(db, idea, options.generateText, {
        brandName: options.brandName,
        idFactory: options.idFactory,
        now: options.now
      });
      await db.prepare("UPDATE automation_ideas SET status='selected' WHERE id=? AND status='new'")
        .bind(row.id).run();
      draftJobs.push({ ...job, ideaId: row.id });
    } catch (error) {
      errors.push({ source: row.source_name || row.id, error: String(error?.message || error).slice(0, 300) });
    }
  }
  return {
    discovered: collected.received,
    inserted: collected.inserted,
    draftsCreated: draftJobs.length,
    draftJobs,
    errors
  };
}
