const JOB_TRANSITIONS = Object.freeze({
  draft: new Set(["approved", "rejected", "cancelled"]),
  rejected: new Set(),
  approved: new Set(["queued", "cancelled"]),
  queued: new Set(["producing", "cancelled"]),
  producing: new Set(["ready", "failed", "cancelled"]),
  ready: new Set(["scheduled", "published", "failed", "cancelled"]),
  scheduled: new Set(["published", "failed", "cancelled"]),
  published: new Set(),
  failed: new Set(["queued", "cancelled"]),
  cancelled: new Set()
});

const CAMPAIGN_CODE = /^[A-Za-z0-9_-]{1,48}$/;
const TELEGRAM_START_LIMIT = 64;

export function validateCampaignCode(code) {
  return typeof code === "string" && CAMPAIGN_CODE.test(code);
}

export function buildTelegramStartLink(botUsername, campaignCode) {
  const username = String(botUsername || "").replace(/^@/, "");
  if (!/^[A-Za-z0-9_]{5,32}$/.test(username)) {
    throw new TypeError("Invalid Telegram bot username");
  }
  if (!validateCampaignCode(campaignCode)) {
    throw new TypeError("Campaign code must contain 1-48 URL-safe characters");
  }
  const payload = `src_${campaignCode}`;
  if (payload.length > TELEGRAM_START_LIMIT) {
    throw new RangeError("Telegram start payload exceeds 64 characters");
  }
  return `https://t.me/${username}?start=${encodeURIComponent(payload)}`;
}

export function parseCampaignPayload(payload) {
  if (typeof payload !== "string" || !payload.startsWith("src_")) return null;
  const code = payload.slice(4);
  return validateCampaignCode(code) ? code : null;
}

export function transitionJob(job, nextStatus, now = Date.now()) {
  if (!job || typeof job !== "object") throw new TypeError("A job object is required");
  const allowed = JOB_TRANSITIONS[job.status];
  if (!allowed) throw new TypeError(`Unknown current job status: ${job.status}`);
  if (!allowed.has(nextStatus)) {
    throw new Error(`Invalid job transition: ${job.status} -> ${nextStatus}`);
  }
  if (nextStatus === "queued" && job.approval_required !== 0 && !job.approved_at) {
    throw new Error("Job requires approval before queueing");
  }
  return { ...job, status: nextStatus, updated_at: now };
}

export function canPublish(job, publication) {
  if (!job || !publication) return false;
  if (job.status !== "ready" && job.status !== "scheduled") return false;
  if (job.approval_required !== 0 && !job.approved_at) return false;
  if (!["pending", "scheduled", "retry"].includes(publication.status)) return false;
  return Boolean(job.media_object_key);
}

export function calculateEngagementRate(metrics) {
  const views = Number(metrics?.views || 0);
  if (!Number.isFinite(views) || views <= 0) return 0;
  const interactions = ["likes", "comments", "shares"].reduce(
    (sum, key) => sum + Math.max(0, Number(metrics?.[key] || 0)), 0
  );
  return Number((interactions / views * 100).toFixed(2));
}
