-- H4_T3 automation schema. Apply only to a disposable/staging D1 database first.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS automation_ideas (
  id TEXT PRIMARY KEY,
  source_name TEXT NOT NULL,
  source_url TEXT,
  source_published_at INTEGER,
  discovered_at INTEGER NOT NULL,
  topic TEXT NOT NULL,
  summary TEXT NOT NULL,
  factual_notes_json TEXT NOT NULL DEFAULT '[]',
  rights_status TEXT NOT NULL DEFAULT 'unknown'
    CHECK (rights_status IN ('unknown','original','licensed','permissioned','rejected')),
  status TEXT NOT NULL DEFAULT 'new'
    CHECK (status IN ('new','selected','rejected','used')),
  dedupe_key TEXT NOT NULL UNIQUE
);

CREATE INDEX IF NOT EXISTS idx_automation_ideas_status_date
  ON automation_ideas(status, discovered_at DESC);

CREATE TABLE IF NOT EXISTS automation_source_checks (
  source_url TEXT PRIMARY KEY,
  etag TEXT,
  last_modified TEXT,
  last_checked_at INTEGER,
  last_success_at INTEGER,
  last_error TEXT
);

CREATE TABLE IF NOT EXISTS automation_content_jobs (
  id TEXT PRIMARY KEY,
  idea_id TEXT REFERENCES automation_ideas(id),
  title TEXT NOT NULL,
  script_text TEXT NOT NULL,
  language TEXT NOT NULL DEFAULT 'ar+en',
  dialect TEXT NOT NULL DEFAULT 'iraqi',
  format TEXT NOT NULL DEFAULT 'short_vertical',
  bilingual_content_json TEXT NOT NULL DEFAULT '{}',
  editor_note TEXT,
  source_name TEXT,
  source_url TEXT,
  style_profile TEXT NOT NULL DEFAULT 'iraqi_gaming_natural',
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','approved','rejected','queued','producing','ready','scheduled','published','failed','cancelled')),
  approval_required INTEGER NOT NULL DEFAULT 1 CHECK (approval_required IN (0,1)),
  approved_by TEXT,
  approved_at INTEGER,
  rejected_by TEXT,
  rejected_at INTEGER,
  rejection_reason TEXT,
  media_object_key TEXT,
  thumbnail_object_key TEXT,
  captions_object_key TEXT,
  duration_seconds INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_error TEXT
);

CREATE INDEX IF NOT EXISTS idx_automation_jobs_status_created
  ON automation_content_jobs(status, created_at);

CREATE TABLE IF NOT EXISTS automation_publications (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES automation_content_jobs(id) ON DELETE CASCADE,
  platform TEXT NOT NULL
    CHECK (platform IN ('telegram','youtube','tiktok','instagram')),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','dry_run','scheduled','publishing','published','retry','failed','cancelled')),
  scheduled_at INTEGER,
  published_at INTEGER,
  external_post_id TEXT,
  public_url TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(job_id, platform)
);

CREATE INDEX IF NOT EXISTS idx_automation_publications_due
  ON automation_publications(status, scheduled_at, next_attempt_at);

CREATE TABLE IF NOT EXISTS automation_attribution (
  id TEXT PRIMARY KEY,
  telegram_user_id TEXT NOT NULL,
  campaign_code TEXT NOT NULL,
  platform TEXT,
  content_id TEXT,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  UNIQUE(telegram_user_id, campaign_code)
);

CREATE INDEX IF NOT EXISTS idx_automation_attribution_campaign
  ON automation_attribution(campaign_code, first_seen_at);

CREATE TABLE IF NOT EXISTS automation_metrics_daily (
  id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  content_id TEXT NOT NULL,
  metric_date TEXT NOT NULL,
  views INTEGER NOT NULL DEFAULT 0,
  likes INTEGER NOT NULL DEFAULT 0,
  comments INTEGER NOT NULL DEFAULT 0,
  shares INTEGER NOT NULL DEFAULT 0,
  clicks INTEGER NOT NULL DEFAULT 0,
  attributed_joins INTEGER NOT NULL DEFAULT 0,
  collected_at INTEGER NOT NULL,
  UNIQUE(platform, content_id, metric_date)
);

CREATE TABLE IF NOT EXISTS automation_admin_sessions (
  admin_id TEXT PRIMARY KEY,
  session_json TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS automation_recurring_messages (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  body_ar TEXT,
  body_en TEXT,
  language_mode TEXT NOT NULL DEFAULT 'ar'
    CHECK (language_mode IN ('ar','en','both')),
  times_per_day INTEGER NOT NULL
    CHECK (times_per_day BETWEEN 1 AND 8),
  send_times_json TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Asia/Baghdad',
  share_enabled INTEGER NOT NULL DEFAULT 1
    CHECK (share_enabled IN (0,1)),
  active INTEGER NOT NULL DEFAULT 1
    CHECK (active IN (0,1)),
  next_run_at INTEGER NOT NULL,
  last_sent_at INTEGER,
  sent_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_automation_recurring_due
  ON automation_recurring_messages(active, next_run_at);

CREATE TABLE IF NOT EXISTS automation_recurring_runs (
  id TEXT PRIMARY KEY,
  schedule_id TEXT NOT NULL REFERENCES automation_recurring_messages(id) ON DELETE CASCADE,
  slot_at INTEGER NOT NULL,
  sent_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('sent','failed')),
  telegram_message_id TEXT,
  error TEXT,
  UNIQUE(schedule_id, slot_at)
);

CREATE INDEX IF NOT EXISTS idx_automation_recurring_history
  ON automation_recurring_runs(schedule_id, sent_at DESC);

-- Maps an existing campaign row to its originating AI content draft without
-- changing the legacy campaigns table or adding columns to it.
CREATE TABLE IF NOT EXISTS automation_campaign_metadata (
  campaign_id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES automation_content_jobs(id) ON DELETE CASCADE,
  language TEXT NOT NULL CHECK (language IN ('ar','en')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(job_id)
);

CREATE INDEX IF NOT EXISTS idx_automation_campaign_metadata_job
  ON automation_campaign_metadata(job_id);
