const CHANNEL = "@H4_T3";
const CHANNEL_URL = "https://t.me/H4_T3";
const OWNER_URL = "https://t.me/H4_T1";
const CONFIG_KEY = "bot:config:v1";

// D1 is the durable reporting/identity store. KV remains the live content and
// workflow store so this release is backward-compatible with existing data.
function d1Available(env) { return Boolean(env?.DB?.prepare); }
async function d1Run(env, sql, ...values) {
  if (!d1Available(env)) return null;
  try { return await env.DB.prepare(sql).bind(...values).run(); }
  catch (error) { console.error("D1 write failed:", error?.message || error); await monitorLog(env,"medium","database","d1_write_failed",error?.message || String(error)); return null; }
}
async function d1First(env, sql, ...values) {
  if (!d1Available(env)) return null;
  try { return await env.DB.prepare(sql).bind(...values).first(); }
  catch (error) { console.error("D1 read failed:", error?.message || error); await monitorLog(env,"medium","database","d1_read_failed",error?.message || String(error)); return null; }
}
async function d1All(env, sql, ...values) {
  if (!d1Available(env)) return null;
  try { const r = await env.DB.prepare(sql).bind(...values).all(); return r?.results || []; }
  catch (error) { console.error("D1 query failed:", error?.message || error); await monitorLog(env,"medium","database","d1_query_failed",error?.message || String(error)); return null; }
}

let H4_SYSTEM_SCHEMA_READY = false;
async function ensureSystemSchema(env) {
  if (H4_SYSTEM_SCHEMA_READY || !d1Available(env)) return H4_SYSTEM_SCHEMA_READY;
  try {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS h4_system_state (state_key TEXT PRIMARY KEY, state_value TEXT NOT NULL, updated_at INTEGER NOT NULL)").run();
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS h4_worker_locks (lock_key TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at INTEGER NOT NULL)").run();
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS h4_admin_alerts (alert_key TEXT PRIMARY KEY, last_sent_at INTEGER NOT NULL, last_reason TEXT)").run();
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS h4_code_stats (code_id TEXT PRIMARY KEY, uses INTEGER NOT NULL DEFAULT 0, last_used_at INTEGER)").run();
    H4_SYSTEM_SCHEMA_READY = true;
  } catch (error) { console.error("System schema setup failed:", error?.message || error); }
  return H4_SYSTEM_SCHEMA_READY;
}
async function acquireD1Lock(env, key, owner, now, ttlMs) {
  if (!(await ensureSystemSchema(env))) return false;
  try {
    const r = await env.DB.prepare("INSERT INTO h4_worker_locks(lock_key,owner,expires_at) VALUES(?,?,?) ON CONFLICT(lock_key) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at WHERE h4_worker_locks.expires_at < ?")
      .bind(key, owner, now + ttlMs, now).run();
    return Number(r?.meta?.changes || 0) > 0;
  } catch (error) { console.error("D1 lock acquisition failed:", error?.message || error); return false; }
}
async function releaseD1Lock(env, key, owner) {
  try { if (d1Available(env)) await env.DB.prepare("DELETE FROM h4_worker_locks WHERE lock_key=? AND owner=?").bind(key, owner).run(); }
  catch (error) { console.error("D1 lock release failed:", error?.message || error); }
}
async function notifyAdminsOnce(env, alertKey, reason, cooldownMs = 15 * 60 * 1000) {
  if (!d1Available(env) || !(await ensureSystemSchema(env))) return;
  const now = Date.now();
  try {
    const r = await env.DB.prepare("INSERT INTO h4_admin_alerts(alert_key,last_sent_at,last_reason) VALUES(?,?,?) ON CONFLICT(alert_key) DO UPDATE SET last_sent_at=excluded.last_sent_at,last_reason=excluded.last_reason WHERE h4_admin_alerts.last_sent_at < ?")
      .bind(alertKey, now, String(reason || "").slice(0,400), now - cooldownMs).run();
    if (Number(r?.meta?.changes || 0) < 1) return;
    const msg = `⚠️ تنبيه من بوت ملفات تانجيرو\n\nنوع المشكلة: ${alertKey}\nالتفاصيل: ${String(reason || "غير متاحة").slice(0,700)}\n\nوقت التنبيه: ${new Date(now).toISOString()}\nتم تسجيل المشكلة، وقد تتأثر بعض وظائف البوت.`;
    for (const id of allAdminIds(env)) { try { await tg(env, "sendMessage", { chat_id: id, text: msg }); } catch (e) { console.error("Admin alert delivery failed:", e?.message || e); } }
  } catch (error) { console.error("Admin alert registration failed:", error?.message || error); }
}
async function notifyIfKvQuota(env, error, context = "") {
  const reason = String(error?.message || error || "");
  if (/kv.{0,30}list|list.{0,30}limit exceeded|limit exceeded.{0,30}(list|keys)/i.test(reason)) {
    await monitorLog(env, "critical", "storage", "kv_daily_list_limit", reason, { context });
    await notifyAdminsOnce(env, "تجاوز حد عمليات KV.list اليومية", `${context}: ${reason}`);
    return;
  }
  if (/kv.{0,30}(put|write|delete)|(?:put|write|delete).{0,30}limit exceeded|limit exceeded.{0,30}(day|write|delete)/i.test(reason)) {
    await monitorLog(env, "critical", "storage", "kv_daily_write_limit", reason, { context });
    await notifyAdminsOnce(env, "تجاوز حد الكتابة/الحذف اليومي في KV", `${context}: ${reason}`);
  }
}

async function recordFileMetric(env, fileId, metric, amount = 1) {
  const day = iraqDayKey();
  await d1Run(env, `INSERT INTO file_metrics(file_id, metric, day, count, updated_at) VALUES(?, ?, ?, ?, ?)
    ON CONFLICT(file_id, metric, day) DO UPDATE SET count=count+excluded.count, updated_at=excluded.updated_at`,
    String(fileId), metric, day, amount, Date.now());
}
let H4_CAMPAIGN_RETRY_SCHEMA_READY = false;
async function ensureCampaignRetrySchema(env) {
  if (H4_CAMPAIGN_RETRY_SCHEMA_READY || !d1Available(env)) return H4_CAMPAIGN_RETRY_SCHEMA_READY;
  for (const [column, definition] of [["retry_mode","INTEGER NOT NULL DEFAULT 0"],["failed_total","INTEGER NOT NULL DEFAULT 0"],["channel_failed_total","INTEGER NOT NULL DEFAULT 0"]]) {
    try { await env.DB.prepare(`ALTER TABLE campaigns ADD COLUMN ${column} ${definition}`).run(); }
    catch (error) {
      if (!String(error?.message || error).toLowerCase().includes("duplicate column")) {
        console.error("Campaign schema migration failed:", column, error?.message || error);
        return false;
      }
    }
  }
  await d1Run(env,"UPDATE campaigns SET failed_total=failed WHERE failed_total=0 AND failed>0");
  await d1Run(env,"UPDATE campaigns SET channel_failed_total=1 WHERE channel_failed_total=0 AND channel_failed=1");
  H4_CAMPAIGN_RETRY_SCHEMA_READY = true;
  return true;
}
async function getCampaignRecipientStatus(env, campaignId, userId) {
  if (!d1Available(env)) return null;
  return d1First(env,"SELECT status FROM campaign_recipients WHERE campaign_id=? AND user_id=?",String(campaignId),String(userId));
}

async function syncCampaignD1(env, c) {
  if (!d1Available(env) || !c?.id) return;
  const now = Date.now();
  return await d1Run(env, `INSERT INTO campaigns(
    id,type,target,status,text,file_id,buttons_json,run_at,created_at,updated_at,sent,failed,
    channel_sent,channel_failed,channel_done,users_done,cursor,pending_keys_json,pending_index,
    pending_list_complete,cancel_requested,retry_after_at,last_error,completed,retry_mode,failed_total,channel_failed_total
  ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT(id) DO UPDATE SET type=excluded.type,target=excluded.target,status=excluded.status,
    text=excluded.text,file_id=excluded.file_id,buttons_json=excluded.buttons_json,run_at=excluded.run_at,
    updated_at=excluded.updated_at,sent=excluded.sent,failed=excluded.failed,
    channel_sent=excluded.channel_sent,channel_failed=excluded.channel_failed,channel_done=excluded.channel_done,
    users_done=excluded.users_done,cursor=excluded.cursor,pending_keys_json=excluded.pending_keys_json,
    pending_index=excluded.pending_index,pending_list_complete=excluded.pending_list_complete,
    cancel_requested=excluded.cancel_requested,retry_after_at=excluded.retry_after_at,
    last_error=excluded.last_error,completed=excluded.completed,retry_mode=excluded.retry_mode,
    failed_total=excluded.failed_total,channel_failed_total=excluded.channel_failed_total`,
    String(c.id), c.type || 'text', c.target || 'users', c.status || 'draft', c.text || '', c.file_id || null,
    JSON.stringify(c.buttons || []), c.runAt || null, Number(c.createdAt || now), now, Number(c.sent || 0),
    Number(c.failed || 0), Number(Boolean(c.channelSent)), Number(Boolean(c.channelFailed)),
    Number(Boolean(c.channelDone)), Number(Boolean(c.usersDone)), c.cursor || null,
    JSON.stringify(c.pendingUserKeys || []), Number(c.pendingUserIndex || 0),
    Number(Boolean(c.usersListComplete)), Number(Boolean(c.cancelRequested)), c.retryAfterAt || null,
    c.lastError || null, Number(Boolean(c.completed)), Number(Boolean(c.retryMode)), Number(c.failedTotal ?? c.failed ?? 0), Number(c.channelFailedTotal ?? Boolean(c.channelFailed)));
}
async function recordCampaignRecipient(env, campaignId, userId, status, error = null, userRecord = null) {
  const write = () => d1Run(env, `INSERT INTO campaign_recipients(campaign_id,user_id,status,error,updated_at)
    VALUES(?,?,?,?,?) ON CONFLICT(campaign_id,user_id) DO UPDATE SET status=excluded.status,error=excluded.error,updated_at=excluded.updated_at`,
    String(campaignId), String(userId), status, error ? String(error).slice(0, 500) : null, Date.now());
  let result = await write();
  if (!result && userRecord && d1Available(env)) {
    const now = Date.now(), firstSeen = Number(userRecord.first_seen || now), lastSeen = Number(userRecord.last_seen || now);
    await d1Run(env, `INSERT OR IGNORE INTO users(telegram_id,first_name,username,blocked,first_seen,last_seen,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`,
      String(userId), String(userRecord.first_name || ""), String(userRecord.username || ""), Number(Boolean(userRecord.blocked)), firstSeen, lastSeen, firstSeen, now);
    result = await write();
  }
  return result;
}

const DEFAULT_CONFIG = {
  welcome: "هلا بيك بقناة H4_T3 🔥\nملفات وشروحات ومحتوى متجدد.\nأرسل رمز المحتوى حتى يصلك مباشرة، أو استخدم الأقسام أدناه:",
  categories: [
    { id: "skins", title: "🎭 السكنات" },
    { id: "reveal", title: "👁️ كشف وراء الحيطان" },
    { id: "other", title: "📦 ملفات متنوعة" }
  ],
  quickLinks: [],
  replyButtons: [
    { id: "rb_report", title: "الإبلاغ عن ملف", action: "report", enabled: true },
    { id: "rb_paid", title: "الملفات المدفوعة", action: "paid", enabled: true },
    { id: "rb_latest_files", title: "آخر الملفات المضافة", action: "latest_files", enabled: true },
    { id: "rb_home", title: "القائمة الرئيسية", action: "home", enabled: true }
  ]
};

let H4_MONITOR_SCHEMA_READY = false;
async function ensureMonitorSchema(env) {
  if (H4_MONITOR_SCHEMA_READY || !d1Available(env)) return H4_MONITOR_SCHEMA_READY;
  try {
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS h4_monitoring_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at INTEGER NOT NULL,
      level TEXT NOT NULL,
      category TEXT NOT NULL,
      action TEXT NOT NULL,
      reason TEXT,
      details TEXT,
      operation_id TEXT,
      repeat_count INTEGER NOT NULL DEFAULT 1
    )`).run();
    await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_h4_monitoring_created ON h4_monitoring_events(created_at)").run();
    try { await env.DB.prepare("ALTER TABLE h4_monitoring_events ADD COLUMN operation_id TEXT").run(); } catch (error) { if (!String(error?.message || error).toLowerCase().includes("duplicate column")) throw error; }
    try { await env.DB.prepare("ALTER TABLE h4_monitoring_events ADD COLUMN repeat_count INTEGER NOT NULL DEFAULT 1").run(); } catch (error) { if (!String(error?.message || error).toLowerCase().includes("duplicate column")) throw error; }
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS h4_code_usage (
      code_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      uses INTEGER NOT NULL DEFAULT 0,
      last_used_at INTEGER NOT NULL,
      PRIMARY KEY(code_id,user_id)
    )`).run();
    await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_h4_code_usage_code ON h4_code_usage(code_id,last_used_at DESC)").run();
    H4_MONITOR_SCHEMA_READY = true;
    return true;
  } catch (error) {
    console.error("Monitoring schema unavailable:", error?.message || error);
    return false;
  }
}
function classifyMonitorError(error) {
  const message = String(error?.message || error || "").toLowerCase();
  if (/telegram|bot api|sendmessage|senddocument|sendphoto|sendvideo/.test(message)) return "telegram";
  if (/database|d1|sqlite|sql/.test(message)) return "database";
  if (/code|رمز|كود/.test(message)) return "codes";
  if (/file|document|ملف/.test(message)) return "files";
  if (/member|subscr|channel|اشتراك|قناة/.test(message)) return "subscription";
  if (/button|keyboard|زر/.test(message)) return "buttons";
  if (/campaign|publish|نشر|حملة/.test(message)) return "publishing";
  return "system";
}

async function monitorLog(env, level, category, action, reason = "", details = null) {
  if (!(await ensureMonitorSchema(env))) return false;
  try {
    const now = Date.now();
    const safeDetails = details ? JSON.stringify(details).slice(0, 1500) : null;
    const cat = String(category).slice(0,50), act = String(action).slice(0,100), why = String(reason || "").slice(0,500);
    const prior = await env.DB.prepare("SELECT id,repeat_count FROM h4_monitoring_events WHERE category=? AND action=? AND reason=? AND created_at>=? ORDER BY created_at DESC LIMIT 1").bind(cat,act,why,now-7*86400000).first();
    if (prior?.id) await env.DB.prepare("UPDATE h4_monitoring_events SET created_at=?,repeat_count=repeat_count+1,details=?,operation_id=? WHERE id=?").bind(now,safeDetails,details?.operation_id ? String(details.operation_id) : null,prior.id).run();
    else await env.DB.prepare("INSERT INTO h4_monitoring_events(created_at,level,category,action,reason,details,operation_id,repeat_count) VALUES(?,?,?,?,?,?,?,1)")
      .bind(now, String(level).slice(0,20), cat, act, why, safeDetails, details?.operation_id ? String(details.operation_id) : null).run();
    return true;
  } catch (error) {
    console.error("Monitoring log write failed:", error?.message || error);
    return false;
  }
}
async function monitorCleanup(env) {
  if (!(await ensureMonitorSchema(env))) return;
  await env.DB.prepare("DELETE FROM h4_monitoring_events WHERE created_at < ?").bind(Date.now() - 7 * 86400000).run();
}
async function runMonitorHealthCheck(env) {
  const checks = {
    kvBinding: Boolean(env?.FILES_KV?.get && env?.FILES_KV?.put),
    d1Binding: d1Available(env),
    botToken: Boolean(env?.BOT_TOKEN),
    adminIds: Boolean(env?.ADMIN_IDS),
    kvRead: false,
    d1Query: false,
    telegramApi: false,
    channelAdmin: false
  };
  try { if (checks.kvBinding) { await env.FILES_KV.get(CONFIG_KEY); checks.kvRead = true; } } catch {}
  try { if (checks.d1Binding) checks.d1Query = Boolean(await d1First(env,"SELECT 1 AS ok")); } catch {}
  let me = null;
  try { if (checks.botToken) { me = await tg(env,"getMe",{}); checks.telegramApi = Boolean(me?.ok && me.result?.id); } } catch {}
  try {
    if (checks.telegramApi) {
      const member = await tg(env,"getChatMember",{chat_id:CHANNEL,user_id:me.result.id});
      checks.channelAdmin = Boolean(member?.ok && ["administrator","creator"].includes(member.result?.status) && member.result?.can_post_messages !== false);
    }
  } catch {}
  const failed = Object.entries(checks).filter(([,ok]) => !ok).map(([name]) => name);
  await monitorLog(env, failed.length ? "medium" : "low", "system", "health_check", failed.length ? `تعذر التحقق من: ${failed.join(", ")}` : "فحص KV وD1 وTelegram وصلاحيات القناة ناجح", checks);
  return { checks, ok: failed.length === 0 };
}
async function exportMonitorReport(env, screen) {
  if (!d1Available(env)) return send(env,screen.chatId,"تصدير السجل يحتاج قاعدة D1.");
  await ensureMonitorSchema(env);
  const rows = await d1All(env,"SELECT created_at,level,category,action,reason,operation_id,repeat_count FROM h4_monitoring_events WHERE created_at>=? ORDER BY created_at DESC LIMIT 2000",Date.now()-7*86400000);
  const safe = value => { let v=String(value ?? ""); if (/^[=+@-]/.test(v)) v="'"+v; return `"${v.replace(/"/g,'""')}"`; };
  const csv = ["الوقت,الخطورة,التصنيف,العملية,السبب,معرّف العملية,عدد التكرار",...(rows||[]).map(r=>[
    new Date(Number(r.created_at)).toLocaleString("en-GB",{timeZone:"Asia/Baghdad"}),r.level,r.category,r.action,r.reason,r.operation_id,r.repeat_count
  ].map(safe).join(","))].join("\n");
  const day = iraqDayKey();
  try {
    const form = new FormData();
    form.append("chat_id",String(screen.chatId));
    form.append("caption",`تقرير مراقبة H4_T3 — آخر 7 أيام (${(rows||[]).length} سجل)`);
    form.append("document",new Blob(["\uFEFF",csv],{type:"text/csv;charset=utf-8"}),`H4_T3_monitor_${day}.csv`);
    const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendDocument`,{method:"POST",body:form});
    const result = await response.json();
    if (!result?.ok) return send(env,screen.chatId,`فشل تصدير التقرير: ${result?.description || "Telegram API error"}`);
    await monitorLog(env,"low","admin","monitor_exported",`تصدير تقرير المراقبة (${(rows||[]).length} سجل)`);
    return result;
  } catch (error) {
    await monitorLog(env,"medium","system","monitor_export_failed",error?.message || String(error));
    return send(env,screen.chatId,"تعذر إنشاء ملف التقرير حالياً.");
  }
}

async function showMonitor(env, screen, kind = "all", searchTerm = "") {
  if (!d1Available(env)) return render(env, screen, "مركز المراقبة يحتاج ربط D1 باسم DB. لم يتم تغيير أي إعدادات.", { inline_keyboard: [[{ text: "⬅️ لوحة الإدارة", callback_data: "adm" }]] });
  await ensureMonitorSchema(env);
  const where = kind === "errors" ? "AND category IN ('telegram','handler','code_delivery','system','database','files','subscription','buttons','publishing','codes')" : kind === "activity" ? "AND category IN ('admin','user')" : "";
  const searchClause = searchTerm ? "AND (category LIKE ? OR action LIKE ? OR reason LIKE ?)" : "";
  const params = [Date.now()-7*86400000];
  if (searchTerm) params.push(`%${searchTerm}%`,`%${searchTerm}%`,`%${searchTerm}%`);
  const rows = await d1All(env, `SELECT created_at,level,category,action,reason,operation_id,repeat_count FROM h4_monitoring_events WHERE created_at>=? ${where} ${searchClause} ORDER BY created_at DESC LIMIT 25`, ...params);
  const out = (rows || []).map((r,i) => `${i+1}. [${r.level}] ${new Date(Number(r.created_at)).toLocaleString("en-GB",{timeZone:"Asia/Baghdad"})}
${r.category} / ${r.action}
السبب: ${String(r.reason || "-").slice(0,180)}
المعرّف: ${r.operation_id || "غير متوفر"} | التكرار: ${r.repeat_count || 1}
المعالجة المقترحة: ${r.category === "telegram" ? "تحقق من صلاحيات البوت واستجابة Telegram وحدود الإرسال." : r.category === "code_delivery" || r.category === "codes" ? "تحقق من تفعيل الكود ووجود المحتوى المرتبط وصحة file_id ثم أعد إرسال الكود." : r.category === "files" ? "تحقق من وجود الملف وحالته وصلاحية الوصول إليه." : r.category === "subscription" ? "تحقق من صلاحية البوت لقراءة عضوية المستخدم في القناة." : r.category === "buttons" ? "تحقق من وظيفة الزر ومحتواه وإعدادات لوحة المفاتيح." : r.category === "publishing" ? "تحقق من إشراف البوت على القناة وصلاحية نشر الرسائل." : r.category === "database" ? "تحقق من ربط D1 والجداول المطلوبة." : r.category === "system" ? "تحقق من ربط KV وD1 والمتغيرات السرية وإعدادات Worker." : "افحص سبب الخطأ والدالة المرتبطة قبل إعادة المحاولة."}`).join("\n\n");
  return render(env, screen, `🛠️ مركز المراقبة — آخر 7 أيام${searchTerm ? `\nبحث: ${searchTerm}` : ""}\n${out || "لا توجد سجلات ضمن هذا التصنيف."}`, { inline_keyboard: [
    [{ text: "الكل", callback_data: "monitor_all" }, { text: "الأخطاء", callback_data: "monitor_errors" }, { text: "العمليات", callback_data: "monitor_activity" }],
    [{ text: "🔍 بحث في السجلات", callback_data: "monitor_search" }, { text: "🔎 فحص النظام الآن", callback_data: "monitor_check" }],
    [{ text: "📥 تصدير تقرير 7 أيام CSV", callback_data: "monitor_export" }],
    [{ text: "⬅️ لوحة الإدارة", callback_data: "adm" }]
  ] });
}

function cleanTelegramUtf8(value) {
  const input = String(value ?? "");
  let output = "";
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) { output += input[i] + input[i + 1]; i++; }
      else output += "\uFFFD";
    } else if (code >= 0xDC00 && code <= 0xDFFF) output += "\uFFFD";
    else output += input[i];
  }
  return output;
}
function sanitizeTelegramPayload(value) {
  if (typeof value === "string") return cleanTelegramUtf8(value);
  if (Array.isArray(value)) return value.map(sanitizeTelegramPayload);
  if (value && typeof value === "object") {
    const clean = {};
    for (const [key, item] of Object.entries(value)) clean[key] = sanitizeTelegramPayload(item);
    if (Array.isArray(clean.inline_keyboard)) clean.inline_keyboard = clean.inline_keyboard.map(row => Array.isArray(row) ? row.map(button => {
      if (!button || typeof button !== "object") return button;
      const next = { ...button };
      if (typeof next.text === "string") next.text = Array.from(next.text).slice(0, 64).join("") || "·";
      return next;
    }) : row);
    return clean;
  }
  return value;
}
async function tg(env, method, body) {
  try {
    const safeBody = sanitizeTelegramPayload(body);
    const res = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/" + method, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(safeBody)
    });
    const data = await res.json();
    if (!data.ok) {
      console.error(method, data.description);
      await monitorLog(env, Number(data.error_code || 0) >= 500 || Number(data.error_code || 0) === 429 ? "medium" : "low", "telegram", method, data.description || "telegram_api_error", { error_code: data.error_code || null });
    }
    return data;
  } catch (error) {
    console.error("Telegram request failed:", method, error);
    return { ok: false, error_code: 503, description: "telegram_network_error" };
  }
}

async function send(env, chatId, text, keyboard) {
  return tg(env, "sendMessage", {
    chat_id: chatId,
    text: String(text).slice(0, 4000),
    ...(keyboard ? { reply_markup: keyboard } : {})
  });
}

// تعديل رسالة القائمة بدلاً من إرسال رسالة جديدة.
async function editMenu(env, chatId, messageId, text, keyboard) {
  const result = await tg(env, "editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text: String(text).slice(0, 4000),
    ...(keyboard ? { reply_markup: keyboard } : {})
  });

  if (
    !result.ok &&
    !String(result.description || "").includes("message is not modified")
  ) {
    console.error("Menu edit failed:", result.description);
  }

  return result;
}

async function render(env, screen, text, keyboard) {
  if (screen?.messageId) {
    const result = await editMenu(
      env,
      screen.chatId,
      screen.messageId,
      text,
      keyboard
    );

    if (result.ok ||
        String(result.description || "").includes("message is not modified")) {
      return result;
    }
  }

  // إذا تعذر تعديل الرسالة أو لم تكن هناك رسالة سابقة،
  // ننشئ رسالة جديدة ونحدّث معرّف القائمة.
  const result = await send(env, screen.chatId, text, keyboard);
  if (result.ok && result.result?.message_id) {
    screen.messageId = result.result.message_id;
    await saveScreen(env, screen.userId, screen);
  }
  return result;
}

async function answerCallback(env, callbackId, text = "") {
  return tg(env, "answerCallbackQuery", {
    callback_query_id: callbackId,
    ...(text ? { text } : {})
  });
}

function isAdmin(env, userId) {
  return String(env.ADMIN_IDS || "")
    .split(",")
    .map(x => x.trim())
    .includes(String(userId));
}

async function config(env) {
  try {
    const saved = await env.FILES_KV.get(CONFIG_KEY, "json");
    if (saved && Array.isArray(saved.categories)) {
      if (!Array.isArray(saved.quickLinks)) saved.quickLinks = [];
      if (!Array.isArray(saved.replyButtons)) saved.replyButtons = structuredClone(DEFAULT_CONFIG.replyButtons);
      saved.replyButtons = saved.replyButtons.filter(b => !["مشاركة البوت", "الدعم والمساعدة", "المساعدة"].includes(String(b.title || "").trim()));
      if (!saved.latestFilesButtonMigrated) {
        saved.latestFilesButtonMigrated = true;
        const hasLatest = saved.replyButtons.some(b => b.id === "rb_latest_files" || b.action === "latest_files");
        const wasRemoved = (saved.removedReplyButtonTitles || []).includes("آخر الملفات المضافة");
        if (!hasLatest && !wasRemoved) saved.replyButtons.push({ id: "rb_latest_files", title: "آخر الملفات المضافة", action: "latest_files", enabled: true });
      }
      if (saved.welcome === "هلا بيك بقناة H4_T3 🔥\nاختار القسم اللي تريده:") saved.welcome = DEFAULT_CONFIG.welcome;
      if (!Number.isInteger(saved.replyColumns) || saved.replyColumns < 1 || saved.replyColumns > 3) saved.replyColumns = 2;
      return saved;
    }
    const initial = structuredClone(DEFAULT_CONFIG);
    // Initial persistence is best-effort; it must never block /start.
    try { await env.FILES_KV.put(CONFIG_KEY, JSON.stringify(initial)); }
    catch (error) { console.error("Initial config save failed:", error?.message || error); }
    return initial;
  } catch (error) {
    console.error("Config read failed; using defaults:", error?.message || error);
    return structuredClone(DEFAULT_CONFIG);
  }
}

async function saveConfig(env, cfg) {
  return env.FILES_KV.put(CONFIG_KEY, JSON.stringify(cfg));
}

let H4_CONTENT_SCHEMA_READY = false;
async function ensureContentStore(env) {
  if (!d1Available(env)) throw new Error("D1 binding DB is required for content storage");
  if (H4_CONTENT_SCHEMA_READY) return;
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS h4_content_store (store_key TEXT PRIMARY KEY, json_value TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT (unixepoch()*1000))").run();
  H4_CONTENT_SCHEMA_READY = true;
}
async function readContentJson(env, key, legacyKvKey, fallbackValue) {
  await ensureContentStore(env);
  const row = await env.DB.prepare("SELECT json_value FROM h4_content_store WHERE store_key=?").bind(key).first();
  if (row && typeof row.json_value === "string") return JSON.parse(row.json_value);
  if (legacyKvKey && env.FILES_KV) {
    const legacy = await env.FILES_KV.get(legacyKvKey, "json");
    if (legacy !== null && legacy !== undefined) {
      await writeContentJson(env, key, legacy);
      return legacy;
    }
  }
  return fallbackValue;
}
async function writeContentJson(env, key, value) {
  await ensureContentStore(env);
  const json = JSON.stringify(value);
  await env.DB.prepare("INSERT INTO h4_content_store(store_key,json_value,updated_at) VALUES(?,?,?) ON CONFLICT(store_key) DO UPDATE SET json_value=excluded.json_value,updated_at=excluded.updated_at").bind(key, json, Date.now()).run();
  return true;
}

async function getItems(env, id) {
  return (await readContentJson(env, "items:" + id, "items:" + id, [])) || [];
}
async function saveItems(env, id, items) {
  return writeContentJson(env, "items:" + id, items);
}
async function getFiles(env, id) {
  return (await readContentJson(env, "files:" + id, "files:" + id, [])) || [];
}
async function saveFiles(env, id, files) {
  return writeContentJson(env, "files:" + id, files);
}

async function getState(env, userId) {
  return env.FILES_KV.get(`state:${userId}`, "json");
}

async function setState(env, userId, state) {
  return env.FILES_KV.put(`state:${userId}`, JSON.stringify(state), {
    expirationTtl: 3600
  });
}

async function clearState(env, userId) {
  return env.FILES_KV.delete(`state:${userId}`);
}

async function saveScreen(env, userId, screen) {
  try {
    const key = `screen:${userId}`;
    const old = await env.FILES_KV.get(key, "json");
    const sameMessage = old && String(old.chatId) === String(screen.chatId) &&
      Number(old.messageId || 0) === Number(screen.messageId || 0);
    if (sameMessage && Date.now() - Number(old.savedAt || 0) < 6 * 60 * 60 * 1000) return;
    return await env.FILES_KV.put(key, JSON.stringify({ ...screen, savedAt: Date.now() }), {
      expirationTtl: 86400
    });
  } catch (error) {
    console.error("saveScreen failed:", error?.message || error);
    await notifyIfKvQuota(env,error,"save_screen");
  }
}

async function getScreen(env, userId) {
  return env.FILES_KV.get(`screen:${userId}`, "json");
}

async function trackUser(env, user) {
  if (!user?.id) return { isNew: false };
  const key = `user:${user.id}`;
  const now = Date.now();
  const kvInterval = 24 * 60 * 60 * 1000;
  const d1Interval = 6 * 60 * 60 * 1000;
  let old = null;
  try { old = await env.FILES_KV.get(key, "json"); }
  catch (error) { console.error("trackUser KV read failed:", error?.message || error); }
  const firstName = user.first_name || old?.first_name || "";
  const username = user.username || old?.username || "";
  const profileChanged = Boolean(old && (old.first_name !== firstName || old.username !== username));
  const lastKvWrite = Number(old?.last_seen || 0);
  // D1 reads are cheap and preserve accurate activity windows; writes are throttled to once per six hours.
  const priorD1 = d1Available(env) ? await d1First(env, "SELECT telegram_id,first_seen,last_seen,blocked,first_name,username FROM users WHERE telegram_id=?", String(user.id)) : null;
  const isNew = !old && !priorD1;
  const firstSeen = Number(old?.first_seen || priorD1?.first_seen || now);
  const blocked = Boolean(old?.blocked || Number(priorD1?.blocked || 0));
  const shouldSyncD1 = d1Available(env) && (!priorD1 || profileChanged || now - Number(priorD1.last_seen || 0) >= d1Interval);
  if (shouldSyncD1) {
    await d1Run(env, `INSERT INTO users(telegram_id,first_name,username,blocked,first_seen,last_seen,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(telegram_id) DO UPDATE SET
      first_name=excluded.first_name,username=excluded.username,last_seen=excluded.last_seen,
      blocked=MAX(users.blocked,excluded.blocked),updated_at=excluded.updated_at`,
      String(user.id), firstName, username, Number(blocked), firstSeen, now, now, now);
  }
  if (isNew || !old || profileChanged || now - lastKvWrite >= kvInterval) {
    try { await env.FILES_KV.put(key, JSON.stringify({ id: user.id, first_name: firstName, username, blocked, first_seen: firstSeen, last_seen: now })); }
    catch (error) { console.error("trackUser KV write failed; continuing:", error?.message || error); await notifyIfKvQuota(env,error,"track_user"); }
  }
  return { isNew };
}

async function subscribed(env, userId) {
  if (isAdmin(env, userId)) return true;

  const r = await tg(env, "getChatMember", {
    chat_id: CHANNEL,
    user_id: userId
  });

  if (!r.ok) {
    if (Number(r.error_code || 0) === 429 || Number(r.error_code || 0) >= 500 || r.description === "telegram_network_error") return null;
    return false;
  }
  const s = r.result.status;
  return s === "creator" || s === "administrator" || s === "member" ||
    (s === "restricted" && r.result.is_member === true);
}

function mainKeyboard(cfg, admin) {
  const rows = [];
  if (cfg.categories?.length) {
    rows.push(cfg.categories.slice(0, 3).map(c => ({
      text: c.title, callback_data: `cat:${c.id}`
    })));
    for (let i = 3; i < cfg.categories.length; i++) {
      rows.push([{ text: cfg.categories[i].title, callback_data: `cat:${cfg.categories[i].id}` }]);
    }
  }
  for (const item of (cfg.quickLinks || [])) {
    rows.push([item.type === "url"
      ? { text: item.title, url: item.content }
      : { text: item.title, callback_data: `quick:${item.id}` }]);
  }
  rows.push([{ text: "🧰 خدمات البوت", callback_data: "user_tools" }]);
  if (admin) rows.push([{ text: "⚙️ لوحة الإدارة", callback_data: "adm" }]);
  rows.push([{ text: "💎 الملفات المدفوعة", url: OWNER_URL }]);
  return { inline_keyboard: rows };
}

async function showMain(env, screen) {
  const cfg = await config(env);
  return render(
    env,
    screen,
    cfg.welcome || DEFAULT_CONFIG.welcome,
    mainKeyboard(cfg, isAdmin(env, screen.userId))
  );
}

async function requireSubscription(env, screen) {
  const status = await subscribed(env, screen.userId);
  if (status === true) return true;
  if (status === null) {
    await render(env, screen, "تعذر التحقق من اشتراكك حالياً بسبب اتصال مؤقت. اضغط إعادة التحقق بعد قليل.", { inline_keyboard: [[{ text: "🔄 إعادة التحقق", callback_data: "retry_start" }]] });
    return false;
  }
  await render(env, screen, "حتى تستخدم البوت، اشترك بالقناة أولاً 👇", {
    inline_keyboard: [
      [{ text: "📢 الاشتراك بالقناة", url: CHANNEL_URL }],
      [{ text: "✅ تحققت من الاشتراك", callback_data: "check_sub" }]
    ]
  });
  return false;
}

function findCategory(cfg, id) {
  return cfg.categories.find(c => c.id === id);
}

function makeId(prefix) {
  return prefix + crypto.randomUUID().replaceAll("-", "").slice(0, 7);
}

const CODES_KEY = "content:codes:v1";
function normalizeAccessCode(value) {
  return String(value || "").normalize("NFKC").trim().toLocaleLowerCase("ar").replace(/\s+/g, " ");
}
async function getContentCodes(env) {
  const rows = await readContentJson(env, "codes", CODES_KEY, []);
  return Array.isArray(rows) ? rows.filter(x => String(x.id) !== "k360a8af") : [];
}
async function saveContentCodes(env, rows) {
  return writeContentJson(env, "codes", rows);
}

const CODE_CONTENT_PREFIX = "content:bundle:";
async function loadCodeBundle(env, id) {
  if (!id) return null;
  return readContentJson(env, "bundle:" + id, CODE_CONTENT_PREFIX + id, null);
}
async function saveCodeBundle(env, bundle) {
  return writeContentJson(env, "bundle:" + bundle.id, bundle);
}
async function sendCodeBundle(env, screen, bundle, channelPostUrl = null) {
  if (!bundle || !Array.isArray(bundle.parts) || !bundle.parts.length) return { ok: false, description: "empty_code_bundle" };
  const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(channelPostUrl || `https://t.me/${BOT_USERNAME}`)}`;
  let last = { ok: true };
  for (let i = 0; i < bundle.parts.length; i++) {
    const part = bundle.parts[i];
    const markup = i === bundle.parts.length - 1 ? { inline_keyboard: [[{ text: "📤 مشاركة المنشور", url: shareUrl }]] } : undefined;
    if (part.type === "text") last = await tg(env, "sendMessage", { chat_id: screen.chatId, text: String(part.text || "").slice(0,4000), ...(markup ? { reply_markup: markup } : {}) });
    else if (part.type === "photo") last = await tg(env, "sendPhoto", { chat_id: screen.chatId, photo: part.file_id, ...(part.caption ? { caption: String(part.caption).slice(0,1024) } : {}), ...(markup ? { reply_markup: markup } : {}) });
    else if (part.type === "video") last = await tg(env, "sendVideo", { chat_id: screen.chatId, video: part.file_id, ...(part.caption ? { caption: String(part.caption).slice(0,1024) } : {}), ...(markup ? { reply_markup: markup } : {}) });
    else if (part.type === "document") last = await tg(env, "sendDocument", { chat_id: screen.chatId, document: part.file_id, ...(part.caption ? { caption: String(part.caption).slice(0,1024) } : {}), ...(markup ? { reply_markup: markup } : {}) });
    else if (part.type === "audio") last = await tg(env, "sendAudio", { chat_id: screen.chatId, audio: part.file_id, ...(part.caption ? { caption: String(part.caption).slice(0,1024) } : {}), ...(markup ? { reply_markup: markup } : {}) });
    else if (part.type === "voice") last = await tg(env, "sendVoice", { chat_id: screen.chatId, voice: part.file_id, ...(markup ? { reply_markup: markup } : {}) });
    else if (part.type === "animation") last = await tg(env, "sendAnimation", { chat_id: screen.chatId, animation: part.file_id, ...(part.caption ? { caption: String(part.caption).slice(0,1024) } : {}), ...(markup ? { reply_markup: markup } : {}) });
    else last = { ok: false, description: `unsupported_bundle_part:${part.type}` };
    if (!last?.ok) {
      console.error("Code bundle delivery failed:", { bundleId: bundle.id, part: i, type: part.type, reason: last?.description || "unknown" });
      return last;
    }
  }
  return last;
}
async function publishCodeAnnouncement(env, screen, codeId, state) {
  const codes = await getContentCodes(env), code = codes.find(x => x.id === codeId);
  if (!code) { await clearState(env, screen.userId); return send(env, screen.chatId, "الكود غير موجود."); }
  if (!(await canPostToChannel(env))) return render(env, screen, "لا أستطيع النشر بالقناة. تأكد أن البوت مشرف في @H4_T3 ولديه صلاحية نشر الرسائل.", { inline_keyboard: [[{ text: "رجوع", callback_data: `code_edit:${codeId}` }]] });
  const caption = String(state.postText || "").trim();
  const media = Array.isArray(state.media) ? state.media : [];
  const botUrl = `https://t.me/${BOT_USERNAME}`;
  const button = { inline_keyboard: [[{ text: "📥 الحصول على المحتوى", url: botUrl }]] };
  const footer = "\n\n@H4_T3_Files_Bot";
  let postMessageId = null;
  if (media.length === 1) {
    const m = media[0], cap = `${caption}${caption ? "\n\n" : ""}أرسل الرمز للبوت: ${code.code}${footer}`.slice(0, 1000);
    const method = m.type === "photo" ? "sendPhoto" : "sendVideo";
    const field = m.type === "photo" ? "photo" : "video";
    const r = await tg(env, method, { chat_id: CHANNEL, [field]: m.file_id, caption: cap, reply_markup: button });
    if (!r.ok) return render(env, screen, `فشل نشر المنشور: ${r.description || "خطأ من تيليغرام"}`, { inline_keyboard: [[{ text: "رجوع", callback_data: `code_edit:${codeId}` }]] });
    postMessageId = r.result?.message_id;
  } else if (media.length > 1) {
    const group = media.slice(0,10).map((m,i) => ({ type:m.type, media:m.file_id, ...(i===0 ? { caption:`${caption}${caption ? "\n\n" : ""}أرسل الرمز للبوت: ${code.code}${footer}`.slice(0,1000) } : {}) }));
    const r = await tg(env, "sendMediaGroup", { chat_id: CHANNEL, media: group });
    if (!r.ok) return render(env, screen, `فشل نشر الوسائط: ${r.description || "خطأ من تيليغرام"}`, { inline_keyboard: [[{ text: "رجوع", callback_data: `code_edit:${codeId}` }]] });
    postMessageId = r.result?.[0]?.message_id;
    const note = await tg(env, "sendMessage", { chat_id: CHANNEL, text: `للحصول على المحتوى أرسل هذا الرمز إلى البوت:\n${code.code}`, reply_markup: button });
    if (!note.ok) return render(env, screen, "تم نشر الوسائط، لكن تعذر نشر رسالة الرمز والزر. أعد نشر رسالة الرمز من لوحة النشر.");
  } else {
    const r = await tg(env, "sendMessage", { chat_id: CHANNEL, text: `${caption}${footer}\n\nللحصول على المحتوى أرسل إلى البوت: ${code.code}`, reply_markup: button });
    if (!r.ok) return render(env, screen, `فشل نشر المنشور: ${r.description || "خطأ من تيليغرام"}`, { inline_keyboard: [[{ text: "رجوع", callback_data: `code_edit:${codeId}` }]] });
    postMessageId = r.result?.message_id;
  }
  const postUrl = postMessageId ? `https://t.me/H4_T3/${postMessageId}` : null;
  code.channelPostUrl = postUrl;
  code.lastPublishedAt = Date.now();
  await saveContentCodes(env, codes);
  if (code.targetType === "file") {
    const found = await locateFile(env, code.targetId);
    if (found) { found.file.channelPostUrl = postUrl; await saveLocatedFile(env, found); }
  }
  await clearState(env, screen.userId);
  return render(env, screen, `تم نشر المنشور بالقناة وربطه بالكود «${code.code}».\n${postUrl || "تعذر استخراج رابط المنشور."}`, { inline_keyboard: [[{ text: "إدارة الكود", callback_data: `code_edit:${codeId}` }], [{ text: "قائمة الأكواد", callback_data: "codes_admin" }]] });
}
async function showCodesAdmin(env, screen, page = 0) {
  const rows = await getContentCodes(env), pageSize = 50;
  const statsRows = d1Available(env) ? await d1All(env, "SELECT s.code_id,s.uses,COUNT(u.user_id) AS users FROM h4_code_stats s LEFT JOIN h4_code_usage u ON u.code_id=s.code_id GROUP BY s.code_id") : [];
  const usageMap = new Map((statsRows || []).map(row => [String(row.code_id), { uses: Number(row.uses || 0), users: Number(row.users || 0) }]));
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  page = Math.max(0, Math.min(pages - 1, Number(page) || 0));
  const visible = rows.slice(page * pageSize, (page + 1) * pageSize);
  const buttons = visible.map(x => [{ text: `${x.active ? "🟢" : "⚪"} ${String(x.code).slice(0,22)} — ${String(x.title || x.targetType).slice(0,20)} (${Number(usageMap.get(String(x.id))?.uses ?? x.uses ?? 0)} استخدام / ${Number(usageMap.get(String(x.id))?.users || 0)} شخص)`, callback_data: `code_edit:${x.id}` }]);
  if (pages > 1) buttons.push([{ text: "⬅️ السابق", callback_data: `codes_page:${Math.max(0,page-1)}` }, { text: `صفحة ${page+1}/${pages}`, callback_data: `codes_page:${page}` }, { text: "التالي ➡️", callback_data: `codes_page:${Math.min(pages-1,page+1)}` }]);
  buttons.push([{ text: "➕ إضافة كود", callback_data: "code_add" }]);
  buttons.push([{ text: "⬅️ لوحة الإدارة", callback_data: "adm" }]);
  return render(env, screen, `🔐 إدارة الأكواد\nعدد الأكواد: ${rows.length}\nالصفحة: ${page+1}/${pages}\nكل كود يعمل مباشرة من المحادثة بعد التحقق من الاشتراك.`, { inline_keyboard: buttons });
}
async function showCodeDetails(env, screen, id) {
  const rows = await getContentCodes(env), code = rows.find(x => x.id === id);
  if (!code) return showCodesAdmin(env, screen);
  const target = code.targetType === "file" ? "ملف" : code.targetType === "bundle" ? "محتوى متعدد الرسائل" : "شرح/محتوى";
  let targetTitle = "غير معروف";
  if (code.targetType === "file") { const linked = await locateFile(env,code.targetId); targetTitle = linked?.file?.title || "الملف غير موجود"; }
  else if (code.targetType === "item") { const linkedItems = await getItems(env,code.categoryId); targetTitle = linkedItems.find(x=>x.id===code.targetId)?.title || "المحتوى غير موجود"; }
  else if (code.targetType === "bundle") { const bundle = await loadCodeBundle(env,code.contentId); targetTitle = bundle ? `${bundle.parts?.length || 0} أجزاء — ${code.contentId}` : "المحتوى غير موجود"; }
  const usageSummary = d1Available(env) ? await d1First(env, "SELECT COALESCE((SELECT uses FROM h4_code_stats WHERE code_id=?), ?) AS uses, (SELECT COUNT(*) FROM h4_code_usage WHERE code_id=?) AS users", String(id), Number(code.uses || 0), String(id)) : null;
  const totalUses = Number(usageSummary?.uses ?? code.uses ?? 0);
  const uniqueUsers = Number(usageSummary?.users || 0);
  return render(env, screen, `🔐 الكود: ${code.code}\nالعنوان: ${code.title || "بدون عنوان"}\nالنوع: ${target}\nالمحتوى المرتبط: ${targetTitle}\nتاريخ الإنشاء: ${code.createdAt ? new Date(Number(code.createdAt)).toLocaleString("en-GB", {timeZone:"Asia/Baghdad"}) : "غير متوفر"}\nالحالة: ${code.active ? "مفعّل" : "معطّل"}\nالاستخدامات: ${totalUses} | عدد المستخدمين: ${uniqueUsers}\nالحد الكلي: ${Number(code.maxUses || 0) || "غير محدود"}\nحد المستخدم: ${Number(code.perUserLimit || 0) || "غير محدود"}\nالصلاحية: ${code.expiresAt ? new Date(Number(code.expiresAt)).toLocaleString("en-GB", { timeZone: "Asia/Baghdad" }) : "غير محدودة"}\nنطاق الوصول: ${code.audience === "selected" ? "مستخدمون محددون" : "جميع المشتركين"}\nآخر استخدام: ${code.lastUsedAt ? new Date(code.lastUsedAt).toLocaleString("en-GB", { timeZone: "Asia/Baghdad" }) : "لم يستخدم بعد"}`, { inline_keyboard: [
    [{ text: code.active ? "⏸️ تعطيل الكود" : "▶️ تفعيل الكود", callback_data: `code_toggle:${id}` }],
    [{ text: "✏️ تغيير الكود", callback_data: `code_rename:${id}` }],
    [{ text: "⚙️ إعدادات الوصول", callback_data: `code_settings:${id}` }],
    [{ text: "👥 المستخدمون الذين استخدموا الكود", callback_data: `code_users:${id}` }],
    ...(code.targetType === "bundle" ? [[{ text: "📝 تعديل المحتوى المرتبط", callback_data: `code_content_edit:${id}` }]] : []),
    [{ text: "📢 إنشاء منشور للقناة", callback_data: `code_publish:${id}` }],
    [{ text: "🗑️ حذف الكود نهائياً", callback_data: `code_deleteask:${id}` }],
    [{ text: "⬅️ قائمة الأكواد", callback_data: "codes_admin" }]
  ] });
}
async function sendCodeItem(env, screen, item, channelPostUrl = null) {
  const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(channelPostUrl || `https://t.me/${BOT_USERNAME}`)}`;
  const shareMarkup = { inline_keyboard: [[{ text: "📤 مشاركة المنشور", url: shareUrl }]] };
  if (!item) return { ok: false, description: "code_item_missing" };
  if (item.type === "text" || item.type === "url") return tg(env, "sendMessage", { chat_id: screen.chatId, text: String(item.content || "").slice(0,4000), reply_markup: shareMarkup });
  if (item.type === "photo" && item.file_id) return tg(env, "sendPhoto", { chat_id: screen.chatId, photo: item.file_id, caption: item.caption || item.title || "", reply_markup: shareMarkup });
  if (item.type === "video" && item.file_id) return tg(env, "sendVideo", { chat_id: screen.chatId, video: item.file_id, caption: item.caption || item.title || "", reply_markup: shareMarkup });
  if (item.type === "document" && item.file_id) return tg(env, "sendDocument", { chat_id: screen.chatId, document: item.file_id, caption: item.caption || item.title || "", reply_markup: shareMarkup });
  return { ok: false, description: "unsupported_item_type" };
}
async function processAccessCode(env, screen, rawCode) {
  const normalized = normalizeAccessCode(rawCode);
  if (!normalized || normalized.length > 80) return send(env, screen.chatId, "الكود غير صحيح. تأكد من كتابته وحاول مرة ثانية.");
  const codes = await getContentCodes(env);
  const matched = codes.find(x => normalizeAccessCode(x.code) === normalized);
  if (matched && matched.active === false) return send(env, screen.chatId, "هذا الكود معطّل حالياً. راجع القناة لاحقاً أو تواصل مع الإدارة.");
  const entry = matched;
  if (!entry) return send(env, screen.chatId, "ماكو ملف بهذا الكود حالياً. تابع القناة حتى توصلك الملفات والرموز الجديدة.", { inline_keyboard: [[{ text: "📢 متابعة قناة ملفات تانجيرو", url: CHANNEL_URL }]] });
  if (entry?.expiresAt && Date.now() > Number(entry.expiresAt)) return send(env, screen.chatId, "انتهت صلاحية هذا الكود.");
  if (entry?.audience === "selected" && !(entry.allowedUserIds || []).map(String).includes(String(screen.userId))) return send(env, screen.chatId, "هذا الكود غير مخصص لحسابك.");
  const userUseKey = entry ? `code_user_uses:${entry.id}:${screen.userId}` : null;
  let userUses = 0;
  const usageD1Ready = d1Available(env) && await ensureMonitorSchema(env) && await ensureSystemSchema(env);
  if (usageD1Ready && entry) {
    await env.DB.prepare("INSERT OR IGNORE INTO h4_code_stats(code_id,uses,last_used_at) VALUES(?,?,?)").bind(String(entry.id),Number(entry.uses || 0),Number(entry.lastUsedAt || 0) || null).run();
  }
  if (entry?.maxUses) {
    if (!usageD1Ready) return send(env,screen.chatId,"تعذر التحقق من حد استخدام الكود حالياً. حاول لاحقاً.");
    const stats = await d1First(env,"SELECT uses FROM h4_code_stats WHERE code_id=?",String(entry.id));
    if (Number(stats?.uses ?? entry.uses ?? 0) >= Number(entry.maxUses)) return send(env, screen.chatId, "وصل هذا الكود إلى الحد الأقصى للاستخدام.");
  }
  if (entry?.perUserLimit) {
    if (usageD1Ready) {
      try {
        const usage = await env.DB.prepare("SELECT uses FROM h4_code_usage WHERE code_id=? AND user_id=?").bind(String(entry.id),String(screen.userId)).first();
        const fallbackUses = Number(await env.FILES_KV.get(userUseKey) || 0);
        userUses = Math.max(Number(usage?.uses || 0),fallbackUses);
      } catch (error) {
        await monitorLog(env,"medium","database","code_limit_check_failed",error?.message || String(error),{code_id:entry.id});
        return send(env,screen.chatId,"تعذر التحقق من حد استخدام الكود حالياً. لم يتم إرسال المحتوى؛ حاول لاحقاً.");
      }
    } else userUses = Number(await env.FILES_KV.get(userUseKey) || 0);
  }
  if (entry?.perUserLimit && userUses >= Number(entry.perUserLimit)) return send(env, screen.chatId, "وصلت إلى الحد المسموح لاستخدام هذا الكود.");
  let result;
  if (entry.targetType === "file") {
    const found = await locateFile(env, entry.targetId);
    if (!found || found.file.newSystem !== true || !isPublished(found.file) || (found.file.expiresAt && Date.now() > Number(found.file.expiresAt))) { await send(env,screen.chatId,"الملف المرتبط بهذا الكود غير متوفر حالياً. تابع القناة حتى توصلك الملفات والرموز الجديدة.", { inline_keyboard: [[{ text: "📢 متابعة قناة ملفات تانجيرو", url: CHANNEL_URL }]] }); return { ok: false, description: "code_file_missing" }; }
    result = await sendManagedDocument(env, screen, found);
    if (result?.ok) {
      found.file.accessUses = Number(found.file.accessUses || 0) + 1;
      addDailyFileMetric(found.file, "codes");
      await recordFileMetric(env, found.file.id, "codes");
      try { await saveLocatedFile(env, found); } catch (error) { console.error("Code file metric KV save failed:",error?.message || error); await notifyIfKvQuota(env,error,"code_file_metric"); }
    }
  } else if (entry.targetType === "item") {
    const items = await getItems(env, entry.categoryId);
    const item = items.find(x => x.id === entry.targetId);
    if (!item) result = { ok: false, description: "code_item_missing" };
    else result = await sendCodeItem(env, screen, item, entry.channelPostUrl);
  } else if (entry.targetType === "bundle") {
    const bundle = await loadCodeBundle(env, entry.contentId);
    result = await sendCodeBundle(env, screen, bundle, entry.channelPostUrl);
  } else {
    await send(env, screen.chatId, "نوع المحتوى المرتبط بهذا الكود غير مدعوم. أبلغ الإدارة.");
    return { ok: false, description: "unsupported_code_target" };
  }
  if (result && result.ok === false) {
    const reason = result.description || "unknown_delivery_error";
    await monitorLog(env, "medium", "code_delivery", "send_failed", reason, { code_id: entry.id });
    const failureText = reason === "code_item_missing" || reason === "empty_code_bundle" ? "المحتوى المرتبط بهذا الكود غير موجود أو فارغ. أبلغ الإدارة." : reason === "code_file_missing" ? "هذا الملف غير متاح حالياً. أبلغ الإدارة؛ لم تُحتسب المحاولة." : "تعذر إرسال المحتوى حالياً بسبب مشكلة مؤقتة. لم تُحتسب هذه المحاولة؛ أعد إرسال الكود بعد قليل.";
    return send(env, screen.chatId, failureText);
  }
  if (result?.ok) {
    entry.uses = Number(entry.uses || 0) + 1;
    entry.lastUsedAt = Date.now();
    if (usageD1Ready) {
      try {
        await env.DB.batch([
          env.DB.prepare("INSERT INTO h4_code_stats(code_id,uses,last_used_at) VALUES(?,1,?) ON CONFLICT(code_id) DO UPDATE SET uses=uses+1,last_used_at=excluded.last_used_at").bind(String(entry.id),Date.now()),
          env.DB.prepare("INSERT INTO h4_code_usage(code_id,user_id,uses,last_used_at) VALUES(?,?,1,?) ON CONFLICT(code_id,user_id) DO UPDATE SET uses=uses+1,last_used_at=excluded.last_used_at").bind(String(entry.id),String(screen.userId),Date.now())
        ]);
      } catch (error) { console.error("Code usage D1 write failed:",error?.message || error); await monitorLog(env,"medium","database","code_usage_write_failed",error?.message || String(error),{code_id:entry.id}); }
    }
    await monitorLog(env,"low","user","code_delivered",`استخدام الكود ${entry.code}`,{code_id:entry.id});
  }
  return result;
}
async function showReplyButtonsAdmin(env, screen) {
  const cfg = await config(env), list = cfg.replyButtons || [];
  const rows = list.map((x, i) => [{ text: `${i + 1}. ${x.enabled === false ? "⚪" : "🟢"} ${x.title}`, callback_data: `reply_edit:${x.id}` }]);
  rows.push([{ text: "➕ إضافة زر", callback_data: "reply_add" }]);
  rows.push([{ text: `↔️ عدد الأزرار في الصف: ${Number(cfg.replyColumns || 2)}`, callback_data: "reply_columns" }]);
  rows.push([{ text: "⬅️ لوحة الإدارة", callback_data: "adm" }]);
  return render(env, screen, "⌨️ إدارة القائمة السفلية\nهذه الأزرار تظهر أسفل المحادثة ويمكنك تعديلها وترتيبها وإخفاؤها.", { inline_keyboard: rows });
}
async function showReplyButtonDetails(env, screen, id) {
  const cfg = await config(env), b = (cfg.replyButtons || []).find(x => x.id === id);
  if (!b) return showReplyButtonsAdmin(env, screen);
  return render(env, screen, `الزر: ${b.title}\nالوظيفة: ${b.action}\nالحالة: ${b.enabled === false ? "مخفي" : "ظاهر"}`, { inline_keyboard: [
    [{ text: "✏️ تغيير الاسم", callback_data: `reply_rename:${id}` }],
    [{ text: "🔧 تغيير الوظيفة", callback_data: `reply_action:${id}` }],
    [{ text: b.enabled === false ? "👁️ إظهار" : "🙈 إخفاء", callback_data: `reply_toggle:${id}` }],
    [{ text: "⬆️", callback_data: `reply_move:${id}:up` }, { text: "⬇️", callback_data: `reply_move:${id}:down` }],
    [{ text: "🗑️ حذف", callback_data: `reply_delete:${id}` }],
    [{ text: "⬅️ القائمة السفلية", callback_data: "reply_admin" }]
  ] });
}
async function executeSafeCommand(env, screen, rawCommand) {
  const raw = String(rawCommand || "").trim();
  const [head, ...tail] = raw.split(/\s+/);
  const arg = tail.join(" ").trim();
  const command = head.toLowerCase();
  if (["/menu", "menu", "الرئيسية"].includes(command)) { await showOneTimeReplyKeyboard(env,screen.chatId,screen.userId); return showMain(env, screen); }
  if (["/request", "طلب"].includes(command)) return askForText(env, screen, { action: "user_request" }, REQUEST_TEXT);
  if (["/report", "إبلاغ"].includes(command)) return askForText(env, screen, { action: "user_report" }, "اكتب اسم الملف وسبب الإبلاغ عنه:");
  if (["/paid", "مدفوع"].includes(command)) return render(env, screen, PAID_TEXT, { inline_keyboard: [[{ text: "💎 تواصل لشراء الملفات", url: OWNER_URL }]] });
  if (["/services", "خدمات"].includes(command)) return userToolsKeyboard(env, screen);
  if (["/section", "قسم"].includes(command)) return arg ? showCategoryExtended(env, screen, arg) : send(env, screen.chatId, "استخدم: /section skins");
  if (["/code", "كود"].includes(command)) return arg ? processAccessCode(env, screen, arg) : send(env, screen.chatId, "استخدم: /code ثم اكتب الرمز بعده.");
  if (["/url", "رابط"].includes(command)) return /^https?:\/\/\S+$/i.test(arg) ? render(env, screen, "فتح الرابط:", { inline_keyboard: [[{ text: "فتح", url: arg }]] }) : send(env, screen.chatId, "الرابط غير صالح.");
  if (["/text", "نص"].includes(command)) return arg ? send(env, screen.chatId, arg) : send(env, screen.chatId, "استخدم: /text النص الذي تريد إرساله.");
  if (["/admin", "إدارة"].includes(command)) return isAdmin(env, screen.userId) ? showAdmin(env, screen) : send(env, screen.chatId, "هذا الأمر للإدارة فقط.");
  if (["/monitor", "مراقبة"].includes(command)) return isAdmin(env, screen.userId) ? showMonitor(env, screen, "all") : send(env, screen.chatId, "هذا الأمر للإدارة فقط.");
  return send(env, screen.chatId, "الأمر غير معروف. الأوامر المتاحة: /menu /request /report /paid /services /code.");
}

async function routeReplyButton(env, screen, button) {
  if (button.action === "home") return showMain(env, screen);
  if (button.action === "report") return askForText(env, screen, { action: "user_report" }, "اكتب اسم الملف وسبب الإبلاغ عنه:");
  if (button.action === "request") return askForText(env, screen, { action: "user_request" }, REQUEST_TEXT);
  if (button.action === "paid") return render(env, screen, PAID_TEXT, { inline_keyboard: [[{ text: "💎 تواصل لشراء الملفات", url: OWNER_URL }], [{ text: "⬅️ رجوع", callback_data: "menu" }]] });
  if (button.action === "url") return render(env, screen, button.title, { inline_keyboard: [[{ text: "فتح الرابط", url: button.content }]] });
  if (button.action === "text") return send(env, screen.chatId, button.content || "");
  if (button.action === "code") return processAccessCode(env, screen, button.content || "");
  if (button.action === "section") return showCategoryExtended(env, screen, button.content || "");
  if (button.action === "latest_files") return showLatestFiles(env, screen, 0);
  if (button.action === "command") return executeSafeCommand(env, screen, button.content || "");
  return send(env, screen.chatId, "وظيفة الزر غير معروفة.");
}

async function showItem(env, screen, categoryId, itemId) {
  const items = await getItems(env, categoryId);
  const item = items.find(x => x.id === itemId);
  if (!item) return render(env, screen, "المحتوى غير موجود.");

  // تبقى القائمة في مكانها، والمحتوى يُرسل برسالة منفصلة.
  if (item.type === "text") {
    await send(env, screen.chatId, item.content || "");
  } else if (item.type === "url") {
    await send(env, screen.chatId, item.content || "");
  } else if (item.type === "photo" && item.file_id) {
    await tg(env, "sendPhoto", {
      chat_id: screen.chatId,
      photo: item.file_id,
      caption: item.caption || item.title
    });
  } else if (item.type === "video" && item.file_id) {
    await tg(env, "sendVideo", {
      chat_id: screen.chatId,
      video: item.file_id,
      caption: item.caption || item.title
    });
  } else if (item.type === "document" && item.file_id) {
    await tg(env, "sendDocument", {
      chat_id: screen.chatId,
      document: item.file_id,
      caption: item.caption || item.title
    });
  } else {
    await send(env, screen.chatId, "نوع المحتوى غير صالح.");
  }
}


let H4_AUTOMATION_APP_SCHEMA_READY = false;
const H4_AUTOMATION_INDEX_URL = "https://www.pubgmobile.com/en-US/home.shtml";
const H4_AUTOMATION_DEFAULT_MODEL = "@cf/qwen/qwen3.8-27b";
const H4_RECURRING_MAX_PER_DAY = 8;

async function ensureAutomationAppSchema(env) {
  if (H4_AUTOMATION_APP_SCHEMA_READY) return true;
  if (!d1Available(env)) return false;
  // Read-only readiness check: never migrate or create production tables implicitly.
  const row = await d1First(env, `SELECT COUNT(*) AS count FROM sqlite_master
    WHERE type='table' AND name IN (
      'automation_ideas','automation_source_checks','automation_content_jobs',
      'automation_publications','automation_attribution','automation_metrics_daily',
      'automation_admin_sessions','automation_recurring_messages',
      'automation_recurring_runs','automation_campaign_metadata'
    )`);
  if (Number(row?.count || 0) !== 10) return false;
  H4_AUTOMATION_APP_SCHEMA_READY = true;
  return true;
}

async function getAutomationAdminState(env, adminId) {
  if (!(await ensureAutomationAppSchema(env))) return null;
  const row = await d1First(env, "SELECT session_json, expires_at FROM automation_admin_sessions WHERE admin_id=?", String(adminId));
  if (!row) return null;
  if (Number(row.expires_at || 0) < Date.now()) {
    await d1Run(env, "DELETE FROM automation_admin_sessions WHERE admin_id=?", String(adminId));
    return null;
  }
  try { return JSON.parse(row.session_json); } catch { return null; }
}

async function setAutomationAdminState(env, adminId, state) {
  if (!(await ensureAutomationAppSchema(env))) throw new Error("Automation D1 storage is unavailable");
  const now = Date.now();
  await env.DB.prepare("INSERT INTO automation_admin_sessions(admin_id,session_json,expires_at,updated_at) VALUES(?,?,?,?) ON CONFLICT(admin_id) DO UPDATE SET session_json=excluded.session_json,expires_at=excluded.expires_at,updated_at=excluded.updated_at")
    .bind(String(adminId), JSON.stringify(state), now + 20 * 60 * 1000, now).run();
}

async function clearAutomationAdminState(env, adminId) {
  if (d1Available(env)) await d1Run(env, "DELETE FROM automation_admin_sessions WHERE admin_id=?", String(adminId));
}

function isAllowedPubgSourceUrl(value) {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    return url.protocol === "https:" && !url.username && !url.password &&
      (host === "pubgmobile.com" || host.endsWith(".pubgmobile.com"));
  } catch { return false; }
}

function automationHtmlText(value) {
  return String(value || "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .replace(/\s+([.,!?،؛:])/g, "$1")
    .trim();
}

function automationMetaDescription(html) {
  const patterns = [
    /<meta\b[^>]*(?:property|name)=["']og:description["'][^>]*content=["']([^"']*)["'][^>]*>/i,
    /<meta\b[^>]*content=["']([^"']*)["'][^>]*(?:property|name)=["']og:description["'][^>]*>/i,
    /<meta\b[^>]*name=["']description["'][^>]*content=["']([^"']*)["'][^>]*>/i
  ];
  for (const re of patterns) {
    const match = String(html || "").match(re);
    if (match?.[1]) return automationHtmlText(match[1]).slice(0, 3000);
  }
  return "";
}

function isAllowedGamingPromoText(text) {
  const unsafe = /\b(wall[\s-]?hack|aimbot|cheat(?:s|ing)?|hack(?:s|ing)?|no[\s-]?recoil|mod[\s-]?menu|injector|undetected|bypass|esp)\b|كشف.{0,12}حيط|بدون.{0,8}جدار|هيد.{0,12}(?:كامل|كل الجسم)|هاك|تهكير|غش|ايم ?بوت|ايمبوت|مود منيو|تصويب تلقائي|سكربت/i;
  return !unsafe.test(String(text || ""));
}

function parseRecurringTimes(value) {
  const raw = Array.isArray(value) ? value : String(value || "").split(",");
  const times = raw.map(item => String(item).trim()).filter(Boolean);
  if (!times.length || times.length > H4_RECURRING_MAX_PER_DAY) return null;
  if (times.some(item => !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(item))) return null;
  const unique = [...new Set(times)].sort();
  return unique.length === times.length ? unique : null;
}

function nextRecurringTimestamp(times, afterMs = Date.now()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Baghdad", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(new Date(afterMs));
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  const year = Number(values.year), month = Number(values.month), day = Number(values.day);
  for (let offset = 0; offset < 3; offset++) {
    const date = new Date(Date.UTC(year, month - 1, day + offset));
    for (const time of times) {
      const [hour, minute] = time.split(":").map(Number);
      const candidate = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), hour - 3, minute);
      if (candidate > afterMs) return candidate;
    }
  }
  throw new Error("Could not calculate next recurring send time");
}

function recurringShareUrl(language, messageId = null) {
  const shareText = language === "en"
    ? "Follow Files Tanjiro for PUBG MOBILE updates and guides."
    : "تابع قناة ملفات تانجيرو للتحديثات والشروحات ومحتوى اللاعبين.";
  const target = messageId ? CHANNEL_URL + "/" + String(messageId) : CHANNEL_URL;
  return "https://t.me/share/url?url=" + encodeURIComponent(target) + "&text=" + encodeURIComponent(shareText);
}

function recurringKeyboard(language, shareEnabled = true, messageId = null) {
  const buttons = [[{ text: language === "en" ? "Open channel" : "فتح القناة", url: CHANNEL_URL }]];
  if (shareEnabled) buttons.push([{ text: language === "en" ? "Share this post" : "شارك الرسالة", url: recurringShareUrl(language, messageId) }]);
  buttons.push([{ text: language === "en" ? "Get content from the bot" : "الحصول على المحتوى من البوت", url: "https://t.me/" + BOT_USERNAME }]);
  return { inline_keyboard: buttons };
}

async function showRecurringMessages(env, screen) {
  if (!(await ensureAutomationAppSchema(env))) return render(env, screen, "جداول الأتمتة غير مطبقة في قاعدة D1 بعد. لم يتم إنشاء أي جدول تلقائياً، ولم يُستخدم KV كبديل. طبّق migration على قاعدة تجريبية أولاً.");
  const rows = await d1All(env, "SELECT id,title,language_mode,times_per_day,send_times_json,active,next_run_at,sent_count FROM automation_recurring_messages ORDER BY created_at DESC LIMIT 25");
  const keyboard = (rows || []).map(row => [{
    text: (row.active ? "🟢 " : "⏸️ ") + row.title.slice(0, 38) + " — " + row.times_per_day + "× يومياً",
    callback_data: "auto_msg_view:" + row.id
  }]);
  keyboard.unshift([{ text: "➕ إضافة رسالة دورية", callback_data: "auto_msg_add" }]);
  keyboard.push([{ text: "⬅️ لوحة الإدارة", callback_data: "adm" }]);
  return render(env, screen, "🗓️ الرسائل الدورية\nكل رسالة لها أوقات محددة بتوقيت بغداد وعدد مرات إرسال يومي. الجدولة محفوظة في D1 ولا تستخدم KV.list().\n\nالرسائل: " + (rows || []).length, { inline_keyboard: keyboard });
}

async function showRecurringMessage(env, screen, id) {
  if (!(await ensureAutomationAppSchema(env))) return showRecurringMessages(env, screen);
  const row = await d1First(env, "SELECT * FROM automation_recurring_messages WHERE id=?", String(id));
  if (!row) return render(env, screen, "الرسالة غير موجودة.", { inline_keyboard: [[{ text: "⬅️ الرسائل الدورية", callback_data: "auto_messages" }]] });
  let times = [];
  try { times = JSON.parse(row.send_times_json || "[]"); } catch {}
  const mode = row.language_mode === "both" ? "عربي + إنكليزي" : row.language_mode === "en" ? "English" : "عربي";
  const status = row.active ? "مفعّلة" : "متوقفة";
  const next = new Date(Number(row.next_run_at)).toLocaleString("en-GB", { timeZone: "Asia/Baghdad" });
  const body = [row.body_ar ? "العربي: " + row.body_ar : "", row.body_en ? "الإنكليزي: " + row.body_en : ""].filter(Boolean).join("\n\n");
  return render(env, screen,
    "📝 " + row.title + "\nالحالة: " + status + "\nاللغة: " + mode +
    "\nمرات الإرسال يومياً: " + row.times_per_day + "\nالأوقات: " + times.join("، ") +
    "\nالإرسال القادم: " + next + "\nعدد الإرسالات: " + Number(row.sent_count || 0) +
    "\nالمشاركة: " + (row.share_enabled ? "مفعّلة" : "متوقفة") + "\n\n" + body.slice(0, 1800),
    { inline_keyboard: [
      [{ text: row.active ? "⏸️ إيقاف مؤقت" : "▶️ تفعيل", callback_data: "auto_msg_toggle:" + id }],
      [{ text: "✏️ تعديل العربي", callback_data: "auto_msg_edit_ar:" + id }, { text: "✏️ تعديل الإنكليزي", callback_data: "auto_msg_edit_en:" + id }],
      [{ text: "🕒 تعديل الأوقات", callback_data: "auto_msg_edit_times:" + id }],
      [{ text: row.share_enabled ? "إيقاف زر المشاركة" : "تفعيل زر المشاركة", callback_data: "auto_msg_share:" + id }],
      [{ text: "عرض سجل الإرسال", callback_data: "auto_msg_history:" + id }],
      [{ text: "🗑️ حذف الرسالة", callback_data: "auto_msg_deleteask:" + id }],
      [{ text: "⬅️ الرسائل الدورية", callback_data: "auto_messages" }]
    ] });
}

async function beginRecurringMessage(env, screen) {
  if (!(await ensureAutomationAppSchema(env))) return showRecurringMessages(env, screen);
  await setAutomationAdminState(env, screen.userId, { action: "auto_msg_title" });
  return render(env, screen, "أرسل اسماً داخلياً للرسالة حتى تميّزها بقائمة الإدارة:");
}

async function askRecurringTimes(env, screen, state) {
  await setAutomationAdminState(env, screen.userId, { ...state, action: "auto_msg_times" });
  return render(env, screen, "حدد أوقات الإرسال بتوقيت بغداد، مفصولة بفواصل. كل وقت يعني إرسالاً واحداً يومياً.\nمثال لثلاث مرات: 09:00, 15:00, 21:00\nالحد الأعلى 8 مرات باليوم.");
}

async function handleAutomationAdminMessage(env, message, state) {
  const userId = message.from.id;
  const screen = { userId, chatId: message.chat.id, messageId: null };
  const text = String(message.text || "").trim();
  if (text === "/cancel") {
    await clearAutomationAdminState(env, userId);
    return showContentCenter(env, screen);
  }
  if (!text) return render(env, screen, "أرسل نصاً فقط. أرسل /cancel لإلغاء العملية.");
  if (state.action === "auto_msg_title") {
    if (text.length < 2 || text.length > 80) return render(env, screen, "اسم الرسالة لازم يكون من 2 إلى 80 حرفاً.");
    await setAutomationAdminState(env, userId, { action: "auto_msg_body_ar", title: text });
    return render(env, screen, "أرسل نص الرسالة بالعربي. خلي النص طبيعي ومباشر، بدون وعود غير مؤكدة أو مبالغات.");
  }
  if (state.action === "auto_msg_body_ar") {
    if (text.length > 3000) return render(env, screen, "النص طويل. الحد 3000 حرف.");
    if (!isAllowedGamingPromoText(text)) return render(env, screen, "هذا النص يتضمن ترويجاً للغش أو أدوات تمنح أفضلية غير عادلة. استخدم رسالة عن تحديثات أو شروحات أو محتوى مشروع.");
    await setAutomationAdminState(env, userId, { ...state, body_ar: text, action: "auto_msg_language" });
    return render(env, screen, "حدد لغة الرسالة:", { inline_keyboard: [
      [{ text: "عربي فقط", callback_data: "auto_msg_lang:ar" }],
      [{ text: "English only", callback_data: "auto_msg_lang:en" }],
      [{ text: "عربي + إنكليزي", callback_data: "auto_msg_lang:both" }]
    ] });
  }
  if (state.action === "auto_msg_body_en") {
    if (text.length > 3000) return render(env, screen, "The English text is too long. Maximum 3000 characters.");
    if (!isAllowedGamingPromoText(text)) return render(env, screen, "This text promotes cheats or unfair-advantage tools. Use legitimate updates, guides, and player content.");
    return askRecurringTimes(env, screen, { ...state, body_en: text });
  }
  if (state.action === "auto_msg_times" || state.action === "auto_msg_edit_times") {
    const times = parseRecurringTimes(text);
    if (!times) return render(env, screen, "صيغة الأوقات غير صحيحة. استخدم HH:MM مثل 09:00, 15:00. من 1 إلى 8 أوقات مختلفة.");
    const nextAt = nextRecurringTimestamp(times, Date.now());
    if (state.action === "auto_msg_edit_times") {
      await env.DB.prepare("UPDATE automation_recurring_messages SET send_times_json=?,times_per_day=?,next_run_at=?,updated_at=?,last_error=NULL WHERE id=?")
        .bind(JSON.stringify(times), times.length, nextAt, Date.now(), String(state.scheduleId)).run();
      await clearAutomationAdminState(env, userId);
      return showRecurringMessage(env, screen, state.scheduleId);
    }
    const id = makeId("rm");
    await env.DB.prepare("INSERT INTO automation_recurring_messages(id,title,body_ar,body_en,language_mode,times_per_day,send_times_json,timezone,share_enabled,active,next_run_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,1,1,?,?,?)")
      .bind(id, state.title, state.body_ar || null, state.body_en || null, state.language_mode || "ar", times.length, JSON.stringify(times), "Asia/Baghdad", nextAt, Date.now(), Date.now()).run();
    await clearAutomationAdminState(env, userId);
    return render(env, screen, "تم حفظ الرسالة الدورية. عدد الإرسالات اليومي: " + times.length + ". لن تُرسل قبل أقرب وقت تحدده.", { inline_keyboard: [
      [{ text: "إدارة الرسالة", callback_data: "auto_msg_view:" + id }],
      [{ text: "الرسائل الدورية", callback_data: "auto_messages" }]
    ] });
  }
  if (state.action === "auto_msg_edit_ar" || state.action === "auto_msg_edit_en") {
    if (text.length > 3000) return render(env, screen, "النص طويل. الحد 3000 حرف.");
    if (!isAllowedGamingPromoText(text)) return render(env, screen, "لا يمكن حفظ ترويج للغش أو أدوات تمنح أفضلية غير عادلة.");
    const column = state.action === "auto_msg_edit_ar" ? "body_ar" : "body_en";
    await env.DB.prepare("UPDATE automation_recurring_messages SET " + column + "=?,updated_at=? WHERE id=?")
      .bind(text, Date.now(), String(state.scheduleId)).run();
    await clearAutomationAdminState(env, userId);
    return showRecurringMessage(env, screen, state.scheduleId);
  }
  return render(env, screen, "انتهت جلسة الإدارة. افتح مركز المحتوى من جديد.");
}

async function showContentCenter(env, screen) {
  if (!(await ensureAutomationAppSchema(env))) return render(env, screen, "جداول مركز المحتوى غير مطبقة في D1 بعد. لم يتم تعديل قاعدة البيانات تلقائياً أو حفظ بيانات في KV. طبّق migration على قاعدة تجريبية أولاً.");
  const counts = await d1First(env, "SELECT (SELECT COUNT(*) FROM automation_ideas WHERE status='new') AS ideas, (SELECT COUNT(*) FROM automation_content_jobs WHERE status='draft') AS drafts, (SELECT COUNT(*) FROM automation_content_jobs WHERE status='approved') AS approved, (SELECT COUNT(*) FROM automation_content_jobs WHERE status='published') AS published");
  const aiReady = Boolean(env?.AI?.run);
  return render(env, screen,
    "🧠 مركز المحتوى\nالأفكار الجديدة: " + Number(counts?.ideas || 0) +
    "\nالمسودات بانتظار المراجعة: " + Number(counts?.drafts || 0) +
    "\nالمعتمدة: " + Number(counts?.approved || 0) +
    "\nالمنشورة: " + Number(counts?.published || 0) +
    "\n\nWorkers AI: " + (aiReady ? "مرتبط" : "غير مربوط — أضف binding باسم AI في إعدادات Worker") +
    "\nتوليد المسودات التلقائي كل 6 ساعات: " + (String(env.AUTO_DRAFT_ENABLED || "").toLowerCase() === "true" && aiReady ? "مفعّل" : "متوقف، ويمكنك التوليد يدوياً") +
    "\nالتخزين: D1 فقط. جمع الأخبار لا يمسح KV.",
    { inline_keyboard: [
      [{ text: "🔎 جمع أخبار وأفكار PUBG", callback_data: "content_collect" }],
      [{ text: "✍️ توليد مسودات عربية وإنكليزية", callback_data: "content_generate" }],
      [{ text: "📄 مراجعة المسودات", callback_data: "content_drafts" }],
      [{ text: "🗓️ الرسائل الترويجية الدورية", callback_data: "auto_messages" }],
      [{ text: "⬅️ لوحة الإدارة", callback_data: "adm" }]
    ] });
}

async function collectOfficialContentIdeas(env, maxItems = 25) {
  if (!(await ensureAutomationAppSchema(env))) throw new Error("D1 storage is unavailable");
  const indexUrls = [
    H4_AUTOMATION_INDEX_URL + "?xfsr=true",
    H4_AUTOMATION_INDEX_URL,
    "https://www.pubgmobile.com/en-US/news.shtml"
  ];
  const found = new Map();
  const diagnostics = [];
  for (const indexUrl of indexUrls) {
    let response, html;
    try {
      response = await fetch(indexUrl, {
        method: "GET", redirect: "follow",
        headers: { accept: "text/html,application/xhtml+xml", "user-agent": "Mozilla/5.0 (compatible; H4T3ContentBot/1.0)" }
      });
      if (!response.ok) {
        diagnostics.push({ url: indexUrl, status: response.status });
        continue;
      }
      html = await response.text();
    } catch (error) {
      diagnostics.push({ url: indexUrl, error: String(error?.message || error).slice(0, 120) });
      continue;
    }
    const before = found.size;
    const addCandidate = (rawUrl, nearbyText = "") => {
      if (!rawUrl || found.size >= maxItems) return;
      let url;
      try { url = new URL(String(rawUrl).replace(/&amp;/g, "&").replace(/\\u0026/g, "&"), indexUrl).href; } catch { return; }
      if (!isAllowedPubgSourceUrl(url) || !/news-detail\.shtml/i.test(url)) return;
      const parsed = new URL(url);
      if (!parsed.searchParams.has("content_id") && !parsed.searchParams.has("id")) return;
      const normalized = url.split("#")[0];
      if (!found.has(normalized)) found.set(normalized, { title: automationHtmlText(nearbyText).slice(0, 240), url: normalized });
    };
    const anchors = html.match(/<a\b[^>]*>[\s\S]*?<\/a\s*>/gi) || [];
    for (const anchor of anchors) {
      const href = anchor.match(/(?:href|data-href|data-url)=["']([^"']+)["']/i)?.[1];
      if (!href) continue;
      const text = automationHtmlText(anchor);
      addCandidate(href, text.length >= 8 ? text : anchor);
    }
    const rawLinks = html.match(/(?:https?:)?\/\/(?:www\.)?pubgmobile\.com\/[^"'\s<>]*news-detail\.shtml[^"'\s<>]*/gi) || [];
    for (const link of rawLinks) addCandidate(link.startsWith("//") ? "https:" + link : link, "");
    const relativeLinks = html.match(/["']([^"']*news-detail\.shtml\?[^"']+)["']/gi) || [];
    for (const entry of relativeLinks) addCandidate(entry.slice(1, -1), "");
    const ids = html.match(/(?:content_id|contentId)\s*[=:]\s*["']?([a-z0-9_-]{8,80})/gi) || [];
    for (const entry of ids) {
      const id = entry.match(/([a-z0-9_-]{8,80})/i)?.[1];
      if (id) addCandidate("/en-US/news-detail.shtml?content_id=" + id, "");
    }
    diagnostics.push({ url: indexUrl, status: response.status, bytes: html.length, anchors: anchors.length, candidates: found.size - before });
    if (found.size >= maxItems) break;
  }
  let inserted = 0;
  for (const item of found.values()) {
    let title = item.title;
    let summary = "";
    try {
      const article = await fetch(item.url, { method: "GET", redirect: "follow", headers: { accept: "text/html,application/xhtml+xml" } });
      if (article.ok) {
        const articleHtml = await article.text();
        const titleMatch = articleHtml.match(/<meta\b[^>]*(?:property|name)=["']og:title["'][^>]*content=["']([^"']+)["'][^>]*>/i) ||
          articleHtml.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
        if (titleMatch?.[1]) title = automationHtmlText(titleMatch[1]).slice(0, 240);
        summary = automationMetaDescription(articleHtml);
      }
    } catch {}
    if (!title || title.length < 8) title = "PUBG MOBILE official announcement";
    const id = makeId("idea");
    const result = await env.DB.prepare("INSERT OR IGNORE INTO automation_ideas(id,source_name,source_url,discovered_at,topic,summary,factual_notes_json,rights_status,status,dedupe_key) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .bind(id, "PUBG MOBILE official", item.url, Date.now(), title, summary, JSON.stringify([{ title, url: item.url }]), "unknown", "new", item.url.toLowerCase()).run();
    inserted += Number(result?.meta?.changes || 0);
  }
  return { discovered: found.size, inserted, diagnostics };
}

function parseAutomationJson(value) {
  const raw = String(value || "").trim().replace(/^\uFEFF/, "");
  const clean = raw.replace(/^\x60{3}(?:json)?\s*/i, "").replace(/\s*\x60{3}$/, "");
  try { return JSON.parse(clean); } catch {
    const start = clean.indexOf("{"), end = clean.lastIndexOf("}");
    if (start < 0 || end <= start) throw new Error("AI did not return valid JSON");
    return JSON.parse(clean.slice(start, end + 1));
  }
}

async function makeBilingualContentDraft(env, idea) {
  if (!env?.AI?.run) throw new Error("Workers AI binding AI is not configured");
  let sourceSummary = String(idea.summary || "");
  let articleText = "";
  if (idea.source_url && isAllowedPubgSourceUrl(idea.source_url)) {
    const response = await fetch(idea.source_url, { method: "GET", redirect: "follow", headers: { accept: "text/html,application/xhtml+xml" } });
    if (response.ok) {
      const html = await response.text();
      sourceSummary = automationMetaDescription(html) || sourceSummary;
      articleText = automationHtmlText(html).slice(0, 7000);
    }
  }
  const prompt = [
    "You are a human-sounding gaming community editor for H4_T3, not an AI marketing writer.",
    "Write two independent short social posts based only on the official source facts below.",
    "Return JSON only: {\"ar\":{\"title\":\"\",\"body\":\"\",\"hashtags\":[]},\"en\":{\"title\":\"\",\"body\":\"\",\"hashtags\":[]},\"editor_note\":\"\"}.",
    "Arabic: natural Iraqi dialect, understandable across Iraq, not forced slang and not formal press-release Arabic.",
    "English: natural for international players; write independently, do not translate literally.",
    "Avoid canned openings, filler, generic hype, fake urgency, decorative punctuation, repeated templates, hashtag stuffing, and emoji strings. Zero emojis is preferred; at most one relevant emoji.",
    "Use practical player interests only when supported: actual updates, maps, modes, events, legitimate rewards, settings, performance, and useful gameplay guides.",
    "Never invent dates, rewards, features, regional availability, official confirmation, or details missing from the source. Label unconfirmed claims clearly or leave them out.",
    "Never promote cheats, wallhacks, aimbots, mods, bypasses, account theft, or tools that give an unfair advantage.",
    "Do not claim H4_T3 is affiliated with PUBG MOBILE. Do not copy long passages.",
    "Keep both posts concise. editor_note must list facts that need human verification before publishing.",
    "SOURCE TITLE: " + String(idea.topic || "").slice(0, 240),
    "SOURCE URL: " + String(idea.source_url || "").slice(0, 1000),
    "SOURCE DESCRIPTION: " + sourceSummary.slice(0, 2500),
    "EXTRACTED ARTICLE TEXT: " + articleText
  ].join("\n");
  const model = String(env.AI_MODEL || H4_AUTOMATION_DEFAULT_MODEL);
  const result = await env.AI.run(model, { prompt, temperature: 0.55, max_tokens: 1700 });
  const output = typeof result === "string" ? result : (result?.response || result?.output_text || result?.output || "");
  const parsed = parseAutomationJson(output);
  for (const key of ["ar", "en"]) {
    if (!parsed[key] || !String(parsed[key].title || "").trim() || !String(parsed[key].body || "").trim()) throw new Error("AI draft is missing " + key + " title or body");
    parsed[key].title = String(parsed[key].title).trim().slice(0, 240);
    parsed[key].body = String(parsed[key].body).trim().slice(0, 3000);
    parsed[key].hashtags = Array.isArray(parsed[key].hashtags) ? parsed[key].hashtags.map(x => String(x).trim()).filter(Boolean).slice(0, 5) : [];
    if (!isAllowedGamingPromoText(parsed[key].title + "\n" + parsed[key].body)) throw new Error("AI output contained promotion for cheats or unfair-advantage tools");
  }
  return { ar: parsed.ar, en: parsed.en, editor_note: String(parsed.editor_note || "").slice(0, 1000) };
}

async function generatePendingContentDrafts(env, limit = 3) {
  if (!(await ensureAutomationAppSchema(env))) throw new Error("D1 storage is unavailable");
  if (!env?.AI?.run) throw new Error("Workers AI binding AI is not configured. Add it in the Worker Settings > Bindings.");
  const ideas = await d1All(env, "SELECT i.* FROM automation_ideas i LEFT JOIN automation_content_jobs j ON j.idea_id=i.id WHERE i.status='new' AND j.id IS NULL ORDER BY i.discovered_at DESC LIMIT ?", Math.max(1, Math.min(5, Number(limit) || 3)));
  let created = 0;
  const errors = [];
  for (const idea of ideas || []) {
    try {
      const bilingual = await makeBilingualContentDraft(env, idea);
      const id = makeId("post");
      const now = Date.now();
      await env.DB.prepare("INSERT INTO automation_content_jobs(id,idea_id,title,script_text,language,dialect,format,bilingual_content_json,editor_note,source_name,source_url,style_profile,status,approval_required,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .bind(id, idea.id, bilingual.ar.title, bilingual.ar.body, "ar+en", "iraqi", "short_vertical", JSON.stringify({ ar: bilingual.ar, en: bilingual.en }), bilingual.editor_note, idea.source_name, idea.source_url, "iraqi_gaming_natural", "draft", 1, now, now).run();
      await d1Run(env, "UPDATE automation_ideas SET status='selected' WHERE id=? AND status='new'", idea.id);
      created++;
    } catch (error) {
      errors.push(String(idea.topic || idea.id) + ": " + String(error?.message || error).slice(0, 200));
      await d1Run(env, "UPDATE automation_ideas SET summary=CASE WHEN summary='' THEN 'تعذر توليد المسودة؛ أعد المحاولة بعد التحقق من المصدر.' ELSE summary END WHERE id=?", idea.id);
    }
  }
  return { found: (ideas || []).length, created, errors };
}

const H4_AUTOMATION_REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;

async function runScheduledContentDiscovery(env, now = Date.now()) {
  if (!(await ensureAutomationAppSchema(env))) return;
  const sourceUrl = H4_AUTOMATION_INDEX_URL;
  const previous = await d1First(env, "SELECT last_checked_at,last_success_at FROM automation_source_checks WHERE source_url=?", sourceUrl);
  const lastCheck = Number(previous?.last_checked_at || previous?.last_success_at || 0);
  if (lastCheck > 0 && now - lastCheck < H4_AUTOMATION_REFRESH_INTERVAL_MS) return;
  try {
    const result = await collectOfficialContentIdeas(env, 30);
    await d1Run(env, `INSERT INTO automation_source_checks(source_url,last_checked_at,last_success_at,last_error)
      VALUES(?,?,?,NULL)
      ON CONFLICT(source_url) DO UPDATE SET last_checked_at=excluded.last_checked_at,
        last_success_at=excluded.last_success_at,last_error=NULL`, sourceUrl, now, now);
    let generated = null;
    if (String(env.AUTO_DRAFT_ENABLED || "").toLowerCase() === "true" && env?.AI?.run) {
      generated = await generatePendingContentDrafts(env, 2);
    }
    await monitorLog(env, "low", "content", "scheduled_content_discovery",
      "فحص دوري لمصدر PUBG MOBILE الرسمي",
      { discovered: result.discovered, inserted: result.inserted, draftsCreated: generated?.created || 0, diagnostics: result.diagnostics });
  } catch (error) {
    await d1Run(env, `INSERT INTO automation_source_checks(source_url,last_checked_at,last_error)
      VALUES(?,?,?)
      ON CONFLICT(source_url) DO UPDATE SET last_checked_at=excluded.last_checked_at,last_error=excluded.last_error`,
      sourceUrl, now, String(error?.message || error).slice(0, 400));
    await monitorLog(env, "medium", "content", "scheduled_content_discovery_failed", error?.message || String(error));
  }
}

async function showContentDraftList(env, screen) {
  if (!(await ensureAutomationAppSchema(env))) return showContentCenter(env, screen);
  const rows = await d1All(env, "SELECT id,title,source_name,created_at FROM automation_content_jobs WHERE status='draft' AND approval_required=1 ORDER BY created_at DESC LIMIT 20");
  const keyboard = (rows || []).map(row => [{ text: row.title.slice(0, 42), callback_data: "content_draft:" + row.id }]);
  keyboard.push([{ text: "⬅️ مركز المحتوى", callback_data: "content_center" }]);
  return render(env, screen, (rows || []).length ? "المسودات التي تحتاج مراجعة. افتح كل مسودة حتى تقرأ النسختين:" : "ماكو مسودات بانتظار المراجعة حالياً.", { inline_keyboard: keyboard });
}

async function showContentDraft(env, screen, id) {
  if (!(await ensureAutomationAppSchema(env))) return showContentCenter(env, screen);
  const row = await d1First(env, "SELECT * FROM automation_content_jobs WHERE id=? AND status='draft' AND approval_required=1", String(id));
  if (!row) return render(env, screen, "المسودة غير موجودة أو تمت مراجعتها.", { inline_keyboard: [[{ text: "⬅️ المسودات", callback_data: "content_drafts" }]] });
  let content;
  try { content = JSON.parse(row.bilingual_content_json || "{}"); } catch { content = {}; }
  const ar = content.ar || {}, en = content.en || {};
  const text = "المصدر: " + String(row.source_name || "PUBG MOBILE") + "\n" + String(row.source_url || "") +
    "\n\n🇮🇶 " + String(ar.title || row.title || "") + "\n" + String(ar.body || row.script_text || "").slice(0, 1300) +
    "\n\nEN: " + String(en.title || "") + "\n" + String(en.body || "").slice(0, 1000) +
    "\n\nملاحظات التحقق: " + String(row.editor_note || "لا توجد").slice(0, 500);
  return render(env, screen, text.slice(0, 3900), { inline_keyboard: [
    [{ text: "✅ اعتماد ونشر العربي", callback_data: "content_use:" + id + ":ar" }],
    [{ text: "✅ اعتماد ونشر الإنكليزي", callback_data: "content_use:" + id + ":en" }],
    [{ text: "رفض المسودة", callback_data: "content_reject:" + id }],
    [{ text: "⬅️ المسودات", callback_data: "content_drafts" }]
  ] });
}

async function recordAutomationCampaignPublication(env, campaign) {
  const jobId = campaign?.automationJobId;
  if (!jobId || !d1Available(env)) return;
  const sent = campaign.channelSent === true && campaign.completed === true;
  const status = sent ? "published" : campaign.status === "paused_error" ? "retry" : campaign.channelFailed ? "failed" : "pending";
  const now = Date.now();
  await d1Run(env, "INSERT INTO automation_publications(id,job_id,platform,status,published_at,created_at,updated_at,last_error) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(job_id,platform) DO UPDATE SET status=excluded.status,published_at=excluded.published_at,updated_at=excluded.updated_at,last_error=excluded.last_error",
    String(campaign.id), String(jobId), "telegram", status, sent ? now : null, now, now, campaign.lastError || null);
  if (sent) await d1Run(env, "UPDATE automation_content_jobs SET status='published',updated_at=? WHERE id=? AND status IN ('approved','queued','ready')", now, String(jobId));
}

async function beginApprovedContentCampaign(env, screen, id, language) {
  const row = await d1First(env, "SELECT * FROM automation_content_jobs WHERE id=? AND status='draft' AND approval_required=1", String(id));
  if (!row) return render(env, screen, "المسودة لم تعد بانتظار المراجعة.");
  let content;
  try { content = JSON.parse(row.bilingual_content_json || "{}"); } catch { content = {}; }
  const selected = language === "en" ? content.en : content.ar;
  if (!selected?.body || !selected?.title) return render(env, screen, "النسخة المطلوبة غير مكتملة.");
  const text = [selected.title, selected.body, (selected.hashtags || []).join(" "), "المصدر: " + String(row.source_url || "")].filter(Boolean).join("\n\n");
  if (!isAllowedGamingPromoText(text)) return render(env, screen, "المحتوى يحتوي على ترويج للغش أو أدوات تمنح أفضلية غير عادلة، لذلك لم يتم اعتماده.");
  if (!(await canPostToChannel(env))) return render(env, screen, "البوت يحتاج صلاحية نشر في قناة @H4_T3 قبل اعتماد المنشور.");
  const now = Date.now();
  const reviewer = String(screen.userId);
  const updated = await env.DB.prepare("UPDATE automation_content_jobs SET status='approved',approved_by=?,approved_at=?,updated_at=? WHERE id=? AND status='draft' AND approval_required=1")
    .bind(reviewer, now, now, String(id)).run();
  if (Number(updated?.meta?.changes || 0) < 1) return render(env, screen, "تمت مراجعة هذه المسودة مسبقاً.");
  const shareText = language === "en" ? "Follow Files Tanjiro for PUBG MOBILE updates and guides." : "تابع قناة ملفات تانجيرو للتحديثات والشروحات ومحتوى اللاعبين.";
  const campaign = {
    id: makeId("ad"), automationJobId: String(id), automationLanguage: language, type: "text", target: "channel",
    text, status: "draft", createdAt: now,
    buttons: [
      { text: language === "en" ? "Share channel" : "شارك القناة", url: "https://t.me/share/url?url=" + encodeURIComponent(CHANNEL_URL) + "&text=" + encodeURIComponent(shareText) },
      { text: language === "en" ? "Get content from bot" : "الحصول على المحتوى", url: "https://t.me/" + BOT_USERNAME }
    ]
  };
  return showCampaignPreview(env, screen, campaign, false);
}

async function showRecurringMessageHistory(env, screen, id) {
  const rows = await d1All(env, "SELECT sent_at,status,error FROM automation_recurring_runs WHERE schedule_id=? ORDER BY sent_at DESC LIMIT 10", String(id));
  const text = (rows || []).map((row, index) => (index + 1) + ". " +
    new Date(Number(row.sent_at)).toLocaleString("en-GB", { timeZone: "Asia/Baghdad" }) + " — " +
    row.status + (row.error ? " — " + String(row.error).slice(0, 100) : "")).join("\n");
  return render(env, screen, text || "لا توجد إرسالات مسجلة بعد.", { inline_keyboard: [[{ text: "⬅️ إدارة الرسالة", callback_data: "auto_msg_view:" + id }]] });
}

async function processRecurringMessageSchedules(env, now = Date.now()) {
  if (!(await ensureAutomationAppSchema(env))) return;
  const lockOwner = "recurring:" + now + ":" + Math.random().toString(36).slice(2);
  if (!(await acquireD1Lock(env, "automation_recurring_scheduler", lockOwner, now, 90000))) return;
  try {
    const due = await d1All(env, "SELECT * FROM automation_recurring_messages WHERE active=1 AND next_run_at<=? ORDER BY next_run_at ASC LIMIT 5", now);
    for (const row of due || []) {
      let times;
      try { times = parseRecurringTimes(JSON.parse(row.send_times_json || "[]")); } catch { times = null; }
      if (!times) {
        await d1Run(env, "UPDATE automation_recurring_messages SET active=0,last_error=?,updated_at=? WHERE id=?", "invalid_schedule_times", now, row.id);
        continue;
      }
      const slotAt = Number(row.next_run_at);
      const nextAt = nextRecurringTimestamp(times, Math.max(now, slotAt));
      const claim = await env.DB.prepare("UPDATE automation_recurring_messages SET next_run_at=?,updated_at=? WHERE id=? AND active=1 AND next_run_at=?")
        .bind(nextAt, now, String(row.id), slotAt).run();
      if (Number(claim?.meta?.changes || 0) < 1) continue;
      const ar = String(row.body_ar || "").trim(), en = String(row.body_en || "").trim();
      const messageText = row.language_mode === "both" ? ar + "\n\n" + en : row.language_mode === "en" ? en : ar;
      if (!messageText || !isAllowedGamingPromoText(messageText)) {
        await d1Run(env, "UPDATE automation_recurring_messages SET last_error=?,updated_at=? WHERE id=?", "empty_or_disallowed_promo_text", Date.now(), row.id);
        await d1Run(env, "INSERT OR IGNORE INTO automation_recurring_runs(id,schedule_id,slot_at,sent_at,status,error) VALUES(?,?,?,?,?,?)",
          makeId("run"), row.id, slotAt, Date.now(), "failed", "empty_or_disallowed_promo_text");
        continue;
      }
      const language = row.language_mode === "en" ? "en" : "ar";
      const result = await tg(env, "sendMessage", {
        chat_id: CHANNEL,
        text: messageText.slice(0, 3900),
        reply_markup: recurringKeyboard(language, false)
      });
      const sentAt = Date.now();
      const ok = Boolean(result?.ok);
      if (ok && row.share_enabled && result?.result?.message_id) {
        const edited = await tg(env, "editMessageReplyMarkup", {
          chat_id: CHANNEL,
          message_id: result.result.message_id,
          reply_markup: recurringKeyboard(language, true, result.result.message_id)
        });
        if (!edited?.ok) {
          await monitorLog(env, "low", "publishing", "recurring_share_button_failed", edited?.description || "Could not add share button", { operation_id: row.id });
        }
      }
      await d1Run(env, "INSERT OR IGNORE INTO automation_recurring_runs(id,schedule_id,slot_at,sent_at,status,telegram_message_id,error) VALUES(?,?,?,?,?,?,?)",
        makeId("run"), row.id, slotAt, sentAt, ok ? "sent" : "failed", result?.result?.message_id ? String(result.result.message_id) : null, ok ? null : String(result?.description || "telegram_send_failed").slice(0, 400));
      if (ok) {
        await d1Run(env, "UPDATE automation_recurring_messages SET last_sent_at=?,sent_count=sent_count+1,last_error=NULL,updated_at=? WHERE id=?", sentAt, sentAt, row.id);
      } else {
        await d1Run(env, "UPDATE automation_recurring_messages SET last_error=?,updated_at=? WHERE id=?", String(result?.description || "telegram_send_failed").slice(0, 400), sentAt, row.id);
        await monitorLog(env, "medium", "publishing", "recurring_message_failed", String(result?.description || "Telegram send failed"), { operation_id: row.id });
      }
    }
  } catch (error) {
    console.error("Recurring message scheduler failed:", error?.message || error);
    await notifyIfKvQuota(env, error, "recurring_message_scheduler");
    await monitorLog(env, "medium", "publishing", "recurring_scheduler_error", error?.message || String(error));
  } finally {
    await releaseD1Lock(env, "automation_recurring_scheduler", lockOwner);
  }
}

async function showAdmin(env, screen) {
  return render(env, screen, "⚙️ لوحة الإدارة", {
    inline_keyboard: [
      [{ text: "🧠 مركز المحتوى", callback_data: "content_center" }],
      [{ text: "🗓️ الرسائل الترويجية الدورية", callback_data: "auto_messages" }],
      [{ text: "📂 إدارة الأقسام", callback_data: "acats" }],
      [{ text: "🔗 إدارة الأزرار المباشرة", callback_data: "qlinks" }],
      [{ text: "⌨️ إدارة القائمة السفلية", callback_data: "reply_admin" }],
      [{ text: "🔐 مركز الأكواد والمحتوى", callback_data: "codes_admin" }],
      [{ text: "🛠️ مركز المراقبة والأخطاء", callback_data: "monitor_all" }],
      [{ text: "✏️ تعديل رسالة الترحيب", callback_data: "awelcome" }],
      [{ text: "📊 الإحصائيات", callback_data: "astats" }],
      [{ text: "📢 نشر على القناة وإدارة الحملات", callback_data: "campaigns" }],
      [{ text: "📥 تصدير CSV", callback_data: "export_csv" }],
      [{ text: "⬅️ القائمة الرئيسية", callback_data: "menu" }]
    ]
  });
}

async function showAdminQuickLinks(env, screen) {
  const cfg = await config(env);
  const rows = (cfg.quickLinks || []).map((item, i) => [{
    text: `${i + 1}. ${item.title}`,
    callback_data: `qedit:${item.id}`
  }]);
  rows.push([{ text: "➕ إضافة زر مباشر", callback_data: "qadd" }]);
  rows.push([{ text: "⬅️ لوحة الإدارة", callback_data: "adm" }]);
  return render(env, screen, "🔗 الأزرار المباشرة\nهذه الأزرار تظهر بالقائمة الرئيسية، والضغط عليها يفتح الرابط أو يرسل المحتوى مباشرة:", { inline_keyboard: rows });
}

async function showEditQuickLink(env, screen, id) {
  const cfg = await config(env);
  const item = (cfg.quickLinks || []).find(x => x.id === id);
  if (!item) return render(env, screen, "الزر غير موجود.");
  return render(env, screen, `الزر: ${item.title}\nالنوع: ${item.type}`, {
    inline_keyboard: [
      [{ text: "✏️ تغيير الاسم", callback_data: `qrename:${id}` }],
      [{ text: "⬆️", callback_data: `qmove:${id}:up` }, { text: "⬇️", callback_data: `qmove:${id}:down` }],
      [{ text: "🗑️ حذف الزر", callback_data: `qdelask:${id}` }],
      [{ text: "⬅️ الأزرار المباشرة", callback_data: "qlinks" }]
    ]
  });
}

async function sendQuickLink(env, screen, id) {
  const cfg = await config(env);
  const item = (cfg.quickLinks || []).find(x => x.id === id);
  if (!item) return render(env, screen, "المحتوى غير موجود.");
  if (item.type === "latest_files") return showLatestFiles(env, screen, 0);
  if (item.type === "text") return send(env, screen.chatId, item.content || "");
  if (item.type === "url") return send(env, screen.chatId, item.content || "");
  if (item.type === "photo" && item.file_id) return tg(env, "sendPhoto", { chat_id: screen.chatId, photo: item.file_id, caption: item.caption || item.title });
  if (item.type === "video" && item.file_id) return tg(env, "sendVideo", { chat_id: screen.chatId, video: item.file_id, caption: item.caption || item.title });
  if (item.type === "document" && item.file_id) return tg(env, "sendDocument", { chat_id: screen.chatId, document: item.file_id, caption: item.caption || item.title });
  return send(env, screen.chatId, "نوع المحتوى غير صالح.");
}

async function showAdminCategories(env, screen) {
  const cfg = await config(env);
  const rows = cfg.categories.map((c, i) => [{
    text: `${i + 1}. ${c.title}`,
    callback_data: `acat:${c.id}`
  }]);

  rows.push([{ text: "➕ إضافة قسم", callback_data: "addcat" }]);
  rows.push([{ text: "⬅️ لوحة الإدارة", callback_data: "adm" }]);

  return render(env, screen, "📂 إدارة الأقسام:", {
    inline_keyboard: rows
  });
}

async function showAdminCategory(env, screen, categoryId) {
  const cfg = await config(env);
  const c = findCategory(cfg, categoryId);
  if (!c) return render(env, screen, "القسم غير موجود.");

  const i = cfg.categories.findIndex(x => x.id === categoryId);
  return render(env, screen, `إدارة القسم: ${c.title}\nالترتيب: ${i + 1}`, {
    inline_keyboard: [
      [{ text: "📑 إدارة المحتوى", callback_data: `items:${categoryId}` }],
      [{ text: "✏️ إعادة تسمية القسم", callback_data: `ren:${categoryId}` }],
      [
        { text: "⬆️", callback_data: `movecat:${categoryId}:up` },
        { text: "⬇️", callback_data: `movecat:${categoryId}:down` }
      ],
      [{ text: "🗑️ حذف القسم", callback_data: `delask:${categoryId}` }],
      [{ text: "⬅️ الأقسام", callback_data: "acats" }]
    ]
  });
}

async function showAdminItems(env, screen, categoryId) {
  const cfg = await config(env);
  const c = findCategory(cfg, categoryId);
  if (!c) return render(env, screen, "القسم غير موجود.");

  const items = await getItems(env, categoryId);
  const files = await getFiles(env, categoryId);
  const rows = [];

  items.forEach(item => rows.push([{
    text: `✏️ ${item.title}`,
    callback_data: `edititem:${categoryId}:${item.id}`
  }]));

  files.forEach((f, i) => rows.push([{
    text: `📄 ${f.title || `ملف ${i + 1}`}`,
    callback_data: f.id ? `mfile:${f.id}` : `legacy:${categoryId}:${i}`
  }]));

  rows.push([{ text: "➕ إضافة محتوى", callback_data: `additem:${categoryId}` }]);
  rows.push([{ text: "➕ إضافة ملف", callback_data: `addfile:${categoryId}` }]);
  rows.push([{ text: "⬅️ رجوع للقسم", callback_data: `acat:${categoryId}` }]);

  return render(env, screen, `📑 محتوى قسم ${c.title}:`, {
    inline_keyboard: rows
  });
}

async function showEditItem(env, screen, categoryId, itemId) {
  const items = await getItems(env, categoryId);
  const item = items.find(x => x.id === itemId);
  if (!item) return render(env, screen, "المحتوى غير موجود.");

  return render(env, screen, `المحتوى: ${item.title}\nالنوع: ${item.type}`, {
    inline_keyboard: [
      [{ text: "✏️ تغيير الاسم", callback_data: `renameitem:${categoryId}:${itemId}` }],
      [{ text: "🗑️ حذف المحتوى", callback_data: `delitemask:${categoryId}:${itemId}` }],
      [
        { text: "⬆️", callback_data: `moveitem:${categoryId}:${itemId}:up` },
        { text: "⬇️", callback_data: `moveitem:${categoryId}:${itemId}:down` }
      ],
      [{ text: "⬅️ رجوع للمحتوى", callback_data: `items:${categoryId}` }]
    ]
  });
}

async function countUsers(env) {
  const now = Date.now();
  const iraqNow = new Date(now + 3 * 60 * 60 * 1000);
  const todayStart = Date.UTC(iraqNow.getUTCFullYear(), iraqNow.getUTCMonth(), iraqNow.getUTCDate()) - 3 * 60 * 60 * 1000;
  if (d1Available(env)) {
    const row = await d1First(env, `SELECT COUNT(*) AS total,
      SUM(CASE WHEN last_seen >= ? THEN 1 ELSE 0 END) AS active24h,
      SUM(CASE WHEN last_seen >= ? THEN 1 ELSE 0 END) AS active7d,
      SUM(CASE WHEN last_seen >= ? THEN 1 ELSE 0 END) AS active30d,
      SUM(CASE WHEN first_seen >= ? THEN 1 ELSE 0 END) AS newToday
      FROM users`, now - 86400000, now - 7*86400000, now - 30*86400000, todayStart);
    if (row) return { total:Number(row.total||0), active24h:Number(row.active24h||0), active7d:Number(row.active7d||0), active30d:Number(row.active30d||0), newToday:Number(row.newToday||0), partial:false };
  }
  let cursor, total = 0, active24h = 0, active7d = 0, active30d = 0, newToday = 0, pages = 0;
  do {
    const result = await env.FILES_KV.list({ prefix: "user:", limit: 1000, ...(cursor ? { cursor } : {}) });
    total += result.keys.length;
    for (let i = 0; i < result.keys.length; i += 50) {
      const records = await Promise.all(result.keys.slice(i, i + 50).map(key => env.FILES_KV.get(key.name, "json")));
      for (const user of records) { if (!user) continue; const seen=Number(user.last_seen||0); if(seen>=now-86400000)active24h++; if(seen>=now-7*86400000)active7d++; if(seen>=now-30*86400000)active30d++; if(Number(user.first_seen||0)>=todayStart)newToday++; }
    }
    cursor = result.list_complete ? undefined : result.cursor; pages++;
  } while (cursor && pages < 100);
  return { total, active24h, active7d, active30d, newToday, partial: Boolean(cursor) };
}

const ADMIN_PREFIXES = [
  "content_center", "content_collect", "content_generate", "content_drafts", "content_draft:", "content_use:", "content_reject:",
  "auto_messages", "auto_msg_add", "auto_msg_lang:", "auto_msg_view:", "auto_msg_toggle:", "auto_msg_edit_ar:", "auto_msg_edit_en:",
  "auto_msg_edit_times:", "auto_msg_share:", "auto_msg_history:", "auto_msg_deleteask:", "auto_msg_delete:",
  "adm", "acats", "addcat", "awelcome", "astats", "qadd", "qlinks", "qedit:", "qrename:", "qmove:", "qdelask:", "qdel:", "qtype:", "acat:",
  "ren:", "delask:", "delcat:", "movecat:", "items:",
  "additem:", "addfile:", "itemtype:", "edititem:",
  "renameitem:", "delitemask:", "delitem:", "moveitem:",
  "legacy:", "delfileask:", "delfile:", "renfile:", "mfile:", "mfrename:", "mfdesc:", "mfexpiry:", "mfvideo:", "mfvisibility:", "mfnewsystem:", "mfdeleteask:", "mfdelete:", "mfnotify:", "mfnotifygo:", "mfreplace:", "mfcategory:", "mfcatmove:", "export_csv", "campaigns", "campaign_new", "campaign_schedule", "campaign_list", "campaign_cancel:", "campaign_retry:", "campaign_retry_confirm:", "pubchoice:", "filenotify:", "camp_target:", "campaign_confirm", "campaign_discard", "campaign_view:", "campaign_edit_text:", "campaign_edit_time:", "campaign_edit_buttons:", "monitor_all", "monitor_errors", "monitor_activity", "monitor_check", "monitor_search", "monitor_export", "codes_admin", "codes_page:", "code_add", "code_toggle:", "code_deleteask:", "code_delete:", "code_edit:", "code_target:", "code_publish:", "reply_admin", "reply_add", "reply_toggle:", "reply_delete:", "reply_move:", "reply_action:", "reply_columns", "reply_cols:", "reply_edit:", "reply_rename:", "reply_set:", "code_rename:", "code_rename_apply", "code_select:", "code_pub_finish:", "code_pub_addmore:", "code_pub_cancel:", "code_content_finish", "code_content_cancel", "code_content_apply", "code_content_manage", "code_content_continue", "code_content_remove:", "code_content_edit:", "code_content_edit_mode:", "code_reuse:", "code_users:", "code_settings:", "code_setting:", "code_setting_apply", "code_audience:"
];

function isAdminCallback(data) {
  return ADMIN_PREFIXES.some(prefix =>
    prefix.endsWith(":") ? data.startsWith(prefix) : data === prefix
  );
}

async function askForText(env, screen, state, prompt) {
  await setState(env, screen.userId, {
    ...state,
    chatId: screen.chatId,
    messageId: screen.messageId
  });
  return render(env, screen, `${prompt}\n\nللإلغاء أرسل /cancel.`);
}


// H4_T3 EXTENSIONS — backward-compatible additions.
const BOT_USERNAME = "H4_T3_Files_Bot";
const REQUEST_TEXT = "اكتب اسم الملف أو اللعبة والتفاصيل المطلوبة:";
const PAID_TEXT = "الملفات المدفوعة متاحة عبر التواصل مع المالك:";
const CAMPAIGN_PREFIX = "campaign:";
const CAMPAIGN_BATCH_SIZE = 20;
const CAMPAIGN_DELAY_MS = 55;
const CAMPAIGN_LOCK_KEY = "system:campaign_lock";

async function canPostToChannel(env) {
  const me = await tg(env, "getMe", {});
  if (!me?.ok || !me.result?.id) return false;
  const member = await tg(env, "getChatMember", { chat_id: CHANNEL, user_id: me.result.id });
  return Boolean(member?.ok && ["administrator", "creator"].includes(member.result?.status) && member.result?.can_post_messages !== false);
}

function campaignMarkup(campaign) {
  const buttons = Array.isArray(campaign.buttons) ? campaign.buttons :
    (campaign.buttonText && campaign.buttonUrl ? [{ text: campaign.buttonText, url: campaign.buttonUrl }] : []);
  if (!buttons.length) return undefined;
  const rows = buttons.slice(0, 8).map(button => [{ text: String(button.text).slice(0, 64), url: button.url }]);
  return { inline_keyboard: rows };
}

async function showCampaignPreview(env, screen, campaign, scheduled) {
  const target = campaign.target === "channel" ? "قناة H4_T3" : campaign.target === "both" ? "المستخدمين والقناة" : "مستخدمي البوت";
  const type = campaign.type === "photo" ? "صورة" : campaign.type === "video" ? "فيديو" : "نص";
  const buttons = Array.isArray(campaign.buttons) && campaign.buttons.length
    ? campaign.buttons.map((b, i) => `${i + 1}. ${b.text} — ${b.url}`).join("\n") : "بدون أزرار";
  const confirmationState = { action: "campaign_confirm", campaign, scheduled, chatId: screen.chatId, messageId: screen.messageId };
  if (campaign.automationJobId) await setAutomationAdminState(env, screen.userId, confirmationState);
  else await setState(env, screen.userId, confirmationState);
  if (campaign.type === "photo" && campaign.file_id) await tg(env, "sendPhoto", { chat_id: screen.chatId, photo: campaign.file_id, caption: `معاينة الإعلان\n${campaign.text || ""}`.slice(0, 900) });
  if (campaign.type === "video" && campaign.file_id) await tg(env, "sendVideo", { chat_id: screen.chatId, video: campaign.file_id, caption: `معاينة الإعلان\n${campaign.text || ""}`.slice(0, 900) });
  return render(env, screen, `👁️ معاينة الإعلان\nالنوع: ${type}\nالجمهور: ${target}\nالمحتوى: ${(campaign.text || "وسائط بدون وصف").slice(0, 1200)}\nالأزرار:\n${buttons}\n\n${scheduled ? "بعد التأكيد سيُطلب منك موعد النشر." : "بعد التأكيد سيبدأ الإرسال على دفعات."}`, { inline_keyboard: [
    [{ text: "✅ تأكيد", callback_data: "campaign_confirm" }],
    [{ text: "❌ إلغاء", callback_data: "campaign_discard" }]
  ] });
}

async function sendCampaignToChat(env, campaign, chatId) {
  const reply_markup = campaignMarkup(campaign);
  const isChannel = String(chatId) === String(CHANNEL);
  const footer = isChannel ? "\n\n@H4_T3_Files_Bot" : "";
  const content = `${campaign.text || ""}${footer}`;
  if (campaign.type === "photo") return tg(env, "sendPhoto", {
    chat_id: chatId, photo: campaign.file_id, caption: content.slice(0, 1024),
    ...(reply_markup ? { reply_markup } : {})
  });
  if (campaign.type === "video") return tg(env, "sendVideo", {
    chat_id: chatId, video: campaign.file_id, caption: content.slice(0, 1024),
    ...(reply_markup ? { reply_markup } : {})
  });
  return tg(env, "sendMessage", {
    chat_id: chatId, text: content.slice(0, 4096),
    ...(reply_markup ? { reply_markup } : {})
  });
}

function parseIraqExpiry(value) {
  const v = String(value || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return parseIraqDateTime(`${v} 23:59`);
  return parseIraqDateTime(v);
}

function parseIraqDateTime(value) {
  const match = String(value || "").trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/);
  if (!match) return null;
  const [, y, mo, d, h, mi] = match.map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null;
  const timestamp = Date.UTC(y, mo - 1, d, h - 3, mi);
  const check = new Date(timestamp + 3 * 60 * 60 * 1000);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d || check.getUTCHours() !== h || check.getUTCMinutes() !== mi) return null;
  return timestamp;
}

function allAdminIds(env) {
  return String(env.ADMIN_IDS || "").split(",").map(x => x.trim()).filter(Boolean);
}
function fileId(file, index) {
  if (!file.id) file.id = `old${index}`;
  return String(file.id);
}
async function locateFile(env, id) {
  const cfg = await config(env);
  for (const category of cfg.categories) {
    const files = await getFiles(env, category.id);
    const index = files.findIndex((f, i) => fileId(f, i) === id);
    if (index >= 0) return { category, files, file: files[index], index };
  }
  return null;
}
async function saveLocatedFile(env, found) {
  return saveFiles(env, found.category.id, found.files);
}
function isPublished(file) {
  return !file.status || file.status === "published";
}
function fileButtonLabel(file, index) {
  return `📄 ${String(file.title || `ملف ${index + 1}`).slice(0, 48)}`;
}
async function showLatestFiles(env, screen, page = 0) {
  const cfg = await config(env);
  const activeCodes = await getContentCodes(env);
  const all = [];
  for (const category of cfg.categories || []) {
    const files = await getFiles(env, category.id);
    for (const file of files) {
      if (file.newSystem !== true || !file.file_id || !isPublished(file)) continue;
      if (file.expiresAt && Date.now() > Number(file.expiresAt)) continue;
      all.push({ category, file, createdAt: Number(file.createdAt || file.addedAt || 0) });
    }
  }
  all.sort((a, b) => b.createdAt - a.createdAt);
  const pageSize = 10;
  const pages = Math.max(1, Math.ceil(all.length / pageSize));
  page = Math.max(0, Math.min(pages - 1, Number(page) || 0));
  const visible = all.slice(page * pageSize, (page + 1) * pageSize);
  const rows = visible.map(({ category, file }) => {
    const protectedFile = activeCodes.some(code => code.active !== false && code.targetType === "file" && code.targetId === file.id);
    const title = String(file.title || "ملف").slice(0, 38);
    const categoryTitle = String(category.title || "").slice(0, 16);
    return [{ text: `${protectedFile ? "🔐" : "📄"} ${title} — ${categoryTitle}`.slice(0, 64), callback_data: `latest_get:${file.id}` }];
  });
  if (!all.length) rows.push([{ text: "لا توجد ملفات متاحة حالياً", callback_data: "menu" }]);
  if (pages > 1) {
    const nav = [];
    if (page > 0) nav.push({ text: "⬅️ السابق", callback_data: `latest_page:${page - 1}` });
    nav.push({ text: `${page + 1}/${pages}`, callback_data: "latest_page:0" });
    if (page < pages - 1) nav.push({ text: "التالي ➡️", callback_data: `latest_page:${page + 1}` });
    rows.push(nav);
  }
  rows.push([{ text: "⬅️ القائمة الرئيسية", callback_data: "menu" }]);
  return render(env, screen, `🆕 آخر الملفات المضافة\nعدد الملفات المتاحة: ${all.length}\nاختار الملف:`, { inline_keyboard: rows });
}
async function showCategoryExtended(env, screen, categoryId) {
  const cfg = await config(env);
  const category = findCategory(cfg, categoryId);
  if (!category) return render(env, screen, "القسم غير موجود.");
  const items = await getItems(env, categoryId);
  const files = await getFiles(env, categoryId);
  const rows = [];
  for (const item of items) rows.push([{ text: item.title, callback_data: `item:${categoryId}:${item.id}` }]);
  files.forEach((file, i) => {
    if (file.newSystem === true && file.file_id && isPublished(file) && (!file.expiresAt || Date.now() <= Number(file.expiresAt))) rows.push([{ text: fileButtonLabel(file, i), callback_data: `get:${categoryId}:${i}` }]);
  });
  rows.push([{ text: "⬅️ القائمة الرئيسية", callback_data: "menu" }]);
  return render(env, screen, `📂 ${category.title}\nاختار المحتوى:`, { inline_keyboard: rows });
}
async function deliverManagedFile(env, screen, found) {
  const f = found.file;
  if (!isPublished(f) && !isAdmin(env, screen.userId)) return send(env, screen.chatId, "هذا الملف غير متاح حالياً.");
  if (f.newSystem !== true) return send(env, screen.chatId, "هذا ملف قديم ولم يُنقل إلى نظام الأكواد الجديد بعد.");
  if (f.expiresAt && Date.now() > Number(f.expiresAt)) return send(env, screen.chatId, "انتهت صلاحية الوصول لهذا الملف.");
  const activeCodes = await getContentCodes(env);
  const protectedFile = activeCodes.some(code => code.active !== false && code.targetType === "file" && code.targetId === f.id);
  if (protectedFile) return send(env, screen.chatId, "هذا الملف محمي بكود. أرسل رمز الوصول المخصص له هنا حتى يصلك.");
  return sendManagedDocument(env, screen, found);
}
function iraqDayKey(timestamp = Date.now()) {
  const d = new Date(timestamp + 3 * 60 * 60 * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,"0")}-${String(d.getUTCDate()).padStart(2,"0")}`;
}
function addDailyFileMetric(file, metric, amount = 1) {
  file.dailyMetrics ||= {};
  const day = iraqDayKey();
  file.dailyMetrics[day] ||= { sends: 0, opens: 0, shares: 0, codes: 0 };
  file.dailyMetrics[day][metric] = Number(file.dailyMetrics[day][metric] || 0) + amount;
  for (const key of Object.keys(file.dailyMetrics)) {
    if (Date.now() - Date.parse(key + "T00:00:00+03:00") > 32 * 86400000) delete file.dailyMetrics[key];
  }
}
function sumDailyFileMetric(file, metric, days) {
  const cutoff = Date.now() - days * 86400000;
  return Object.entries(file.dailyMetrics || {}).reduce((sum, [day, values]) =>
    Date.parse(day + "T00:00:00+03:00") >= cutoff ? sum + Number(values?.[metric] || 0) : sum, 0);
}
async function sendManagedDocument(env, screen, found) {
  const f = found.file;
  if (!f.file_id) return send(env, screen.chatId, "ملف التنزيل غير متوفر.");
  if (f.video_id) await tg(env, "sendVideo", { chat_id: screen.chatId, video: f.video_id, caption: `🎥 شرح ${f.title || "الملف"}`.slice(0, 900) });
  const result = await tg(env, "sendDocument", {
    chat_id: screen.chatId, document: f.file_id,
    caption: `${f.title || "📄 ملف"}${f.description ? `\n${f.description}` : ""}`.slice(0, 1000),
    reply_markup: { inline_keyboard: [[{ text: "📤 مشاركة المنشور", url: `https://t.me/share/url?url=${encodeURIComponent(f.channelPostUrl || `https://t.me/${BOT_USERNAME}`)}` }]] }
  });
  if (result.ok) {
    f.sends = Number(f.sends || 0) + 1;
    f.lastSentAt = Date.now();
    addDailyFileMetric(f, "sends");
    await recordFileMetric(env, f.id, "sends");
    try { await saveLocatedFile(env, found); } catch (error) { console.error("Managed file metric KV save failed:", error?.message || error); await notifyIfKvQuota(env,error,"managed_file_metric"); }
  }
  return result;
}
async function countRecentMetric(env, prefix, days) {
  let cursor, count = 0, pages = 0;
  const cutoff = Date.now() - days * 86400000;
  do {
    const page = await env.FILES_KV.list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) });
    count += page.keys.filter(k => {
      const stamp = Number(k.name.slice(prefix.length));
      return Number.isFinite(stamp) && stamp >= cutoff;
    }).length;
    cursor = page.list_complete ? undefined : page.cursor;
    pages++;
  } while (cursor && pages < 10);
  return count;
}
async function countMetricToday(env, prefix) {
  const now = new Date(Date.now() + 3 * 60 * 60 * 1000);
  const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - 3 * 60 * 60 * 1000;
  let cursor, count = 0, pages = 0;
  do {
    const page = await env.FILES_KV.list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) });
    count += page.keys.filter(k => Number(k.name.slice(prefix.length)) >= start).length;
    cursor = page.list_complete ? undefined : page.cursor;
    pages++;
  } while (cursor && pages < 10);
  return count;
}

async function countBlockedUsers(env) {
  if (d1Available(env)) {
    const row = await d1First(env, "SELECT COUNT(*) AS count FROM users WHERE blocked=1");
    if (row) return Number(row.count || 0);
  }
  let cursor, count = 0, pages = 0;
  do {
    const page = await env.FILES_KV.list({ prefix: "user:", limit: 1000, ...(cursor ? { cursor } : {}) });
    for (let i = 0; i < page.keys.length; i += 50) {
      const records = await Promise.all(page.keys.slice(i, i + 50).map(k => env.FILES_KV.get(k.name, "json")));
      count += records.filter(u => u?.blocked).length;
    }
    cursor = page.list_complete ? undefined : page.cursor; pages++;
  } while (cursor && pages < 100);
  return count;
}

async function campaignStats(env) {
  if (d1Available(env)) {
    await ensureCampaignRetrySchema(env);
    const now = Date.now();
    const iraqNow = new Date(now + 3 * 60 * 60 * 1000);
    const todayStart = Date.UTC(iraqNow.getUTCFullYear(), iraqNow.getUTCMonth(), iraqNow.getUTCDate()) - 3 * 60 * 60 * 1000;
    const row = await d1First(env, `SELECT COUNT(*) AS total, COALESCE(SUM(sent+channel_sent),0) AS sent,
      COALESCE(SUM(failed_total+channel_failed_total),0) AS failed,
      SUM(CASE WHEN status IN ('scheduled','queued','sending') THEN 1 ELSE 0 END) AS active,
      SUM(CASE WHEN created_at>=? THEN 1 ELSE 0 END) AS createdToday,
      SUM(CASE WHEN created_at>=? THEN 1 ELSE 0 END) AS created7d FROM campaigns`, todayStart, now-7*86400000);
    if (row) return { total:Number(row.total||0), sent:Number(row.sent||0), failed:Number(row.failed||0), active:Number(row.active||0), createdToday:Number(row.createdToday||0), created7d:Number(row.created7d||0) };
  }
  let cursor, total = 0, sent = 0, failed = 0, active = 0, createdToday = 0, created7d = 0, pages = 0;
  const now = Date.now();
  const today = new Date(now + 3 * 60 * 60 * 1000);
  const todayStart = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()) - 3 * 60 * 60 * 1000;
  do {
    const page = await env.FILES_KV.list({ prefix: CAMPAIGN_PREFIX, limit: 100, ...(cursor ? { cursor } : {}) });
    for (const key of page.keys) {
      const c = await env.FILES_KV.get(key.name, "json");
      if (!c) continue;
      total++;
      if (Number(c.createdAt || 0) >= todayStart) createdToday++;
      if (Number(c.createdAt || 0) >= now - 7 * 86400000) created7d++;
      sent += Number(c.sent || 0) + (c.channelSent ? 1 : 0);
      failed += Number(c.failedTotal ?? c.failed ?? 0) + Number(c.channelFailedTotal ?? (c.channelFailed ? 1 : 0));
      if (["scheduled", "queued", "sending"].includes(c.status)) active++;
    }
    cursor = page.list_complete ? undefined : page.cursor;
    pages++;
  } while (cursor && pages < 20);
  return { total, sent, failed, active, createdToday, created7d };
}

async function showFileAdmin(env, screen, id) {
  const found = await locateFile(env, id);
  if (!found) return render(env, screen, "الملف غير موجود.");
  const f = found.file;
  const metricRows = d1Available(env) ? await d1All(env, "SELECT metric, COALESCE(SUM(count),0) AS total, COALESCE(SUM(CASE WHEN day>=? THEN count ELSE 0 END),0) AS last7, COALESCE(SUM(CASE WHEN day=? THEN count ELSE 0 END),0) AS today FROM file_metrics WHERE file_id=? GROUP BY metric", iraqDayKey(Date.now() - 6 * 86400000), iraqDayKey(), String(id)) : [];
  const metricTotals = Object.fromEntries((metricRows || []).map(row => [row.metric, { total: Number(row.total || 0), last7: Number(row.last7 || 0), today: Number(row.today || 0) }]));
  const status = f.status === "scheduled" ? `مجدول: ${new Date(Number(f.publishAt)).toLocaleString("en-GB", { timeZone: "Asia/Baghdad" })}` : f.status === "hidden" ? "مخفي" : "منشور";
  const sent7 = Math.max(sumDailyFileMetric(f, "sends", 7), metricTotals.sends?.last7 || 0);
  const shared7 = Math.max(sumDailyFileMetric(f, "shares", 7), metricTotals.shares?.last7 || 0);
  const sentToday = Math.max(Number(f.dailyMetrics?.[iraqDayKey()]?.sends || 0), metricTotals.sends?.today || 0);
  const sharedToday = Math.max(Number(f.dailyMetrics?.[iraqDayKey()]?.shares || 0), metricTotals.shares?.today || 0);
  const opens7 = Math.max(sumDailyFileMetric(f, "opens", 7), metricTotals.opens?.last7 || 0);
  const codes7 = Math.max(sumDailyFileMetric(f, "codes", 7), metricTotals.codes?.last7 || 0);
  const codesToday = Math.max(Number(f.dailyMetrics?.[iraqDayKey()]?.codes || 0), metricTotals.codes?.today || 0);
  const sendsTotal = Math.max(Number(f.sends || 0), metricTotals.sends?.total || 0);
  const sharesTotal = Math.max(Number(f.shares || 0), metricTotals.shares?.total || 0);
  const opensTotal = Math.max(Number(f.opens || 0), metricTotals.opens?.total || 0);
  const codesTotal = Math.max(Number(f.accessUses || 0), metricTotals.codes?.total || 0);
  const linkedCodes = (await getContentCodes(env)).filter(x => x.targetType === "file" && x.targetId === id);
  const codeSummary = linkedCodes.length ? linkedCodes.map(x => `${x.code} (${x.active ? "مفعّل" : "معطّل"})`).join("، ") : "لا يوجد — أضف كوداً من إدارة الأكواد";
  return render(env, screen, `📄 ${f.title}\nالحالة: ${status}\nالأكواد: ${codeSummary}\nالصلاحية: ${f.expiresAt ? new Date(Number(f.expiresAt)).toLocaleString("en-GB", { timeZone: "Asia/Baghdad" }) : "غير محدودة"}\nالإرسالات: ${sendsTotal} | اليوم: ${sentToday} | 7 أيام: ${sent7}\nضغطات المشاركة: ${sharesTotal} | اليوم: ${sharedToday} | 7 أيام: ${shared7}\nفتح الروابط: إجمالي ${opensTotal} | آخر 7 أيام ${opens7}\nاستخدامات الرمز: إجمالي ${codesTotal} | اليوم ${codesToday} | 7 أيام ${codes7}`, { inline_keyboard: [
    ...(f.newSystem === true ? [] : [[{ text: "♻️ إدخال الملف إلى نظام الأكواد الجديد", callback_data: `mfnewsystem:${id}` }]]),
    [{ text: "✏️ تغيير الاسم", callback_data: `mfrename:${id}` }],
    [{ text: "📝 تعديل الوصف", callback_data: `mfdesc:${id}` }],
    [{ text: "⏳ الصلاحية", callback_data: `mfexpiry:${id}` }],
    [{ text: "🎥 فيديو توضيحي", callback_data: `mfvideo:${id}` }],
    [{ text: "📂 نقل إلى قسم آخر", callback_data: `mfcategory:${id}` }],
    [{ text: "🔄 استبدال الملف", callback_data: `mfreplace:${id}` }],
    [{ text: f.status === "hidden" ? "👁️ إظهار الملف" : "🙈 إخفاء الملف", callback_data: `mfvisibility:${id}` }],
    [{ text: "🔔 إشعار للمستخدمين", callback_data: `mfnotify:${id}` }],
    [{ text: "🗑️ حذف الملف", callback_data: `mfdeleteask:${id}` }],
    [{ text: "⬅️ رجوع", callback_data: `items:${found.category.id}` }]
  ] });
}
async function beginFileCreation(env, screen, categoryId) {
  await setState(env, screen.userId, { action: "managed_file_title", categoryId, chatId: screen.chatId, messageId: screen.messageId });
  return render(env, screen, "أرسل اسم الملف:");
}
async function showCampaignMenu(env, screen) {
  return render(env, screen, "📢 نشر على القناة وإدارة الحملات\nاكتب منشورك، ثم اختر القناة أو مستخدمي البوت أو الاثنين. النص والصورة والفيديو مدعومة، ويُضاف معرّف البوت تلقائياً أسفل منشورات القناة.", { inline_keyboard: [
    [{ text: "➕ إعلان فوري", callback_data: "campaign_new" }],
    [{ text: "🕒 إعلان مجدول", callback_data: "campaign_schedule" }],
    [{ text: "📋 الإعلانات المجدولة", callback_data: "campaign_list" }],
    [{ text: "⬅️ لوحة الإدارة", callback_data: "adm" }]
  ] });
}
async function startCampaign(env, screen, scheduled) {
  await setState(env, screen.userId, { action: scheduled ? "campaign_schedule_content" : "campaign_content", chatId: screen.chatId, messageId: screen.messageId });
  return render(env, screen, "أرسل نص الإعلان، أو صورة/فيديو مع وصف.\nبعدها تختار الجمهور وتضيف زر رابط اختياري:");
}
async function saveAutomationCampaignMetadata(env, campaign) {
  if (!campaign?.automationJobId) return true;
  const now = Date.now();
  const result = await d1Run(env, `INSERT INTO automation_campaign_metadata
    (campaign_id,job_id,language,created_at,updated_at) VALUES(?,?,?,?,?)
    ON CONFLICT(campaign_id) DO UPDATE SET job_id=excluded.job_id,
      language=excluded.language,updated_at=excluded.updated_at`,
    String(campaign.id), String(campaign.automationJobId),
    campaign.automationLanguage === "en" ? "en" : "ar", now, now);
  return Boolean(result);
}

async function loadAutomationCampaignMetadata(env, campaign) {
  if (!campaign?.id || !d1Available(env)) return campaign;
  const row = await d1First(env, "SELECT job_id,language FROM automation_campaign_metadata WHERE campaign_id=?", String(campaign.id));
  if (row) {
    campaign.automationJobId = row.job_id;
    campaign.automationLanguage = row.language;
  }
  return campaign;
}

async function saveCampaign(env, campaign) {
  campaign.updatedAt = Date.now();
  if (d1Available(env) && await ensureCampaignRetrySchema(env)) {
    const saved = await syncCampaignD1(env, campaign);
    if (saved) {
      if (campaign.automationJobId && !(await saveAutomationCampaignMetadata(env, campaign))) {
        throw new Error("D1 automation campaign metadata is unavailable; KV fallback is disabled for AI content campaigns");
      }
      return saved;
    }
  }
  if (campaign.automationJobId) {
    throw new Error("D1 is required for AI content campaigns; refusing to write this campaign to KV");
  }
  return env.FILES_KV.put(`${CAMPAIGN_PREFIX}${campaign.id}`, JSON.stringify(campaign));
}
function campaignFromD1(row) {
  if (!row) return null;
  let buttons = [], pendingUserKeys = [];
  try { buttons = JSON.parse(row.buttons_json || "[]"); } catch {}
  try { pendingUserKeys = JSON.parse(row.pending_keys_json || "[]"); } catch {}
  return {
    id:row.id,type:row.type,target:row.target,status:row.status,text:row.text,file_id:row.file_id,
    buttons,runAt:row.run_at,createdAt:row.created_at,updatedAt:row.updated_at,sent:Number(row.sent||0),failed:Number(row.failed||0),failedTotal:Number(row.failed_total ?? row.failed ?? 0),
    channelSent:Boolean(row.channel_sent),channelFailed:Boolean(row.channel_failed),channelFailedTotal:Number(row.channel_failed_total ?? row.channel_failed ?? 0),channelDone:Boolean(row.channel_done),
    usersDone:Boolean(row.users_done),cursor:row.cursor,pendingUserKeys,pendingUserIndex:Number(row.pending_index||0),
    usersListComplete:Boolean(row.pending_list_complete),cancelRequested:Boolean(row.cancel_requested),
    retryAfterAt:row.retry_after_at,lastError:row.last_error,completed:Boolean(row.completed),retryMode:Boolean(row.retry_mode)
  };
}
async function loadCampaign(env, id) {
  const row = await d1First(env, "SELECT * FROM campaigns WHERE id=?", String(id));
  const durable = row ? await loadAutomationCampaignMetadata(env, campaignFromD1(row)) : null;
  if (durable?.automationJobId) return durable; // Avoid a KV read for AI-created campaigns.
  const cached = await env.FILES_KV.get(`${CAMPAIGN_PREFIX}${id}`, "json");
  if (cached && (!durable || Number(cached.updatedAt || cached.createdAt || 0) > Number(durable.updatedAt || durable.createdAt || 0))) return cached;
  return durable || cached;
}
async function listCampaigns(env, limit = 50) {
  const merged = new Map();
  const rows = await d1All(env, "SELECT * FROM campaigns ORDER BY created_at DESC LIMIT ?", Number(limit));
  if (rows) return rows.map(campaignFromD1).filter(c => c?.id).sort((a,b) => Number(b.createdAt || 0) - Number(a.createdAt || 0)).slice(0,limit);
  for (const row of (rows || [])) {
    const campaign = campaignFromD1(row);
    if (campaign?.id) merged.set(String(campaign.id), campaign);
  }
  // KV remains the compatibility source. Merge it rather than hiding older
  // campaigns when D1 contains only a partial migration.
  let cursor, pages = 0;
  do {
    const page = await env.FILES_KV.list({prefix:CAMPAIGN_PREFIX,limit:100,...(cursor?{cursor}:{})});
    for (const key of page.keys) {
      const campaign = await env.FILES_KV.get(key.name, "json");
      if (campaign?.id) {
        const keyId = String(campaign.id), current = merged.get(keyId);
        if (!current || Number(campaign.updatedAt || campaign.createdAt || 0) > Number(current.updatedAt || current.createdAt || 0)) merged.set(keyId, campaign);
      }
    }
    cursor=page.list_complete?undefined:page.cursor;
    pages++;
  } while(cursor&&pages<10);
  return [...merged.values()].sort((a,b)=>Number(b.createdAt||0)-Number(a.createdAt||0)).slice(0,limit);
}

async function showCampaignList(env, screen) {
  const campaigns = await listCampaigns(env, 50);
  const active = [], completed = [];
  for (const c of campaigns) {
    const target = c.target === "channel" ? "القناة" : c.target === "both" ? "الاثنين" : "المستخدمين";
    const label = `${c.status === "scheduled" ? "🕒" : c.status === "sent" ? "✅" : c.status === "cancelled" ? "⛔" : c.status === "paused_error" ? "⚠️" : "📤"} ${target} — ${(c.text || "إعلان وسائط").slice(0, 28)}`;
    const row = [{ text: label, callback_data: `campaign_view:${c.id}` }];
    if (["scheduled", "queued", "sending"].includes(c.status)) active.push(row);
    else completed.push(row);
  }
  const rows = [...active.slice(0, 40), ...completed.slice(0, 10)];
  rows.push([{ text: "⬅️ رجوع", callback_data: "campaigns" }]);
  return render(env, screen, rows.length > 1 ? "الحملات النشطة وآخر الحملات المنتهية (اضغط لعرض التفاصيل):" : "ماكو حملات حالياً.", { inline_keyboard: rows });
}

async function showCampaignDetails(env, screen, id) {
  const campaign = await loadCampaign(env, id);
  if (!campaign) return render(env, screen, "الحملة غير موجودة.");
  const target = campaign.target === "channel" ? "القناة" : campaign.target === "both" ? "القناة والمستخدمين" : "المستخدمين";
  const buttons = Array.isArray(campaign.buttons) ? campaign.buttons.map(b => b.text).join("، ") : "بدون";
  const date = campaign.runAt ? new Date(Number(campaign.runAt)).toLocaleString("en-GB", { timeZone: "Asia/Baghdad" }) : "فوري";
  const rows = [];
  if (["scheduled", "queued"].includes(campaign.status)) {
    rows.push([{ text: "✏️ تعديل المحتوى/الوصف", callback_data: `campaign_edit_text:${id}` }]);
    rows.push([{ text: "🔗 تعديل الأزرار", callback_data: `campaign_edit_buttons:${id}` }]);
    if (campaign.status === "scheduled") rows.push([{ text: "🕒 تعديل الموعد", callback_data: `campaign_edit_time:${id}` }]);
    rows.push([{ text: "⛔ إلغاء الحملة", callback_data: `campaign_cancel:${id}` }]);
  } else if (campaign.status === "sending") {
    rows.push([{ text: "⛔ إيقاف بعد الدفعة الحالية", callback_data: `campaign_cancel:${id}` }]);
  }
  if (campaign.status === "paused_error" || (campaign.status === "sent" && (Number(campaign.failed || 0) > 0 || campaign.channelFailed))) rows.push([{ text: campaign.status === "paused_error" ? "▶️ استئناف بعد مراجعة الخطأ" : "🔁 إعادة محاولة الإرسال الفاشل فقط", callback_data: `campaign_retry:${id}` }]);
  rows.push([{ text: "⬅️ قائمة الحملات", callback_data: "campaign_list" }]);
  return render(env, screen, `📣 تفاصيل الحملة\nالحالة: ${campaign.status}\nالجمهور: ${target}\nالموعد: ${date}\nالنص: ${(campaign.text || "وسائط بدون وصف").slice(0, 1000)}\nالأزرار: ${buttons}\nتم الإرسال للمستخدمين: ${campaign.sent || 0}\nفشل: ${campaign.failed || 0}\nالقناة: ${campaign.channelSent ? "تم النشر" : campaign.channelFailed ? "فشل" : "غير منشور"}`, { inline_keyboard: rows });
}

async function queueCampaign(env, campaign) {
  campaign.status = campaign.runAt && campaign.runAt > Date.now() ? "scheduled" : "queued";
  campaign.createdAt = campaign.createdAt || Date.now();
  campaign.sent = Number(campaign.sent || 0);
  campaign.failed = Number(campaign.failed || 0);
  campaign.cursor = d1Available(env) && campaign.target !== "channel" ? "d1:" : null;
  campaign.pendingUserKeys = [];
  campaign.pendingUserIndex = 0;
  campaign.usersListComplete = false;
  campaign.usersDone = campaign.target === "channel";
  campaign.channelDone = false;
  await saveCampaign(env, campaign);
  await monitorLog(env, "low", "admin", "campaign_queued", `جدولة/بدء حملة ${campaign.id}`, { target: campaign.target, status: campaign.status });
  return campaign;
}

async function processCampaign(env, campaign) {
  const now = Date.now();
  if (Number(campaign.retryAfterAt || 0) > now) return false;
  if (campaign.status === "scheduled" && Number(campaign.runAt) > now) return false;
  if (!["scheduled", "queued", "sending"].includes(campaign.status)) return false;
  if (campaign.cancelRequested) {
    campaign.status = "cancelled";
    campaign.cancelledAt = Date.now();
    await saveCampaign(env, campaign);
    return true;
  }
  campaign.status = "sending";
  if (campaign.target !== "channel" && campaign.target !== "both") campaign.channelDone = true;

  if ((campaign.target === "channel" || campaign.target === "both") && !campaign.channelDone) {
    const result = await sendCampaignToChat(env, campaign, CHANNEL);
    if (result?.ok) {
      campaign.channelSent = true;
      campaign.channelDone = true;
      delete campaign.retryAfterAt;
      if (campaign.automationJobId && result?.result?.message_id) {
        const language = campaign.automationLanguage === "en" ? "en" : "ar";
        const shareText = language === "en"
          ? "Follow Files Tanjiro for PUBG MOBILE updates and guides."
          : "تابع قناة ملفات تانجيرو للتحديثات والشروحات ومحتوى اللاعبين.";
        const buttons = Array.isArray(campaign.buttons) ? campaign.buttons.map(button => ({ ...button })) : [];
        if (buttons.length) {
          buttons[0].text = language === "en" ? "Share this post" : "شارك المنشور";
          buttons[0].url = "https://t.me/share/url?url=" + encodeURIComponent(CHANNEL_URL + "/" + String(result.result.message_id)) + "&text=" + encodeURIComponent(shareText);
          const edited = await tg(env, "editMessageReplyMarkup", {
            chat_id: CHANNEL,
            message_id: result.result.message_id,
            reply_markup: campaignMarkup({ ...campaign, buttons })
          });
          if (!edited?.ok) await monitorLog(env, "low", "publishing", "content_share_button_failed", edited?.description || "Could not add post share link", { operation_id: campaign.id });
        }
      }
    } else if (result?.error_code === 429 || Number(result?.error_code || 0) >= 500) {
      campaign.retryAfterAt = Date.now() + Math.max(5000, Number(result?.parameters?.retry_after || 60) * 1000);
      campaign.channelFailed = true;
      campaign.channelFailedTotal = Number(campaign.channelFailedTotal || 0) + 1;
      campaign.lastError = result?.description || "temporary_channel_error";
      campaign.status = "paused_error";
      await saveCampaign(env, campaign);
      return false;
    } else {
      campaign.channelFailed = true;
      campaign.channelFailedTotal = Number(campaign.channelFailedTotal || 0) + 1;
      campaign.lastError = result?.description || "channel_send_failed";
      campaign.channelDone = true;
    }
    await saveCampaign(env, campaign);
  }

  if (campaign.target !== "channel" && !campaign.usersDone) {
    let processed = 0;
    campaign.pendingUserKeys = Array.isArray(campaign.pendingUserKeys) ? campaign.pendingUserKeys : [];
    campaign.pendingUserIndex = Number(campaign.pendingUserIndex || 0);

    while (processed < CAMPAIGN_BATCH_SIZE && !campaign.usersDone) {
      // Refill a persisted page only after every key in the previous page was handled.
      if (campaign.pendingUserIndex >= campaign.pendingUserKeys.length) {
        if (campaign.usersListComplete) {
          campaign.usersDone = true;
          campaign.cursor = null;
          break;
        }
        if (typeof campaign.cursor === "string" && campaign.cursor.startsWith("d1:")) {
          const afterId = campaign.cursor.slice(3);
          const users = await d1All(env, "SELECT telegram_id AS id FROM users WHERE telegram_id>? ORDER BY telegram_id LIMIT 1000", afterId);
          if (!users) { campaign.status = "paused_error"; campaign.lastError = "d1_user_pagination_failed"; await saveCampaign(env, campaign); return false; }
          campaign.pendingUserKeys = users.map(user => String(user.id));
          campaign.pendingUserIndex = 0;
          campaign.usersListComplete = users.length < 1000;
          if (users.length) campaign.cursor = "d1:" + String(users[users.length - 1].id);
        } else {
          const page = await env.FILES_KV.list({ prefix: "user:", limit: 1000, ...(campaign.cursor ? { cursor: campaign.cursor } : {}) });
          campaign.pendingUserKeys = page.keys.map(k => k.name);
          campaign.pendingUserIndex = 0;
          campaign.cursor = page.list_complete ? null : page.cursor;
          campaign.usersListComplete = Boolean(page.list_complete);
        }
        if (!campaign.pendingUserKeys.length) { campaign.usersDone = campaign.usersListComplete; await saveCampaign(env, campaign); if (campaign.usersDone) break; continue; }
      }

      const keyName = campaign.pendingUserKeys[campaign.pendingUserIndex];
      const useD1Users = typeof campaign.cursor === "string" && campaign.cursor.startsWith("d1:");
      const user = useD1Users ? await d1First(env, "SELECT telegram_id AS id, first_name, username, blocked, first_seen, last_seen FROM users WHERE telegram_id=?", String(keyName)) : await env.FILES_KV.get(keyName, "json");
      if (campaign.retryMode && user?.id) {
        const previous = await getCampaignRecipientStatus(env,campaign.id,user.id);
        if (!previous || !["failed","retry"].includes(previous.status)) {
          if (previous?.status === "failed") campaign.failed++;
          campaign.pendingUserIndex++; processed++; continue;
        }
      }
      if (campaign.retryMode && user?.blocked) {
        campaign.failed++;
        campaign.failedTotal = Number(campaign.failedTotal ?? campaign.failed - 1) + 1;
        await recordCampaignRecipient(env,campaign.id,user.id,"failed","user_blocked",user);
        campaign.pendingUserIndex++; processed++; continue;
      }
      if (user?.id && !user.blocked) {
        const result = await sendCampaignToChat(env, campaign, user.id);
        if (result?.ok) {
          campaign.sent++;
          await recordCampaignRecipient(env, campaign.id, user.id, "sent", null, user);
          delete campaign.retryAfterAt;
        } else if (result?.error_code === 429 || Number(result?.error_code || 0) >= 500) {
          campaign.retryAfterAt = Date.now() + Math.max(5000, Number(result?.parameters?.retry_after || 60) * 1000);
          campaign.lastError = result?.description || "temporary_send_error";
          campaign.status = "paused_error";
          await recordCampaignRecipient(env, campaign.id, user.id, "retry", campaign.lastError, user);
          await saveCampaign(env, campaign);
          return false; // Admin must explicitly resume after reviewing the failure.
        } else {
          campaign.failed++;
          campaign.failedTotal = Number(campaign.failedTotal ?? campaign.failed - 1) + 1;
          await recordCampaignRecipient(env, campaign.id, user.id, "failed", result?.description || "send_failed", user);
          if (String(result?.description || "").includes("bot was blocked") || String(result?.description || "").includes("user is deactivated")) {
            user.blocked = true;
            if (!useD1Users) { try { await env.FILES_KV.put(keyName, JSON.stringify(user)); } catch (error) { console.error("Could not mark blocked user:", error?.message || error); } }
            await d1Run(env, "UPDATE users SET blocked=1, updated_at=? WHERE telegram_id=?", Date.now(), String(user.id));
          }
        }
      }
      campaign.pendingUserIndex++;
      processed++;
      if (processed < CAMPAIGN_BATCH_SIZE && !campaign.usersDone) await new Promise(resolve => setTimeout(resolve, CAMPAIGN_DELAY_MS));
    }
    await saveCampaign(env, campaign);
    if (campaign.pendingUserIndex >= campaign.pendingUserKeys.length && campaign.usersListComplete) campaign.usersDone = true;
  } else campaign.usersDone = true;

  if (campaign.cancelRequested) {
    campaign.status = "cancelled";
    campaign.cancelledAt = Date.now();
  } else if (campaign.usersDone && campaign.channelDone) {
    campaign.status = "sent";
    campaign.sentAt = Date.now();
    campaign.completed = true;
    campaign.retryMode = false;
  }
  await saveCampaign(env, campaign);
  return campaign.completed === true;
}

async function requestAdminHelp(env, message, kind, body) {
  const who = `${message.from.first_name || ""} (@${message.from.username || "بدون معرف"}) — ID ${message.from.id}`;
  for (const adminId of allAdminIds(env)) {
    await send(env, adminId, `${kind}\n${who}\n\n${body}`.slice(0, 3900));
  }
}
async function userToolsKeyboard(env, screen) {
  return render(env, screen, "اختار الخدمة:", { inline_keyboard: [
    [{ text: "📩 طلب ملف", callback_data: "user_request" }],
    [{ text: "🚩 الإبلاغ عن ملف", callback_data: "user_report" }],
    [{ text: "💎 الملفات المدفوعة", callback_data: "user_paid" }],
    [{ text: "⬅️ القائمة الرئيسية", callback_data: "menu" }]
  ] });
}
async function showOneTimeReplyKeyboard(env, chatId, userId = null) {
  const cfg = await config(env);
  const enabled = (cfg.replyButtons || []).filter(x => x.enabled !== false);
  const rows = [];
  const columns = Math.max(1, Math.min(3, Number(cfg.replyColumns || 2)));
  for (let i = 0; i < enabled.length; i += columns) rows.push(enabled.slice(i, i + columns).map(x => ({ text: x.title })));
  return send(env, chatId, "اختصارات سريعة:", {
    keyboard: rows.length ? rows : [[{ text: "القائمة الرئيسية" }]],
    resize_keyboard: true,
    one_time_keyboard: false,
    is_persistent: true,
    input_field_placeholder: "اكتب رمز المحتوى أو اختر خدمة"
  });
}


async function countFileStats(env) {
  const cfg = await config(env);
  const metricRows = d1Available(env) ? await d1All(env, "SELECT file_id, metric, SUM(count) AS total FROM file_metrics GROUP BY file_id, metric") : null;
  const metricMap = new Map();
  for (const row of metricRows || []) { if (!metricMap.has(String(row.file_id))) metricMap.set(String(row.file_id), {}); metricMap.get(String(row.file_id))[row.metric] = Number(row.total || 0); }
  let totalFiles = 0, published = 0, hidden = 0, scheduled = 0, sends = 0, shares = 0, protectedFiles = 0;
  const top = [];
  for (const category of cfg.categories) for (const f of await getFiles(env, category.id)) {
    totalFiles++;
    if (f.status === "hidden") hidden++; else if (f.status === "scheduled") scheduled++; else published++;
    const durable = metricMap.get(String(f.id)) || {};
    const fileSends = Math.max(Number(f.sends || 0), Number(durable.sends || 0));
    const fileShares = Math.max(Number(f.shares || 0), Number(durable.shares || 0));
    const fileOpens = Math.max(Number(f.opens || 0), Number(durable.opens || 0));
    sends += fileSends; shares += fileShares;
    top.push({ title: f.title || "ملف", opens: fileOpens, sends: fileSends });
  }
  const codes = await getContentCodes(env);
  protectedFiles = new Set(codes.filter(x => x.active !== false && x.targetType === "file").map(x => x.targetId)).size;
  top.sort((a, b) => b.opens - a.opens || b.sends - a.sends);
  return { totalFiles, published, hidden, scheduled, sends, shares, protectedFiles, top: top.slice(0, 5) };
}

async function exportCsv(env, chatId) {
  const rows = [["record_type","id","name_or_title","category_or_target","status","first_seen","last_seen","sends","opens","shares","access_uses","sent","failed","created_at"]];
  const cfg = await config(env);
  for (const c of cfg.categories) {
    const files = await getFiles(env, c.id);
    for (const f of files) rows.push(["file", f.id || "legacy", f.title || "", c.title, f.status || "published", "", "", f.sends || 0, f.opens || 0, f.shares || 0, f.accessUses || 0, "", "", f.createdAt || ""]);
  }
  const d1Users = await d1All(env, "SELECT telegram_id AS id, first_name, username, blocked, first_seen, last_seen FROM users ORDER BY telegram_id LIMIT 50000");
  if (d1Users) {
    for (const u of d1Users) rows.push(["user", u.id, String(u.first_name || "") + (u.username ? " @" + u.username : ""), u.blocked ? "blocked" : "tracked", "", u.first_seen || "", u.last_seen || "", "", "", "", "", "", "", ""]);
  } else {
    let cursor, pages = 0;
    do {
      const page = await env.FILES_KV.list({ prefix: "user:", limit: 1000, ...(cursor ? { cursor } : {}) });
      for (let i = 0; i < page.keys.length; i += 50) {
        const records = await Promise.all(page.keys.slice(i, i + 50).map(k => env.FILES_KV.get(k.name, "json")));
        for (const u of records) if (u) rows.push(["user", u.id, String(u.first_name || "") + (u.username ? " @" + u.username : ""), u.blocked ? "blocked" : "tracked", "", u.first_seen || "", u.last_seen || "", "", "", "", "", "", "", ""]);
      }
      cursor = page.list_complete ? undefined : page.cursor; pages++;
    } while (cursor && pages < 100);
  }
  const campaigns = await listCampaigns(env, 1000);
  for (const c of campaigns || []) rows.push(["campaign", c.id, c.text || "media", c.target || "users", c.status || "", "", "", "", "", "", "", c.sent || 0, c.failed || 0, c.createdAt || ""]);
  const safeCsvCell = value => { let cell = String(value ?? ""); if (/^[=+@-]/.test(cell)) cell = "'" + cell; return "\"" + cell.replaceAll("\"", "\"\"") + "\""; };
  const csv = String.fromCharCode(0xFEFF) + rows.map(row => row.map(safeCsvCell).join(",")).join(String.fromCharCode(13,10));
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("document", new Blob([csv], { type: "text/csv;charset=utf-8" }), "h4t3-report.csv");
  const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendDocument`, { method: "POST", body: form });
  return response.json();
}

async function handleCallback(env, cb) {
  const userId = cb.from.id;
  const data = cb.data || "";
  const message = cb.message;
  if (!message) return;

  const screen = {
    userId,
    chatId: message.chat.id,
    messageId: message.message_id
  };
  // Acknowledge the tap before storage work so Telegram never leaves the button spinning.
  await answerCallback(env, cb.id);
  const automationCallback = data.startsWith("content_") || data.startsWith("auto_msg_") ||
    data === "auto_messages" || data === "campaign_confirm" || data === "campaign_discard";
  if (!automationCallback) {
    await saveScreen(env, userId, screen);
    await trackUser(env, cb.from);
  }

  if (isAdminCallback(data) && !isAdmin(env, userId)) {
    return answerCallback(env, cb.id, "هذا الزر خاص بالإدارة.");
  }

  if (data === "retry_start") {
    const retryScreen = { userId, chatId: screen.chatId, messageId: screen.messageId };
    try {
      if (!(await requireSubscription(env, retryScreen))) return;
      const pending = await getState(env, userId);
      if (pending?.action === "pending_code") { await clearState(env, userId); return processAccessCode(env, retryScreen, pending.code); }
      if (pending?.action === "pending_file_link") {
        await clearState(env, userId);
        const found = await locateFile(env, pending.fileId);
        if (found && found.file.newSystem === true && isPublished(found.file)) {
          found.file.opens = Number(found.file.opens || 0) + 1;
          addDailyFileMetric(found.file, "opens");
          await recordFileMetric(env, found.file.id, "opens");
          await saveLocatedFile(env, found);
          return deliverManagedFile(env, retryScreen, found);
        }
      }
      return showMain(env, retryScreen);
    } catch (error) {
      console.error("retry_start failed:", error?.message || error);
      return send(env, screen.chatId, "الخدمة تواجه عطلاً مؤقتاً. حاول بعد قليل.");
    }
  }

  if (data === "check_sub") {
    const membership = await subscribed(env, userId);
    if (membership === null) return requireSubscription(env, screen);
    if (membership === true) {
      const pending = await getState(env, userId);
      if (pending?.action === "pending_code") {
        await clearState(env, userId);
        return processAccessCode(env, screen, pending.code);
      }
      if (pending?.action === "pending_file_link") {
        await clearState(env, userId);
        const found = await locateFile(env, pending.fileId);
        if (found && found.file.newSystem === true && isPublished(found.file)) {
          found.file.opens = Number(found.file.opens || 0) + 1;
          addDailyFileMetric(found.file, "opens");
          await recordFileMetric(env, found.file.id, "opens");
          await saveLocatedFile(env, found);
          return deliverManagedFile(env, screen, found);
        }
      }
      return showMain(env, screen);
    }
    return requireSubscription(env, screen);
  }

  if (!isAdmin(env, userId) && !(await requireSubscription(env, screen))) {
    return;
  }

  if (data === "user_tools") return userToolsKeyboard(env, screen);
  if (data === "user_paid") return render(env, screen, PAID_TEXT, { inline_keyboard: [[{ text: "💎 تواصل لشراء الملفات", url: OWNER_URL }], [{ text: "⬅️ رجوع", callback_data: "user_tools" }]] });
  if (data === "user_request" || data === "user_report") {
    return askForText(env, screen, { action: data === "user_request" ? "user_request" : "user_report" }, data === "user_request" ? REQUEST_TEXT : "اكتب اسم الملف وسبب الإبلاغ عنه:");
  }
  if (data.startsWith("share:")) {
    const id = data.slice(6);
    const found = await locateFile(env, id);
    if (!found || !isPublished(found.file) || (found.file.expiresAt && Date.now() > Number(found.file.expiresAt))) return render(env, screen, "الملف غير متاح للمشاركة حالياً.");
    found.file.shares = Number(found.file.shares || 0) + 1;
    addDailyFileMetric(found.file, "shares");
    await recordFileMetric(env, found.file.id, "shares");
    await saveLocatedFile(env, found);
    const shareTarget = found.file.channelPostUrl || `https://t.me/${BOT_USERNAME}`;
    return render(env, screen, "مشاركة منشور الملف:", { inline_keyboard: [[{ text: "📤 مشاركة المنشور", url: `https://t.me/share/url?url=${encodeURIComponent(shareTarget)}` }], [{ text: "⬅️ رجوع", callback_data: `cat:${found.category.id}` }]] });
  }
  if (data.startsWith("mfile:")) return showFileAdmin(env, screen, data.slice(6));
  if (data.startsWith("mfnewsystem:")) {
    const id = data.slice(12), found = await locateFile(env, id);
    if (!found) return render(env, screen, "الملف غير موجود.");
    found.file.newSystem = true;
    await saveLocatedFile(env, found);
    return render(env, screen, "تم إدخال الملف إلى النظام الجديد. أضف له كوداً من إدارة الأكواد.", { inline_keyboard: [[{ text: "🔐 إدارة الأكواد", callback_data: "codes_admin" }], [{ text: "إدارة الملف", callback_data: `mfile:${id}` }]] });
  }
  if (data.startsWith("mfvisibility:")) {
    const f = await locateFile(env, data.slice(13));
    if (!f) return render(env, screen, "الملف غير موجود.");
    f.file.status = f.file.status === "hidden" ? "published" : "hidden";
    await saveLocatedFile(env, f);
    return showFileAdmin(env, screen, data.slice(13));
  }
  if (data.startsWith("mfdeleteask:")) {
    const id = data.slice(12);
    return render(env, screen, "متأكد تريد حذف الملف نهائياً؟", { inline_keyboard: [[{ text: "نعم، احذف", callback_data: `mfdelete:${id}` }], [{ text: "إلغاء", callback_data: `mfile:${id}` }]] });
  }
  if (data.startsWith("mfdelete:")) {
    const id = data.slice(9), f = await locateFile(env, id);
    if (!f) return render(env, screen, "الملف غير موجود.");
    f.files.splice(f.index, 1); await saveFiles(env, f.category.id, f.files);
    const codes = await getContentCodes(env); let changed = false;
    for (const code of codes) if (code.targetType === "file" && code.targetId === id) { code.active = false; code.disabledReason = "file_deleted"; changed = true; }
    if (changed) await saveContentCodes(env, codes);
    return showAdminItems(env, screen, f.category.id);
  }
  if (data.startsWith("mfcategory:")) {
    const id = data.slice("mfcategory:".length);
    const cfg = await config(env);
    const found = await locateFile(env, id);
    if (!found) return render(env, screen, "الملف غير موجود.");
    const rows = cfg.categories.filter(c => c.id !== found.category.id).map(c => [{ text: c.title, callback_data: `mfcatmove:${id}:${c.id}` }]);
    rows.push([{ text: "⬅️ رجوع", callback_data: `mfile:${id}` }]);
    return render(env, screen, "اختار القسم الجديد:", { inline_keyboard: rows });
  }
  if (data.startsWith("mfcatmove:")) {
    const [, id, targetCategoryId] = data.split(":");
    const found = await locateFile(env, id);
    const cfg = await config(env);
    const target = findCategory(cfg, targetCategoryId);
    if (!found || !target) return render(env, screen, "الملف أو القسم غير موجود.");
    if (found.category.id === targetCategoryId) return showFileAdmin(env, screen, id);
    const destination = await getFiles(env, targetCategoryId);
    if (destination.length >= 500) return render(env, screen, "القسم الجديد وصل للحد الأقصى (500 ملف).");
    found.files.splice(found.index, 1);
    destination.push(found.file);
    await saveFiles(env, found.category.id, found.files);
    await saveFiles(env, targetCategoryId, destination);
    return showFileAdmin(env, screen, id);
  }

  if (data.startsWith("mfreplace:")) {
    const id = data.slice(10);
    await setState(env, userId, { action: "mf_replace", fileId: id, chatId: screen.chatId, messageId: screen.messageId });
    return render(env, screen, "أرسل الملف الجديد كـ Document:");
  }
  if (data.startsWith("mfrename:") || data.startsWith("mfdesc:") || data.startsWith("mfexpiry:") || data.startsWith("mfvideo:")) {
    const [action, id] = data.split(":");
    const actions = { mfrename: ["mf_rename", "أرسل الاسم الجديد:"], mfdesc: ["mf_desc", "أرسل الوصف الجديد:"], mfexpiry: ["mf_expiry", "أرسل تاريخ انتهاء الصلاحية بصيغة YYYY-MM-DD أو اكتب unlimited:"], mfvideo: ["mf_video", "أرسل فيديو توضيحي:" ] };
    const [stateAction, prompt] = actions[action];
    await setState(env, userId, { action: stateAction, fileId: id, chatId: screen.chatId, messageId: screen.messageId });
    return render(env, screen, prompt);
  }
  if (data.startsWith("mfnotify:")) {
    const id = data.slice(9), f = await locateFile(env, id);
    if (!f) return render(env, screen, "الملف غير موجود.");
    await setState(env, userId, { action: "mf_notify_confirm", fileId: id });
    return render(env, screen, "إرسال إشعار لهذا الملف إلى المستخدمين المسجلين؟", { inline_keyboard: [[{ text: "إرسال الإشعار", callback_data: `mfnotifygo:${id}` }], [{ text: "إلغاء", callback_data: `mfile:${id}` }]] });
  }
  if (data.startsWith("mfnotifygo:")) {
    const id = data.slice(11), f = await locateFile(env, id);
    if (!f) return render(env, screen, "الملف غير موجود.");
    if (f.file.status === "hidden") return render(env, screen, "الملف مخفي. انشره أولاً قبل إرسال إشعار عنه.", { inline_keyboard: [[{ text: "⬅️ إدارة الملف", callback_data: `mfile:${id}` }]] });
    await queueCampaign(env, { id: makeId("ad"), type: "text", target: "users", text: `📢 ملف جديد: ${f.file.title}\n${f.file.description || ""}\nافتح البوت للتنزيل: https://t.me/${BOT_USERNAME}?start=file_${id}`, runAt: f.file.status === "scheduled" ? f.file.publishAt : Date.now(), status: "queued" });
    return render(env, screen, f.file.status === "scheduled" ? "تمت جدولة الإشعار مع موعد نشر الملف." : "تمت إضافة الإشعار إلى قائمة الإرسال وسيُرسل على دفعات.", { inline_keyboard: [[{ text: "⬅️ إدارة الملف", callback_data: `mfile:${id}` }]] });
  }
  if (data === "export_csv") {
    const result = await exportCsv(env, screen.chatId);
    return render(env, screen, result?.ok ? "تم إرسال ملف CSV." : "تعذر إرسال ملف CSV. راجع سجلات Worker.", { inline_keyboard: [[{ text: "⬅️ لوحة الإدارة", callback_data: "adm" }]] });
  }

  if (data === "content_center") return showContentCenter(env, screen);
  if (data === "content_collect") {
    try {
      const result = await collectOfficialContentIdeas(env);
      const generated = result.inserted > 0 ? await generatePendingContentDrafts(env, 3) : { found: 0, created: 0, errors: [] };
      const diagnostic = (result.diagnostics || []).map(item =>
        String(item.status || "ERR") + " | " + String(item.url || "").replace("https://www.pubgmobile.com", "") +
        " | bytes " + Number(item.bytes || 0) + " | anchors " + Number(item.anchors || 0) +
        " | links " + Number(item.candidates || 0) + (item.error ? " | " + item.error : "")
      ).join("\n");
      return render(env, screen,
        "فحص مصدر PUBG MOBILE\nالروابط المستخرجة: " + result.discovered +
        "\nالأفكار الجديدة: " + result.inserted +
        "\nالمسودات المولدة: " + generated.created +
        (generated.errors.length ? "\nأخطاء التوليد: " + generated.errors.slice(0, 2).join(" | ") : "") +
        "\n\nتشخيص الجمع:\n" + (diagnostic || "لم يرجع المصدر أي تفاصيل"),
        { inline_keyboard: [[{ text: "توليد المسودات", callback_data: "content_generate" }], [{ text: "مركز المحتوى", callback_data: "content_center" }]] });
    } catch (error) {
      await monitorLog(env, "medium", "content", "content_collection_failed", error?.message || String(error));
      return render(env, screen, "تعذر جمع الأخبار حالياً: " + String(error?.message || error).slice(0, 250), { inline_keyboard: [[{ text: "إعادة المحاولة", callback_data: "content_collect" }], [{ text: "مركز المحتوى", callback_data: "content_center" }]] });
    }
  }
  if (data === "content_generate") {
    try {
      const result = await generatePendingContentDrafts(env, 3);
      return render(env, screen, "اكتمل توليد المسودات.\nالأفكار التي فُحصت: " + result.found + "\nالمسودات الجديدة: " + result.created + (result.errors.length ? "\nأخطاء: " + result.errors.slice(0, 3).join("\n") : ""), { inline_keyboard: [[{ text: "مراجعة المسودات", callback_data: "content_drafts" }], [{ text: "مركز المحتوى", callback_data: "content_center" }]] });
    } catch (error) {
      return render(env, screen, "تعذر توليد المسودات: " + String(error?.message || error).slice(0, 280) + "\n\nتحقق من ربط Workers AI باسم AI، ومن وجود أفكار جديدة في D1.", { inline_keyboard: [[{ text: "مركز المحتوى", callback_data: "content_center" }]] });
    }
  }
  if (data === "content_drafts") return showContentDraftList(env, screen);
  if (data.startsWith("content_draft:")) return showContentDraft(env, screen, data.slice("content_draft:".length));
  if (data.startsWith("content_use:")) {
    const [, id, language] = data.split(":");
    if (!["ar", "en"].includes(language)) return render(env, screen, "لغة المنشور غير صالحة.");
    return beginApprovedContentCampaign(env, screen, id, language);
  }
  if (data.startsWith("content_reject:")) {
    const id = data.slice("content_reject:".length);
    const result = await d1Run(env, "UPDATE automation_content_jobs SET status='rejected',rejected_by=?,rejected_at=?,rejection_reason=?,updated_at=? WHERE id=? AND status='draft' AND approval_required=1",
      String(userId), Date.now(), "Rejected by admin", Date.now(), id);
    if (!result || Number(result.meta?.changes || 0) < 1) return render(env, screen, "المسودة غير موجودة أو تمت مراجعتها مسبقاً.");
    return showContentDraftList(env, screen);
  }

  if (data === "auto_messages") return showRecurringMessages(env, screen);
  if (data === "auto_msg_add") return beginRecurringMessage(env, screen);
  if (data.startsWith("auto_msg_lang:")) {
    const language = data.slice("auto_msg_lang:".length);
    const state = await getAutomationAdminState(env, userId);
    if (!state || state.action !== "auto_msg_language" || !["ar", "en", "both"].includes(language)) return render(env, screen, "انتهت عملية إضافة الرسالة. ابدأ من جديد.");
    if (language === "en") {
      return askRecurringTimes(env, screen, { ...state, body_en: state.body_ar, body_ar: null, language_mode: "en" });
    }
    if (language === "ar") return askRecurringTimes(env, screen, { ...state, body_en: null, language_mode: "ar" });
    await setAutomationAdminState(env, userId, { ...state, language_mode: "both", action: "auto_msg_body_en" });
    return render(env, screen, "أرسل النسخة الإنكليزية للرسالة:");
  }
  if (data.startsWith("auto_msg_view:")) return showRecurringMessage(env, screen, data.slice("auto_msg_view:".length));
  if (data.startsWith("auto_msg_toggle:")) {
    const id = data.slice("auto_msg_toggle:".length);
    const row = await d1First(env, "SELECT active,send_times_json FROM automation_recurring_messages WHERE id=?", id);
    if (!row) return render(env, screen, "الرسالة غير موجودة.");
    const nextActive = row.active ? 0 : 1;
    let nextAt = null;
    if (nextActive) {
      let times = [];
      try { times = parseRecurringTimes(JSON.parse(row.send_times_json || "[]")) || []; } catch {}
      if (!times.length) return render(env, screen, "أوقات الإرسال غير صالحة. عدّل الجدول أولاً.");
      nextAt = nextRecurringTimestamp(times, Date.now());
    }
    await d1Run(env, "UPDATE automation_recurring_messages SET active=?,next_run_at=COALESCE(?,next_run_at),last_error=NULL,updated_at=? WHERE id=?", nextActive, nextAt, Date.now(), id);
    return showRecurringMessage(env, screen, id);
  }
  if (data.startsWith("auto_msg_edit_ar:") || data.startsWith("auto_msg_edit_en:") || data.startsWith("auto_msg_edit_times:")) {
    const [action, id] = data.split(":");
    const row = await d1First(env, "SELECT id,body_ar,body_en FROM automation_recurring_messages WHERE id=?", id);
    if (!row) return render(env, screen, "الرسالة غير موجودة.");
    const map = {
      auto_msg_edit_ar: ["auto_msg_edit_ar", "أرسل النص العربي الجديد:"],
      auto_msg_edit_en: ["auto_msg_edit_en", "أرسل النص الإنكليزي الجديد:"],
      auto_msg_edit_times: ["auto_msg_edit_times", "أرسل أوقات الإرسال الجديدة مفصولة بفواصل، مثل 09:00, 15:00, 21:00:"]
    };
    await setAutomationAdminState(env, userId, { action: map[action][0], scheduleId: id });
    return render(env, screen, map[action][1]);
  }
  if (data.startsWith("auto_msg_share:")) {
    const id = data.slice("auto_msg_share:".length);
    await d1Run(env, "UPDATE automation_recurring_messages SET share_enabled=1-share_enabled,updated_at=? WHERE id=?", Date.now(), id);
    return showRecurringMessage(env, screen, id);
  }
  if (data.startsWith("auto_msg_history:")) return showRecurringMessageHistory(env, screen, data.slice("auto_msg_history:".length));
  if (data.startsWith("auto_msg_deleteask:")) {
    const id = data.slice("auto_msg_deleteask:".length);
    return render(env, screen, "تأكيد حذف الرسالة الدورية؟ هذا يحذف جدولها وسجل إرسالها فقط.", { inline_keyboard: [
      [{ text: "نعم، احذف", callback_data: "auto_msg_delete:" + id }],
      [{ text: "إلغاء", callback_data: "auto_msg_view:" + id }]
    ] });
  }
  if (data.startsWith("auto_msg_delete:")) {
    const id = data.slice("auto_msg_delete:".length);
    await d1Run(env, "DELETE FROM automation_recurring_messages WHERE id=?", id);
    return showRecurringMessages(env, screen);
  }

  if (data === "campaigns") return showCampaignMenu(env, screen);
  if (data === "campaign_new") return startCampaign(env, screen, false);
  if (data === "campaign_schedule") return startCampaign(env, screen, true);
  if (data === "campaign_list") return showCampaignList(env, screen);
  if (data.startsWith("campaign_view:")) return showCampaignDetails(env, screen, data.slice("campaign_view:".length));
  if (data.startsWith("campaign_edit_text:") || data.startsWith("campaign_edit_time:") || data.startsWith("campaign_edit_buttons:")) {
    const [action, id] = data.split(":");
    const campaign = await loadCampaign(env, id);
    if (!campaign || !["scheduled", "queued"].includes(campaign.status)) return render(env, screen, "لا يمكن تعديل هذه الحملة بحالتها الحالية.");
    const map = {
      campaign_edit_text: ["campaign_edit_text", "أرسل النص أو وصف الوسائط الجديد:"],
      campaign_edit_time: ["campaign_edit_time", "أرسل الموعد الجديد بتوقيت العراق بصيغة YYYY-MM-DD HH:MM:"],
      campaign_edit_buttons: ["campaign_edit_buttons", "أرسل الأزرار كل زر بسطر: اسم الزر | https://example.com أو skip لإزالة الأزرار:"]
    };
    await setState(env, userId, { action: map[action][0], campaignId: id, chatId: screen.chatId, messageId: screen.messageId });
    return render(env, screen, map[action][1]);
  }

  if (data.startsWith("campaign_retry:")) {
    const id = data.slice("campaign_retry:".length), campaign = await loadCampaign(env,id);
    if (!campaign || !(["sent","paused_error"].includes(campaign.status)) || (campaign.status === "sent" && !(Number(campaign.failed||0)>0 || campaign.channelFailed))) return showCampaignDetails(env,screen,id);
    const paused = campaign.status === "paused_error";
    return render(env,screen,paused ? `الحملة متوقفة بسبب خطأ: ${campaign.lastError || "خطأ مؤقت من Telegram"}\nالانتظار المتبقي: ${Math.max(0,Math.ceil((Number(campaign.retryAfterAt||0)-Date.now())/1000))} ثانية\nعند الاستئناف ستكمل من موضع التوقف ولن تعيد إرسال الرسائل التي اكتمل إرسالها.` : `تأكيد إعادة المحاولة\nالمستخدمون الذين فشل إرسالهم: ${Number(campaign.failed||0)}\nفشل النشر بالقناة: ${campaign.channelFailed ? "نعم" : "لا"}\nسيعاد الإرسال للجهات الفاشلة فقط، ولن يعاد إرسال الرسائل التي نجح إرسالها.`,{inline_keyboard:[[{text:"تأكيد إعادة المحاولة",callback_data:`campaign_retry_confirm:${id}`}],[{text:"إلغاء",callback_data:`campaign_view:${id}`}]]});
  }
  if (data.startsWith("campaign_retry_confirm:")) {
    const id = data.slice("campaign_retry_confirm:".length), campaign = await loadCampaign(env,id);
    if (!campaign || !["sent","paused_error"].includes(campaign.status)) return showCampaignDetails(env,screen,id);
    if (campaign.status === "paused_error") {
      campaign.status = "queued";
      campaign.retryMode = false;
      campaign.completed = false;
      campaign.cancelRequested = false;
      if (campaign.channelFailed) { campaign.channelFailed = false; campaign.channelSent = false; }
      await saveCampaign(env,campaign);
      await monitorLog(env,"low","admin","campaign_resumed",`استئناف الحملة ${id}`,{lastError:campaign.lastError || "unknown"});
      return render(env,screen,"تم اعتماد الاستئناف. ستكمل الحملة من موضع التوقف بعد انتهاء مهلة Telegram المسجلة، من دون إعادة إرسال ما تم إرساله بنجاح.",{inline_keyboard:[[{text:"عرض الحملة",callback_data:`campaign_view:${id}`}]]});
    }
    if (Number(campaign.failed||0)>0 && !d1Available(env)) return render(env,screen,"لا يمكن إعادة محاولة المستخدمين بأمان بدون D1؛ حتى لا نكرر الإرسال على من استلم الإعلان سابقاً.");
    const retryUsers = Number(campaign.failed||0)>0;
    campaign.retryMode = retryUsers;
    campaign.previousFailed = Number(campaign.failed||0);
    campaign.failedTotal = Number(campaign.failedTotal ?? campaign.failed ?? 0);
    campaign.channelFailedTotal = Number(campaign.channelFailedTotal ?? Boolean(campaign.channelFailed));
    campaign.failed = 0;
    campaign.lastError = null;
    campaign.retryAfterAt = null;
    campaign.cancelRequested = false;
    campaign.completed = false;
    campaign.status = "queued";
    if (retryUsers) { campaign.usersDone = false; campaign.cursor = null; campaign.pendingUserKeys = []; campaign.pendingUserIndex = 0; campaign.usersListComplete = false; }
    if (campaign.channelFailed) { campaign.channelDone = false; campaign.channelFailed = false; campaign.channelSent = false; }
    await saveCampaign(env,campaign);
    await monitorLog(env,"low","admin","campaign_manual_retry",`إعادة محاولة الحملة ${id}`,{failedRecipients:campaign.previousFailed||0});
    return render(env,screen,"تم تجهيز إعادة المحاولة اليدوية. سيعالج Cron المستلمين الذين فشلوا فقط ولن يعيد إرسال الناجحين.",{inline_keyboard:[[{text:"عرض الحملة",callback_data:`campaign_view:${id}`}]]});
  }
  if (data.startsWith("campaign_cancel:")) {
    const id = data.slice("campaign_cancel:".length);
    const c = await loadCampaign(env, id);
    if (c && ["scheduled", "queued"].includes(c.status)) { c.status = "cancelled"; c.cancelledAt = Date.now(); await saveCampaign(env, c); }
    else if (c?.status === "sending") { c.cancelRequested = true; await saveCampaign(env, c); }
    return showCampaignList(env, screen);
  }

  if (data.startsWith("camp_target:")) {
    const target = data.slice("camp_target:".length);
    if (!["users", "channel", "both"].includes(target)) return render(env, screen, "اختيار الجمهور غير صالح.");
    if (target !== "users" && !(await canPostToChannel(env))) return render(env, screen, "ما أگدر أنشر بالقناة حالياً. لازم تضيف البوت مشرفاً بقناة @H4_T3 وتمنحه صلاحية نشر الرسائل، وبعدها أعد المحاولة.");
    const state = await getState(env, userId);
    if (!state || !["campaign_target"].includes(state.action)) return render(env, screen, "انتهت العملية. ابدأ الإعلان من جديد.");
    state.campaign.target = target;
    await setState(env, userId, { action: "campaign_button", campaign: state.campaign, scheduled: state.scheduled, chatId: screen.chatId, messageId: screen.messageId });
    return render(env, screen, "أرسل الأزرار (كل زر بسطر):\nاسم الزر | https://example.com\nتقدر تضيف حتى 8 أزرار، أو اكتب skip بدون أزرار:");
  }

  if (data.startsWith("filenotify:")) {
    const choice = data.slice("filenotify:".length);
    const state = await getState(env, userId);
    if (!state || state.action !== "managed_file_notify") return render(env, screen, "انتهت العملية.");
    if (!["yes", "no"].includes(choice)) return render(env, screen, "اختيار الإشعار غير صالح.");
    const file = state.file;
    const files = await getFiles(env, state.categoryId);
    if (files.length >= 500) return render(env, screen, "وصل القسم للحد الأقصى (500 ملف). احذف ملفات قديمة أولاً.");
    files.push(file);
    await saveFiles(env, state.categoryId, files);
    await clearState(env, userId);
    if (choice === "yes" && file.status !== "hidden") {
      const id = file.id;
      await queueCampaign(env, { id: makeId("ad"), type: "text", target: "users", text: `📢 ملف جديد: ${file.title}\n${file.description || ""}\nرابط الملف: https://t.me/${BOT_USERNAME}?start=file_${id}`, runAt: file.publishAt || Date.now(), status: "queued" });
    }
    const notice = file.status === "hidden" && choice === "yes" ? "تم حفظ الملف مخفياً. لن نرسل إشعاراً حتى تنشره." : choice === "yes" ? "تم حفظ الملف وإضافة إشعار المستخدمين إلى قائمة الإرسال." : "تم حفظ الملف بدون إشعار للمستخدمين.";
    return render(env, screen, notice, { inline_keyboard: [[{ text: "إدارة الملفات", callback_data: `items:${state.categoryId}` }]] });
  }
  if (data === "campaign_discard") {
    const state = await getAutomationAdminState(env, userId) || await getState(env, userId);
    if (state?.campaign?.automationJobId) {
      await d1Run(env, "UPDATE automation_content_jobs SET status='draft',approved_by=NULL,approved_at=NULL,updated_at=? WHERE id=? AND status='approved'",
        Date.now(), String(state.campaign.automationJobId));
      await clearAutomationAdminState(env, userId);
      return showContentDraftList(env, screen);
    }
    await clearState(env, userId);
    return showCampaignMenu(env, screen);
  }
  if (data === "campaign_confirm") {
    const automationState = await getAutomationAdminState(env, userId);
    const state = automationState || await getState(env, userId);
    if (!state || state.action !== "campaign_confirm") return render(env, screen, "انتهت المعاينة. ابدأ الإعلان من جديد.");
    if (state.scheduled) {
      await setState(env, userId, { action: "campaign_schedule_time", campaign: state.campaign, chatId: screen.chatId, messageId: screen.messageId });
      if (state.campaign?.automationJobId) await clearAutomationAdminState(env, userId);
      return render(env, screen, "أرسل موعد النشر بتوقيت العراق بصيغة YYYY-MM-DD HH:MM:");
    }
    const campaign = await queueCampaign(env, state.campaign);
    if (state.campaign?.automationJobId) await clearAutomationAdminState(env, userId);
    else await clearState(env, userId);
    await processCampaign(env, campaign);
    await recordAutomationCampaignPublication(env, campaign);
    return render(env, screen, `بدأ إرسال الإعلان فوراً. أُرسلت الدفعة الأولى؛ وسيكمل Cron بقية الإرسال.\nالحالة: ${campaign.status} — ناجح: ${campaign.sent || 0} — فشل: ${campaign.failed || 0}`, { inline_keyboard: [[{ text: "⬅️ الإعلانات", callback_data: "campaigns" }]] });
  }

  if (data.startsWith("pubchoice:")) {
    const state = await getState(env, userId);
    if (!state || state.action !== "managed_file_publish") return render(env, screen, "انتهت العملية. ابدأ إضافة الملف من جديد.");
    const choice = data.slice("pubchoice:".length);
    if (!["now", "later", "hidden"].includes(choice)) return render(env, screen, "طريقة النشر غير صالحة.");
    const file = { id: makeId("f"), newSystem: true, title: state.title, description: state.description, file_id: state.file_id, status: choice === "now" ? "published" : choice === "later" ? "scheduled" : "hidden", createdAt: Date.now(), sends: 0, shares: 0, accessUses: 0 };
    if (choice === "later") {
      await setState(env, userId, { action: "managed_file_schedule", categoryId: state.categoryId, file, chatId: screen.chatId, messageId: screen.messageId });
      return render(env, screen, "أرسل موعد النشر بتوقيت العراق بصيغة YYYY-MM-DD HH:MM:");
    }
    await setState(env, userId, { action: "managed_file_notify", categoryId: state.categoryId, file, chatId: screen.chatId, messageId: screen.messageId });
    return render(env, screen, "هل تريد إرسال إشعار للمستخدمين عند إضافة هذا الملف؟", { inline_keyboard: [
      [{ text: "🔔 نعم، أرسل إشعاراً", callback_data: "filenotify:yes" }],
      [{ text: "بدون إشعار", callback_data: "filenotify:no" }]
    ] });
  }

  if (data === "menu") return showMain(env, screen);
  if (data.startsWith("latest_page:")) return showLatestFiles(env, screen, Number(data.slice(12)) || 0);
  if (data.startsWith("latest_get:")) {
    const found = await locateFile(env, data.slice(11));
    if (!found || found.file.newSystem !== true || !isPublished(found.file) || (found.file.expiresAt && Date.now() > Number(found.file.expiresAt))) return render(env, screen, "الملف غير موجود أو لم يعد متاحاً.");
    return deliverManagedFile(env, screen, found);
  }
  if (data === "monitor_all") return showMonitor(env, screen, "all");
  if (data === "monitor_errors") return showMonitor(env, screen, "errors");
  if (data === "monitor_activity") return showMonitor(env, screen, "activity");
  if (data === "monitor_export") return exportMonitorReport(env,screen);
  if (data === "monitor_search") return askForText(env,screen,{action:"monitor_search"},"أرسل كلمة للبحث في نوع الخطأ أو اسم العملية أو السبب:");
  if (data === "monitor_check") { const result = await runMonitorHealthCheck(env); await monitorLog(env, "low", "admin", "manual_health_check", result.ok ? "الفحص ناجح" : "توجد إعدادات ناقصة", result.checks); return showMonitor(env, screen, "all"); }
  if (data === "codes_admin") return showCodesAdmin(env, screen, 0);
  if (data.startsWith("codes_page:")) return showCodesAdmin(env, screen, Number(data.slice(11)) || 0);
  if (data === "code_add") return askForText(env, screen, { action: "code_new_value" }, "أرسل الكود أو العبارة التي سيكتبها المستخدم، مثل 1234 أو شرح 1:");
  if (data === "code_content_manage") {
    const st = await getState(env,userId);
    if (!st || st.action !== "code_new_content") return showCodesAdmin(env,screen);
    const rows = (st.parts || []).map((part,i)=>[{text:`حذف الجزء ${i+1} — ${part.type}`,callback_data:`code_content_remove:${i}`}]);
    rows.push([{text:"⬅️ متابعة إضافة المحتوى",callback_data:"code_content_continue"}]);
    return render(env,screen,rows.length>1?"اختر الجزء الذي تريد حذفه:":"لا توجد أجزاء لحذفها.",{inline_keyboard:rows});
  }
  if (data.startsWith("code_content_remove:")) {
    const st = await getState(env,userId), index = Number(data.slice(20));
    if (!st || st.action !== "code_new_content" || !Number.isInteger(index) || index<0 || index>=(st.parts||[]).length) return showCodesAdmin(env,screen);
    st.parts.splice(index,1); await setState(env,userId,st);
    const rows = (st.parts || []).map((part,i)=>[{text:`حذف الجزء ${i+1} — ${part.type}`,callback_data:`code_content_remove:${i}`}]);
    rows.push([{text:"⬅️ متابعة إضافة المحتوى",callback_data:"code_content_continue"}]);
    return render(env,screen,`تم حذف الجزء. المتبقي: ${st.parts.length}.`,{inline_keyboard:rows});
  }
  if (data === "code_content_continue") {
    const st = await getState(env,userId);
    if (!st || st.action !== "code_new_content") return showCodesAdmin(env,screen);
    return render(env,screen,"تابع إرسال الرسائل أو اضغط إنهاء.",{inline_keyboard:[[{text:"🧩 إدارة/حذف جزء",callback_data:"code_content_manage"},{text:"✅ إنهاء",callback_data:"code_content_finish"}],[{text:"إلغاء",callback_data:"code_content_cancel"}]]});
  }
  if (data === "code_content_finish") {
    const st = await getState(env, userId);
    if (!st || st.action !== "code_new_content" || (!st.newCodeValue && !st.editContentId) || !Array.isArray(st.parts) || !st.parts.length) return render(env, screen, "ماكو محتوى محفوظ. أرسل رسالة واحدة على الأقل أولاً.");
    const codes = await getContentCodes(env), normalized = st.newCodeValue ? normalizeAccessCode(st.newCodeValue) : "";
    if (st.newCodeValue && codes.some(x => normalizeAccessCode(x.code) === normalized)) return render(env, screen, "هذا الكود أُضيف مسبقاً. أعد إنشاء كود مختلف.");
    if (st.editContentId) {
      const oldBundle = await loadCodeBundle(env, st.editContentId);
      if (!oldBundle) return render(env, screen, "المحتوى الأصلي غير موجود؛ لم يتم حفظ أي تغيير.");
      const affectedCodes = codes.filter(x=>x.targetType === "bundle" && x.contentId === st.editContentId).map(x=>x.code);
      await setState(env, userId, { action: "code_content_preview", codeId: st.codeId, editContentId: st.editContentId, parts: st.parts, oldCount: oldBundle.parts?.length || 0, oldUpdatedAt: Number(oldBundle.updatedAt || 0), chatId: screen.chatId, messageId: screen.messageId });
      return render(env, screen, `معاينة تعديل المحتوى\nالأجزاء الحالية: ${oldBundle.parts?.length || 0}\nالأجزاء بعد التعديل: ${st.parts.length}\nالأكواد المتأثرة: ${affectedCodes.join(", ") || "غير معروفة"}\nسيظهر المحتوى الجديد لكل الأكواد المرتبطة بهذا المحتوى. هل تؤكد الحفظ؟`, { inline_keyboard: [[{ text: "✅ تأكيد التعديل", callback_data: "code_content_apply" }], [{ text: "إلغاء التعديل", callback_data: "code_content_cancel" }]] });
    }
    const bundleId = makeId("ct");
    const bundle = { id: bundleId, parts: st.parts, createdAt: Date.now(), updatedAt: Date.now() };
    await saveCodeBundle(env, bundle);
    const entry = { id: makeId("k"), code: st.newCodeValue, title: st.title || `محتوى ${st.newCodeValue}`, targetType: "bundle", contentId: bundleId, active: true, uses: 0, createdAt: Date.now() };
    codes.push(entry);
    await saveContentCodes(env, codes);
    await monitorLog(env, "low", "admin", "code_created", `إنشاء الكود ${entry.code}`, { targetType: "bundle", parts: st.parts.length });
    await clearState(env, userId);
    return showCodeDetails(env, screen, entry.id);
  }
  if (data === "code_content_apply") {
    const st = await getState(env, userId);
    if (!st || st.action !== "code_content_preview" || !st.editContentId) return showCodesAdmin(env, screen);
    const bundle = await loadCodeBundle(env, st.editContentId);
    if (!bundle) return render(env, screen, "المحتوى الأصلي لم يعد موجوداً. لم يتم الحفظ.");
    if (Number(bundle.updatedAt || 0) !== Number(st.oldUpdatedAt || 0)) { await clearState(env,userId); return render(env,screen,"تم تعديل المحتوى من جلسة أخرى بعد المعاينة. افتح تعديل المحتوى من جديد حتى لا تضيع تغييرات أحد.",{inline_keyboard:[[{text:"رجوع للكود",callback_data:`code_edit:${st.codeId}`}]]}); }
    bundle.parts = st.parts; bundle.updatedAt = Date.now();
    await saveCodeBundle(env, bundle);
    await clearState(env, userId);
    await monitorLog(env, "low", "admin", "shared_content_updated", `تعديل محتوى مشترك ${bundle.id}`, { parts: bundle.parts.length });
    return showCodeDetails(env, screen, st.codeId);
  }
  if (data === "code_content_cancel") { const st = await getState(env,userId); await clearState(env, userId); return st?.codeId ? showCodeDetails(env,screen,st.codeId) : showCodesAdmin(env, screen); }
  if (data.startsWith("code_publish:")) {
    const id = data.slice(13), rows = await getContentCodes(env);
    if (!rows.some(x => x.id === id)) return showCodesAdmin(env, screen);
    await setState(env, userId, { action: "code_publish_content", codeId: id, media: [], postText: "", chatId: screen.chatId, messageId: screen.messageId });
    return render(env, screen, "أرسل نص المنشور، أو أرسل صورة/فيديو مع الوصف. تقدر تضيف صورة وفيديو معاً قبل النشر.\nاكتب نص الوصف أو أرسل الوسائط:");
  }
  if (data.startsWith("code_pub_addmore:")) {
    const st = await getState(env, userId);
    if (!st || st.action !== "code_publish_content") return showCodesAdmin(env, screen);
    return render(env, screen, `تم استلام ${st.media.length} وسائط. أرسل صورة أو فيديو آخر، أو اضغط نشر.`, { inline_keyboard: [[{ text: "🚀 نشر الآن", callback_data: `code_pub_finish:${st.codeId}` }], [{ text: "إلغاء", callback_data: `code_pub_cancel:${st.codeId}` }]] });
  }
  if (data.startsWith("code_pub_finish:")) {
    const id = data.slice(16), st = await getState(env, userId);
    if (!st || st.action !== "code_publish_content" || st.codeId !== id) return showCodesAdmin(env, screen);
    return publishCodeAnnouncement(env, screen, id, st);
  }
  if (data.startsWith("code_pub_cancel:")) { await clearState(env, userId); return showCodeDetails(env, screen, data.slice(16)); }
  if (data.startsWith("code_edit:")) { const pending = await getState(env,userId); if (pending?.action?.startsWith("code_")) await clearState(env,userId); return showCodeDetails(env, screen, data.slice(10)); }
  if (data.startsWith("code_toggle:")) {
    const id = data.slice(12), rows = await getContentCodes(env), item = rows.find(x => x.id === id);
    if (!item) return showCodesAdmin(env, screen);
    item.active = item.active === false;
    await saveContentCodes(env, rows);
    await monitorLog(env,"low","admin","code_toggled",`${item.active ? "تفعيل" : "تعطيل"} الكود ${item.code}`);
    return showCodeDetails(env, screen, id);
  }
  if (data.startsWith("code_deleteask:")) {
    const id = data.slice(15), rows = await getContentCodes(env), item = rows.find(x => x.id === id);
    if (!item) return showCodesAdmin(env, screen);
    return render(env, screen, `تأكيد الحذف النهائي للكود: ${item.code}\nسيُحذف سجل استخدام هذا الكود، لكن المحتوى المشترك لن يُحذف إذا كانت أكواد أخرى تستخدمه.`, { inline_keyboard: [[{ text: "نعم، احذف نهائياً", callback_data: `code_delete:${id}` }], [{ text: "إلغاء", callback_data: `code_edit:${id}` }]] });
  }
  if (data.startsWith("code_delete:")) {
    const id = data.slice(12), rows = await getContentCodes(env), item = rows.find(x => x.id === id);
    await saveContentCodes(env, rows.filter(x => x.id !== id));
    if (item?.targetType === "bundle" && item.contentId) {
      const stillUsed = rows.some(x => x.id !== id && x.targetType === "bundle" && x.contentId === item.contentId);
      if (!stillUsed) await env.FILES_KV.delete(`${CODE_CONTENT_PREFIX}${item.contentId}`);
    }
    await monitorLog(env, "low", "admin", "code_deleted", `حذف الكود ${item?.code || id}`);
    return showCodesAdmin(env, screen);
  }
  if (data.startsWith("code_rename:")) return askForText(env, screen, { action: "code_rename", codeId: data.slice(12) }, "أرسل الكود الجديد:");
  if (data === "code_rename_apply") {
    const st = await getState(env,userId);
    if (!st || st.action !== "code_rename_preview") return showCodesAdmin(env,screen);
    const rows = await getContentCodes(env), item = rows.find(x=>x.id===st.codeId);
    if (!item) { await clearState(env,userId); return showCodesAdmin(env,screen); }
    if (item.code !== st.oldCode) { await clearState(env,userId); return render(env,screen,"تغير رمز الكود من جلسة أخرى. افتح صفحة الكود من جديد.",{inline_keyboard:[[{text:"رجوع للكود",callback_data:`code_edit:${st.codeId}`}]]}); }
    if (rows.some(x=>x.id!==st.codeId && normalizeAccessCode(x.code)===normalizeAccessCode(st.newCode))) return render(env,screen,"هذا الرمز أصبح مستخدماً لكود آخر. أعد المحاولة برمز مختلف.");
    item.code = st.newCode; await saveContentCodes(env,rows); await clearState(env,userId);
    await monitorLog(env,"low","admin","code_renamed",`تغيير رمز الكود إلى ${st.newCode}`);
    return showCodeDetails(env,screen,st.codeId);
  }
  if (data === "code_setting_apply") {
    const st = await getState(env,userId);
    if (!st || st.action !== "code_setting_preview") return showCodesAdmin(env,screen);
    const rows = await getContentCodes(env), idx = rows.findIndex(x=>x.id===st.codeId);
    if (idx < 0) { await clearState(env,userId); return showCodesAdmin(env,screen); }
    const current = rows[idx], currentValue = st.field === "allowedUsers" ? (current.allowedUserIds || []) : (current[st.field] ?? null);
    if (JSON.stringify(currentValue) !== JSON.stringify(st.oldValue)) { await clearState(env,userId); return render(env,screen,"تغير هذا الإعداد بعد فتح المعاينة. افتح إعدادات الكود من جديد حتى لا تُستبدل تعديلات شخص آخر.",{inline_keyboard:[[{text:"فتح الإعدادات",callback_data:`code_settings:${st.codeId}`}]]}); }
    if (st.field === "allowedUsers") { current.audience = st.proposed.audience; current.allowedUserIds = st.proposed.allowedUserIds; }
    else if (st.proposed[st.field] === undefined) delete current[st.field];
    else current[st.field] = st.proposed[st.field];
    if (st.field === "audience" && current.audience !== "selected") delete current.allowedUserIds;
    await saveContentCodes(env,rows); await clearState(env,userId);
    await monitorLog(env,"low","admin","code_settings_updated",`تعديل إعدادات الكود ${current.code}`,{field:st.field});
    return showCodeDetails(env,screen,st.codeId);
  }
  if (data.startsWith("code_users:")) {
    const id = data.slice(11), rows = await getContentCodes(env), code = rows.find(x=>x.id===id);
    if (!code) return showCodesAdmin(env,screen);
    if (!d1Available(env)) return render(env,screen,`الكود ${code.code}\nإجمالي الاستخدامات: ${Number(code.uses||0)}\nتفاصيل المستخدمين تحتاج قاعدة D1 المرتبطة.`,{inline_keyboard:[[{text:"رجوع",callback_data:`code_edit:${id}`}]]});
    await ensureMonitorSchema(env);
    await ensureSystemSchema(env);
    const usageCount = Number((await d1First(env,"SELECT COUNT(*) AS total FROM h4_code_usage WHERE code_id=?",String(id)))?.total || 0);
    const users = await d1All(env,`SELECT u.user_id,u.uses,u.last_used_at,usr.first_name,usr.username FROM h4_code_usage u LEFT JOIN users usr ON CAST(usr.telegram_id AS TEXT)=u.user_id WHERE u.code_id=? ORDER BY u.last_used_at DESC LIMIT 30`,String(id));
    const body = (users||[]).map((u,i)=>`${i+1}. ${u.first_name||"مستخدم"}${u.username?` (@${u.username})`:""} — ID ${u.user_id}\nمرات الاستخدام: ${u.uses} | آخر مرة: ${new Date(Number(u.last_used_at)).toLocaleString("en-GB",{timeZone:"Asia/Baghdad"})}`).join("\n\n");
    return render(env,screen,`👥 مستخدمو الكود ${code.code}\nعدد المستخدمين: ${usageCount}\n\n${body||"لم تُسجل استخدامات بعد."}`,{inline_keyboard:[[{text:"رجوع إلى الكود",callback_data:`code_edit:${id}`}]]});
  }
  if (data.startsWith("code_settings:")) {
    const pendingSettings = await getState(env,userId);
    if (pendingSettings?.action?.startsWith("code_")) await clearState(env,userId);
    const id = data.slice(14), rows = await getContentCodes(env), code = rows.find(x => x.id === id);
    if (!code) return showCodesAdmin(env, screen);
    return render(env, screen, `إعدادات الكود: ${code.code}\nالانتهاء: ${code.expiresAt ? new Date(Number(code.expiresAt)).toLocaleString("en-GB", {timeZone:"Asia/Baghdad"}) : "بدون انتهاء"}\nالحد الكلي: ${code.maxUses || "غير محدود"}\nحد المستخدم الواحد: ${code.perUserLimit || "غير محدود"}\nنطاق الوصول: ${code.audience === "selected" ? "مستخدمون محددون" : "كل المشتركين"}`, { inline_keyboard: [
      [{ text: "✏️ تعديل العنوان", callback_data: `code_setting:${id}:title` }],
      [{ text: "⏳ تاريخ الانتهاء", callback_data: `code_setting:${id}:expiry` }],
      [{ text: "🔢 الحد الكلي للاستخدام", callback_data: `code_setting:${id}:maxUses` }],
      [{ text: "👤 حد لكل مستخدم", callback_data: `code_setting:${id}:perUserLimit` }],
      [{ text: "🔒 نطاق الوصول", callback_data: `code_setting:${id}:audience` }],
      [{ text: "⬅️ تفاصيل الكود", callback_data: `code_edit:${id}` }]
    ] });
  }
  if (data.startsWith("code_setting:")) {
    const [, id, field] = data.split(":"), prompts = { title: "أرسل عنوان الكود الجديد:", expiry: "أرسل موعد الانتهاء بتوقيت العراق YYYY-MM-DD HH:MM، أو اكتب none لإلغاء الانتهاء:", maxUses: "أرسل الحد الكلي للاستخدامات (رقم أكبر من صفر)، أو 0 لغير محدود:", perUserLimit: "أرسل الحد لكل مستخدم (رقم أكبر من صفر)، أو 0 لغير محدود:", audience: "حدد نطاق الوصول:", allowedUsers: "أرسل Telegram IDs المسموح لهم، مفصولة بفواصل:" };
    if (field === "audience") return render(env, screen, prompts.audience, { inline_keyboard: [[{ text: "جميع المشتركين", callback_data: `code_audience:${id}:all` }], [{ text: "مستخدمون محددون", callback_data: `code_audience:${id}:selected` }], [{ text: "رجوع", callback_data: `code_settings:${id}` }]] });
    return askForText(env, screen, { action: "code_edit_setting", codeId: id, field }, prompts[field] || "أرسل القيمة الجديدة:");
  }
  if (data.startsWith("code_audience:")) {
    const [, id, audience] = data.split(":"), rows = await getContentCodes(env), code = rows.find(x => x.id === id);
    if (!code) return showCodesAdmin(env, screen);
    if (audience === "all") { const proposed = { ...code, audience: "all" }; delete proposed.allowedUserIds; await setState(env,userId,{action:"code_setting_preview",codeId:id,proposed,field:"audience",oldValue:code.audience ?? null,chatId:screen.chatId,messageId:screen.messageId}); return render(env,screen,`معاينة نطاق الوصول\nالكود: ${code.code}\nالنطاق الحالي: مستخدمون محددون\nالنطاق الجديد: جميع المشتركين\nتأكيد التغيير؟`,{inline_keyboard:[[{text:"تأكيد",callback_data:"code_setting_apply"}],[{text:"إلغاء",callback_data:`code_settings:${id}`}]]}); }
    return askForText(env, screen, { action: "code_edit_setting", codeId: id, field: "allowedUsers" }, "أرسل Telegram IDs المسموح لهم، مفصولة بفواصل:");
  }
  if (data.startsWith("code_content_edit:")) {
    const id = data.slice(18), codes = await getContentCodes(env), code = codes.find(x => x.id === id);
    if (!code || code.targetType !== "bundle") return showCodeDetails(env, screen, id);
    const bundle = await loadCodeBundle(env, code.contentId);
    if (!bundle) return render(env, screen, "المحتوى غير موجود.");
    return render(env, screen, `المحتوى الحالي يحتوي ${bundle.parts?.length || 0} أجزاء. اختر طريقة التعديل:`, { inline_keyboard: [[{ text: "➕ إضافة أجزاء جديدة", callback_data: `code_content_edit_mode:${id}:append` }], [{ text: "♻️ استبدال المحتوى بالكامل", callback_data: `code_content_edit_mode:${id}:replace` }], [{ text: "إلغاء", callback_data: `code_edit:${id}` }]] });
  }
  if (data.startsWith("code_content_edit_mode:")) {
    const [, id, mode] = data.split(":"), codes = await getContentCodes(env), code = codes.find(x=>x.id===id), bundle = code ? await loadCodeBundle(env,code.contentId) : null;
    if (!code || !bundle) return showCodesAdmin(env,screen);
    const parts = mode === "append" ? structuredClone(bundle.parts || []) : [];
    await setState(env,userId,{action:"code_new_content",codeId:id,editContentId:bundle.id,parts,chatId:screen.chatId,messageId:screen.messageId});
    return render(env,screen,`${mode === "append" ? "أرسل الأجزاء التي تريد إضافتها" : "أرسل المحتوى الجديد بالترتيب؛ سيستبدل المحتوى القديم بعد تأكيد المعاينة"}. اضغط إنهاء عند الانتهاء.`,{inline_keyboard:[[{text:"✅ إنهاء ومعاينة التعديل",callback_data:"code_content_finish"}],[{text:"إلغاء",callback_data:"code_content_cancel"}]]});
  }
  if (data.startsWith("code_reuse:")) {
    const bundleId = data.slice(11), st = await getState(env, userId), bundle = await loadCodeBundle(env, bundleId);
    if (!st?.newCodeValue || !bundle) return showCodesAdmin(env, screen);
    const codes = await getContentCodes(env), normalized = normalizeAccessCode(st.newCodeValue);
    if (codes.some(x => normalizeAccessCode(x.code) === normalized)) return render(env, screen, "هذا الكود موجود مسبقاً.");
    const entry = { id: makeId("k"), code: st.newCodeValue, title: `محتوى ${st.newCodeValue}`, targetType: "bundle", contentId: bundleId, active: true, uses: 0, createdAt: Date.now() };
    codes.push(entry); await saveContentCodes(env, codes); await clearState(env, userId); await monitorLog(env,"low","admin","code_created",`إنشاء كود مرتبط بمحتوى مشترك ${entry.code}`);
    return showCodeDetails(env, screen, entry.id);
  }
  if (data.startsWith("code_target:")) {
    const type = data.slice(12), state = await getState(env, userId);
    if (!state?.newCodeValue) return showCodesAdmin(env, screen);
    if (type === "reuse") {
      const page = await env.FILES_KV.list({ prefix: CODE_CONTENT_PREFIX, limit: 50 });
      const buttons = [];
      for (const key of page.keys) {
        const bundle = await loadCodeBundle(env, key.name.slice(CODE_CONTENT_PREFIX.length));
        if (bundle) buttons.push([{ text: `محتوى ${bundle.id} — ${bundle.parts?.length || 0} أجزاء`, callback_data: `code_reuse:${bundle.id}` }]);
      }
      buttons.push([{ text: "إلغاء", callback_data: "codes_admin" }]);
      return render(env, screen, buttons.length > 1 ? "اختار المحتوى المحفوظ لربطه بالكود الجديد:" : "ماكو محتوى يدوي محفوظ حالياً.", { inline_keyboard: buttons });
    }
    if (type === "manual") {
      await setState(env, userId, { ...state, action: "code_new_content", parts: [], chatId: screen.chatId, messageId: screen.messageId });
      return render(env, screen, "أرسل محتوى الكود بالترتيب: نص، صورة، فيديو، ملف، صوت أو رسالة صوتية. كل رسالة تُضاف بالتسلسل. عند الانتهاء اضغط (إنهاء وتجهيز إعدادات الكود).", { inline_keyboard: [[{ text: "🧩 إدارة/حذف جزء", callback_data: "code_content_manage" }, { text: "✅ إنهاء", callback_data: "code_content_finish" }], [{ text: "إلغاء", callback_data: "code_content_cancel" }]] });
    }
    if (type === "file") {
      const cfg = await config(env), rows = [];
      for (const c of cfg.categories) {
        const fs = await getFiles(env, c.id);
        for (const f of fs) if (f.newSystem === true) rows.push([{ text: `📄 ${String(f.title || "ملف").slice(0,40)} — ${c.title.slice(0,20)}`, callback_data: `code_select:file:${f.id}` }]);
      }
      rows.push([{ text: "إلغاء", callback_data: "codes_admin" }]);
      return render(env, screen, rows.length > 1 ? "اختار الملف المرتبط بالكود:" : "ماكو ملفات جديدة مضافة للنظام بعد. أضف ملفاً أولاً.", { inline_keyboard: rows });
    }
    const cfg = await config(env), rows = [];
    for (const c of cfg.categories) {
      const items = await getItems(env, c.id);
      for (const it of items) rows.push([{ text: `🎓 ${String(it.title || "شرح").slice(0,40)} — ${c.title.slice(0,20)}`, callback_data: `code_select:item:${c.id}:${it.id}` }]);
    }
    rows.push([{ text: "إلغاء", callback_data: "codes_admin" }]);
    return render(env, screen, rows.length > 1 ? "اختار الشرح أو المحتوى المرتبط بالكود:" : "ماكو شروحات مضافة حالياً.", { inline_keyboard: rows });
  }
  if (data.startsWith("code_select:file:")) {
    const id = data.slice("code_select:file:".length), found = await locateFile(env, id), state = await getState(env, userId);
    if (!found || found.file.newSystem !== true || !state?.newCodeValue) return showCodesAdmin(env, screen);
    const rows = await getContentCodes(env), normalized = normalizeAccessCode(state.newCodeValue);
    if (rows.some(x => normalizeAccessCode(x.code) === normalized)) return render(env, screen, "هذا الكود مستخدم مسبقاً. اختر كوداً مختلفاً.", { inline_keyboard: [[{ text: "رجوع", callback_data: "codes_admin" }]] });
    const entry = { id: makeId("k"), code: state.newCodeValue, title: found.file.title || "ملف", targetType: "file", targetId: id, active: true, uses: 0, createdAt: Date.now() };
    rows.push(entry); await saveContentCodes(env, rows); await monitorLog(env,"low","admin","code_created",`إنشاء الكود ${entry.code}`,{targetType:"file"}); await clearState(env, userId);
    return showCodeDetails(env, screen, entry.id);
  }
  if (data.startsWith("code_select:item:")) {
    const parts = data.split(":"), categoryId = parts[2], itemId = parts[3], state = await getState(env, userId);
    if (!state?.newCodeValue) return showCodesAdmin(env, screen);
    const rows = await getContentCodes(env), normalized = normalizeAccessCode(state.newCodeValue);
    if (rows.some(x => normalizeAccessCode(x.code) === normalized)) return render(env, screen, "هذا الكود مستخدم مسبقاً. اختر كوداً مختلفاً.");
    const items = await getItems(env, categoryId), item = items.find(x => x.id === itemId);
    if (!item) return showCodesAdmin(env, screen);
    const entry = { id: makeId("k"), code: state.newCodeValue, title: item.title || "شرح", targetType: "item", categoryId, targetId: itemId, active: true, uses: 0, createdAt: Date.now() };
    rows.push(entry); await saveContentCodes(env, rows); await monitorLog(env,"low","admin","code_created",`إنشاء الكود ${entry.code}`,{targetType:"item"}); await clearState(env, userId);
    return showCodeDetails(env, screen, entry.id);
  }
  if (data === "reply_columns") return render(env, screen, "حدد عدد الأزرار في كل صف:", { inline_keyboard: [[{ text: "زر واحد", callback_data: "reply_cols:1" }, { text: "زران", callback_data: "reply_cols:2" }, { text: "3 أزرار", callback_data: "reply_cols:3" }], [{ text: "رجوع", callback_data: "reply_admin" }]] });
  if (data.startsWith("reply_cols:")) { const cfg = await config(env); cfg.replyColumns = Math.max(1, Math.min(3, Number(data.slice(11)) || 2)); await saveConfig(env, cfg); await showOneTimeReplyKeyboard(env,screen.chatId,userId); return showReplyButtonsAdmin(env, screen); }
  if (data === "reply_admin") return showReplyButtonsAdmin(env, screen);
  if (data === "reply_add") return askForText(env, screen, { action: "reply_new_title" }, "أرسل اسم الزر الذي سيظهر أسفل المحادثة:");
  if (data.startsWith("reply_edit:")) return showReplyButtonDetails(env, screen, data.slice(11));
  if (data.startsWith("reply_toggle:")) {
    const id = data.slice(13), cfg = await config(env), b = (cfg.replyButtons || []).find(x => x.id === id);
    if (b) b.enabled = b.enabled === false;
    await saveConfig(env, cfg); await showOneTimeReplyKeyboard(env,screen.chatId,userId); await monitorLog(env,"low","admin","reply_button_visibility_changed",`تغيير ظهور الزر ${b?.title || id}`); return showReplyButtonDetails(env, screen, id);
  }
  if (data.startsWith("reply_delete:")) {
    const id = data.slice(13), cfg = await config(env), removed = (cfg.replyButtons || []).find(x=>x.id===id);
    cfg.removedReplyButtonTitles = [...new Set([...(cfg.removedReplyButtonTitles || []), removed?.title, ...(removed?.aliases || [])].filter(Boolean))].slice(-60);
    cfg.replyButtons = (cfg.replyButtons || []).filter(x => x.id !== id);
    await saveConfig(env, cfg); await showOneTimeReplyKeyboard(env,screen.chatId,userId); await monitorLog(env,"low","admin","reply_button_deleted",`حذف الزر ${id}`); return showReplyButtonsAdmin(env, screen);
  }
  if (data.startsWith("reply_rename:")) return askForText(env, screen, { action: "reply_rename", replyId: data.slice(13) }, "أرسل الاسم الجديد للزر:");
  if (data.startsWith("reply_action:")) {
    const id = data.slice(13);
    return render(env, screen, "اختار وظيفة الزر:", { inline_keyboard: [
      [{ text: "القائمة الرئيسية", callback_data: `reply_set:${id}:home` }, { text: "طلب ملف", callback_data: `reply_set:${id}:request` }],
      [{ text: "الإبلاغ عن ملف", callback_data: `reply_set:${id}:report` }, { text: "الملفات المدفوعة", callback_data: `reply_set:${id}:paid` }],
      [{ text: "فتح رابط", callback_data: `reply_set:${id}:url` }, { text: "إرسال نص", callback_data: `reply_set:${id}:text` }],
      [{ text: "تنفيذ كود", callback_data: `reply_set:${id}:code` }, { text: "فتح قسم", callback_data: `reply_set:${id}:section` }],
      [{ text: "آخر الملفات المضافة", callback_data: `reply_set:${id}:latest_files` }],
      [{ text: "تنفيذ أمر آمن", callback_data: `reply_set:${id}:command` }]
    ] });
  }
  if (data.startsWith("reply_set:")) {
    const [, id, action] = data.split(":"), cfg = await config(env), b = (cfg.replyButtons || []).find(x => x.id === id);
    if (!b) return showReplyButtonsAdmin(env, screen);
    if (["url", "text", "code", "section", "command"].includes(action)) return askForText(env, screen, { action: "reply_content", replyId: id, newAction: action }, action === "url" ? "أرسل الرابط الكامل:" : action === "code" ? "أرسل الكود المرتبط بالزر:" : action === "section" ? "أرسل معرّف القسم (مثل skins أو reveal أو other):" : action === "command" ? "أرسل أمراً من القائمة الآمنة، مثل /menu أو /request أو /code 1234 أو /section skins:" : "أرسل النص الذي سيُرسل للمستخدم:");
    b.action = action; delete b.content;
    await saveConfig(env, cfg); await showOneTimeReplyKeyboard(env,screen.chatId,userId); await monitorLog(env, "low", "admin", "reply_button_action_changed", `تغيير وظيفة الزر ${b.title} إلى ${action}`); return showReplyButtonDetails(env, screen, id);
  }
  if (data.startsWith("reply_move:")) {
    const [, id, dir] = data.split(":"), cfg = await config(env), a = cfg.replyButtons || [], i = a.findIndex(x => x.id === id), j = dir === "up" ? i - 1 : i + 1;
    if (i >= 0 && j >= 0 && j < a.length) [a[i], a[j]] = [a[j], a[i]];
    cfg.replyButtons = a; await saveConfig(env, cfg); await showOneTimeReplyKeyboard(env,screen.chatId,userId); return showReplyButtonDetails(env, screen, id);
  }
  if (data === "adm") return showAdmin(env, screen);
  if (data === "acats") return showAdminCategories(env, screen);
  if (data === "qlinks") return showAdminQuickLinks(env, screen);

  if (data === "qadd") {
    return askForText(env, screen, { action: "quick_title" }, "أرسل اسم الزر المباشر:");
  }
  if (data.startsWith("qedit:")) return showEditQuickLink(env, screen, data.slice(6));
  if (data.startsWith("quick:")) return sendQuickLink(env, screen, data.slice(6));
  if (data.startsWith("qrename:")) {
    return askForText(env, screen, { action: "quick_rename", quickId: data.slice(8) }, "أرسل الاسم الجديد للزر:");
  }
  if (data.startsWith("qmove:")) {
    const [, id, direction] = data.split(":");
    const cfg = await config(env);
    const links = cfg.quickLinks || [];
    const i = links.findIndex(x => x.id === id);
    const j = direction === "up" ? i - 1 : i + 1;
    if (i >= 0 && j >= 0 && j < links.length) {
      [links[i], links[j]] = [links[j], links[i]];
      cfg.quickLinks = links;
      await saveConfig(env, cfg);
    }
    return showEditQuickLink(env, screen, id);
  }
  if (data.startsWith("qdelask:")) {
    const id = data.slice(8);
    return render(env, screen, "متأكد تريد حذف هذا الزر؟", { inline_keyboard: [
      [{ text: "نعم، احذف", callback_data: `qdel:${id}` }],
      [{ text: "إلغاء", callback_data: `qedit:${id}` }]
    ] });
  }
  if (data.startsWith("qdel:")) {
    const id = data.slice(5);
    const cfg = await config(env);
    cfg.quickLinks = (cfg.quickLinks || []).filter(x => x.id !== id);
    await saveConfig(env, cfg);
    return showAdminQuickLinks(env, screen);
  }

  if (data === "addcat") {
    return askForText(env, screen, { action: "cat_new" }, "أرسل اسم القسم الجديد:");
  }

  if (data === "awelcome") {
    return askForText(env, screen, { action: "welcome" }, "أرسل رسالة الترحيب الجديدة:");
  }

  if (data === "astats") {
    const stats = await countUsers(env);
    const blocked = await countBlockedUsers(env);
    const campaigns = await campaignStats(env);
    const cfg = await config(env);
    const fs = await countFileStats(env);
    const topText = fs.top.length ? fs.top.map((x, i) => `${i + 1}. ${x.title}: ${x.opens} فتح`).join("\n") : "لا توجد ملفات";
    return render(env, screen,
      `📊 الإحصائيات\n🔐 الأكواد المعرّفة: ${(await getContentCodes(env)).length}\n👥 المستخدمون: ${stats.total}${stats.partial ? " أو أكثر" : ""}\n🟢 النشطون 24 ساعة: ${stats.active24h}\n📅 النشطون 7 أيام: ${stats.active7d} | 30 يوماً: ${stats.active30d}\n🆕 الجدد اليوم: ${stats.newToday}\n🚫 المحظورون/المتعذر الوصول إليهم: ${blocked}\n📂 الأقسام: ${cfg.categories.length}\n\n📁 الملفات: ${fs.totalFiles} (منشور ${fs.published} / مخفي ${fs.hidden} / مجدول ${fs.scheduled})\n🔐 المحمية برمز: ${fs.protectedFiles}\n📤 عمليات الإرسال: ${fs.sends}\n🔗 ضغطات المشاركة: ${fs.shares}\n\n📣 الحملات: ${campaigns.total} | نشطة: ${campaigns.active}\nحملات اليوم: ${campaigns.createdToday} | آخر 7 أيام: ${campaigns.created7d}\nإرسال الحملات الناجح: ${campaigns.sent} | الفاشل: ${campaigns.failed}\n\n🏆 الأكثر فتحاً:\n${topText}`,
      { inline_keyboard: [[{ text: "⬅️ لوحة الإدارة", callback_data: "adm" }]] });
  }

  if (data.startsWith("cat:")) return showCategoryExtended(env, screen, data.slice(4));

  if (data.startsWith("get:")) {
    const [, categoryId, indexText] = data.split(":");
    const files = await getFiles(env, categoryId);
    const index = Number(indexText), f = files[index];
    if (!f?.file_id) return render(env, screen, "الملف غير موجود.");
    if (f.newSystem !== true) return send(env, screen.chatId, "هذا ملف قديم وخارج نظام الأكواد الجديد. يمكن للإدارة إضافته مجدداً من لوحة الإدارة.");
    return deliverManagedFile(env, screen, { category: findCategory(await config(env), categoryId), files, file: f, index });
  }

  if (data.startsWith("item:")) {
    const [, categoryId, itemId] = data.split(":");
    return showItem(env, screen, categoryId, itemId);
  }

  if (data.startsWith("acat:")) return showAdminCategory(env, screen, data.slice(5));

  if (data.startsWith("ren:")) {
    return askForText(
      env, screen,
      { action: "cat_rename", categoryId: data.slice(4) },
      "أرسل الاسم الجديد للقسم:"
    );
  }

  if (data.startsWith("delask:")) {
    const id = data.slice(7);
    const cfg = await config(env);
    const c = findCategory(cfg, id);
    if (!c) return render(env, screen, "القسم غير موجود.");

    return render(env, screen, `متأكد تريد حذف القسم "${c.title}" وكل محتواه؟`, {
      inline_keyboard: [
        [{ text: "نعم، احذف", callback_data: `delcat:${id}` }],
        [{ text: "إلغاء", callback_data: `acat:${id}` }]
      ]
    });
  }

  if (data.startsWith("delcat:")) {
    const id = data.slice(7);
    const cfg = await config(env);
    if (cfg.categories.length <= 1) {
      return render(env, screen, "لازم يبقى قسم واحد على الأقل.");
    }
    if (!findCategory(cfg, id)) return render(env, screen, "القسم غير موجود.");

    cfg.categories = cfg.categories.filter(c => c.id !== id);
    await saveConfig(env, cfg);
    await env.FILES_KV.delete(`items:${id}`);
    await env.FILES_KV.delete(`files:${id}`);
    await render(env, screen, "تم حذف القسم ومحتواه.");
    return showAdminCategories(env, screen);
  }

  if (data.startsWith("movecat:")) {
    const [, id, direction] = data.split(":");
    const cfg = await config(env);
    const i = cfg.categories.findIndex(c => c.id === id);
    const j = direction === "up" ? i - 1 : i + 1;

    if (i >= 0 && j >= 0 && j < cfg.categories.length) {
      [cfg.categories[i], cfg.categories[j]] = [cfg.categories[j], cfg.categories[i]];
      await saveConfig(env, cfg);
    }
    return showAdminCategory(env, screen, id);
  }

  if (data.startsWith("items:")) return showAdminItems(env, screen, data.slice(6));

  if (data.startsWith("additem:")) {
    return askForText(
      env, screen,
      { action: "item_title", categoryId: data.slice(8) },
      "أرسل عنوان المحتوى الجديد:"
    );
  }

  if (data.startsWith("qtype:")) {
    const type = data.slice(6);
    const state = await getState(env, userId);
    if (!state || state.action !== "quick_type") return render(env, screen, "انتهت العملية. ابدأ إضافة الزر من جديد.");
    if (type === "latest_files") {
      const cfg = await config(env);
      cfg.quickLinks ||= [];
      cfg.quickLinks.push({ id: makeId("q"), title: state.title, type: "latest_files" });
      await saveConfig(env, cfg);
      await clearState(env, userId);
      return showAdminQuickLinks(env, screen);
    }
    const prompts = { text: "أرسل النص الذي سيظهر عند الضغط على الزر.", url: "أرسل الرابط كاملاً ويبدأ بـ https:// أو http://", photo: "أرسل الصورة داخل تيليجرام.", video: "أرسل الفيديو داخل تيليجرام.", document: "أرسل الملف كـ Document." };
    return askForText(env, screen, { action: "quick_content", title: state.title, type }, prompts[type] || "أرسل المحتوى:");
  }

  if (data.startsWith("itemtype:")) {
    const [, categoryId, type] = data.split(":");
    const state = await getState(env, userId);
    if (!state || state.action !== "item_type" || state.categoryId !== categoryId) {
      return render(env, screen, "انتهت العملية. ابدأ إضافة المحتوى من جديد.");
    }

    const prompts = {
      text: "أرسل النص.",
      url: "أرسل الرابط كاملاً ويبدأ بـ https:// أو http://",
      photo: "أرسل الصورة كصورة داخل تيليجرام.",
      video: "أرسل الفيديو داخل تيليجرام.",
      document: "أرسل الملف كـ Document."
    };

    return askForText(
      env, screen,
      { action: "item_content", categoryId, title: state.title, type },
      prompts[type] || "أرسل المحتوى:"
    );
  }

  if (data.startsWith("edititem:")) {
    const [, categoryId, itemId] = data.split(":");
    return showEditItem(env, screen, categoryId, itemId);
  }

  if (data.startsWith("renameitem:")) {
    const [, categoryId, itemId] = data.split(":");
    return askForText(
      env, screen,
      { action: "item_rename", categoryId, itemId },
      "أرسل الاسم الجديد للمحتوى:"
    );
  }

  if (data.startsWith("delitemask:")) {
    const [, categoryId, itemId] = data.split(":");
    return render(env, screen, "متأكد تريد حذف هذا المحتوى؟", {
      inline_keyboard: [
        [{ text: "نعم، احذف", callback_data: `delitem:${categoryId}:${itemId}` }],
        [{ text: "إلغاء", callback_data: `edititem:${categoryId}:${itemId}` }]
      ]
    });
  }

  if (data.startsWith("delitem:")) {
    const [, categoryId, itemId] = data.split(":");
    const items = await getItems(env, categoryId);
    await saveItems(env, categoryId, items.filter(x => x.id !== itemId));
    await render(env, screen, "تم حذف المحتوى.");
    return showAdminItems(env, screen, categoryId);
  }

  if (data.startsWith("moveitem:")) {
    const [, categoryId, itemId, direction] = data.split(":");
    const items = await getItems(env, categoryId);
    const i = items.findIndex(x => x.id === itemId);
    const j = direction === "up" ? i - 1 : i + 1;

    if (i >= 0 && j >= 0 && j < items.length) {
      [items[i], items[j]] = [items[j], items[i]];
      await saveItems(env, categoryId, items);
    }
    return showAdminItems(env, screen, categoryId);
  }

  if (data.startsWith("addfile:")) return beginFileCreation(env, screen, data.slice(8));

  if (data.startsWith("legacy:")) {
    const [, categoryId, index] = data.split(":");
    return render(env, screen, "إدارة الملف القديم:", {
      inline_keyboard: [
        [{ text: "✏️ تغيير الاسم", callback_data: `renfile:${categoryId}:${index}` }],
        [{ text: "🗑️ حذف الملف", callback_data: `delfileask:${categoryId}:${index}` }],
        [{ text: "⬅️ رجوع", callback_data: `items:${categoryId}` }]
      ]
    });
  }

  if (data.startsWith("renfile:")) {
    const [, categoryId, index] = data.split(":");
    return askForText(
      env, screen,
      { action: "legacy_rename", categoryId, index: Number(index) },
      "أرسل الاسم الجديد للملف:"
    );
  }

  if (data.startsWith("delfileask:")) {
    const [, categoryId, index] = data.split(":");
    return render(env, screen, "متأكد تريد حذف الملف؟", {
      inline_keyboard: [
        [{ text: "نعم، احذف", callback_data: `delfile:${categoryId}:${index}` }],
        [{ text: "إلغاء", callback_data: `items:${categoryId}` }]
      ]
    });
  }

  if (data.startsWith("delfile:")) {
    const [, categoryId, indexText] = data.split(":");
    const files = await getFiles(env, categoryId);
    const index = Number(indexText);

    if (Number.isInteger(index) && index >= 0 && index < files.length) {
      files.splice(index, 1);
      await saveFiles(env, categoryId, files);
    }
    await render(env, screen, "تم حذف الملف.");
    return showAdminItems(env, screen, categoryId);
  }
}

async function handleStateMessage(env, message, state) {
  const userId = message.from.id;
  const screen = {
    userId,
    chatId: state.chatId || message.chat.id,
    messageId: state.messageId
  };
  const text = (message.text || "").trim();

  if (text === "/cancel") {
    await clearState(env, userId);
    return showMain(env, screen);
  }

  if (state.action === "monitor_search") {
    if (!text || text.length > 80) return render(env,screen,"أرسل كلمة بحث من 1 إلى 80 حرفاً.");
    await clearState(env,userId);
    return showMonitor(env,screen,"search",text);
  }
  if (state.action === "code_publish_content") {
    if (message.photo?.length) {
      if ((state.media || []).length >= 10) return render(env, screen, "الحد الأقصى 10 صور/فيديوهات في المنشور الواحد.");
      state.media ||= []; state.media.push({ type: "photo", file_id: message.photo.at(-1).file_id });
      if (message.caption) state.postText = message.caption.slice(0,900);
      await setState(env, userId, state);
      return render(env, screen, `تمت إضافة صورة (${state.media.length}/10). أرسل فيديو أو صورة أخرى، أو اكتب وصف المنشور.`, { inline_keyboard: [[{ text: "🚀 نشر الآن", callback_data: `code_pub_finish:${state.codeId}` }], [{ text: "إلغاء", callback_data: `code_pub_cancel:${state.codeId}` }]] });
    }
    if (message.video) {
      if ((state.media || []).length >= 10) return render(env, screen, "الحد الأقصى 10 صور/فيديوهات في المنشور الواحد.");
      state.media ||= []; state.media.push({ type: "video", file_id: message.video.file_id });
      if (message.caption) state.postText = message.caption.slice(0,900);
      await setState(env, userId, state);
      return render(env, screen, `تمت إضافة فيديو (${state.media.length}/10). أرسل صورة أو فيديو آخر، أو اكتب وصف المنشور.`, { inline_keyboard: [[{ text: "🚀 نشر الآن", callback_data: `code_pub_finish:${state.codeId}` }], [{ text: "إلغاء", callback_data: `code_pub_cancel:${state.codeId}` }]] });
    }
    if (!text) return render(env, screen, "أرسل نص المنشور أو صورة/فيديو.");
    state.postText = text.slice(0,900);
    await setState(env, userId, state);
    if (state.media?.length) return render(env, screen, "تم حفظ وصف المنشور. اضغط نشر لإرساله للقناة.", { inline_keyboard: [[{ text: "🚀 نشر الآن", callback_data: `code_pub_finish:${state.codeId}` }], [{ text: "إلغاء", callback_data: `code_pub_cancel:${state.codeId}` }]] });
    return publishCodeAnnouncement(env, screen, state.codeId, state);
  }
  if (state.action === "code_edit_setting") {
    const rows = await getContentCodes(env), code = rows.find(x => x.id === state.codeId);
    if (!code) { await clearState(env,userId); return showCodesAdmin(env,screen); }
    let proposed = { ...code };
    if (state.field === "title") { if (!text || text.length > 100) return render(env,screen,"أرسل عنواناً من 1 إلى 100 حرف."); proposed.title = text; }
    else if (state.field === "expiry") { if (text.toLowerCase() === "none") delete proposed.expiresAt; else { const expiry = parseIraqDateTime(text); if (!expiry || expiry <= Date.now()) return render(env,screen,"التاريخ غير صالح أو بالماضي. استخدم YYYY-MM-DD HH:MM أو none."); proposed.expiresAt = expiry; } }
    else if (state.field === "maxUses" || state.field === "perUserLimit") { const n = Number(text); if (!Number.isInteger(n) || n < 0 || n > 100000000) return render(env,screen,"أرسل رقماً صحيحاً من 0 إلى 100000000."); if (n === 0) delete proposed[state.field]; else proposed[state.field] = n; }
    else if (state.field === "allowedUsers") { const ids = text.split(",").map(x=>x.trim()).filter(Boolean); if (!ids.length || ids.some(x=>!/^\d+$/.test(x))) return render(env,screen,"أرسل أرقام Telegram IDs صحيحة مفصولة بفواصل."); proposed.audience = "selected"; proposed.allowedUserIds = [...new Set(ids)].slice(0,500); }
    await setState(env,userId,{ action:"code_setting_preview", codeId:state.codeId, proposed, field:state.field, oldValue:state.field === "allowedUsers" ? (code.allowedUserIds || []) : (code[state.field] ?? null), chatId:screen.chatId, messageId:screen.messageId });
    return render(env,screen,`معاينة تغيير إعداد الكود\nالحقل: ${state.field}\nالقيمة الحالية: ${JSON.stringify(code[state.field] ?? null)}\nالقيمة الجديدة: ${JSON.stringify(proposed[state.field] ?? (state.field === "allowedUsers" ? proposed.allowedUserIds : null))}\nسيتم الحفظ بعد التأكيد فقط.`,{inline_keyboard:[[{text:"✅ تأكيد الحفظ",callback_data:"code_setting_apply"}],[{text:"إلغاء",callback_data:`code_settings:${code.id}`}]]});
  }
  if (state.action === "code_setting_preview" || state.action === "code_rename_preview") return render(env,screen,"عندك تغيير بانتظار التأكيد. استخدم أزرار المعاينة.");
  if (state.action === "code_new_content") {
    const parts = Array.isArray(state.parts) ? state.parts : [];
    let part = null;
    if (text && !text.startsWith("/")) part = { type: "text", text: text.slice(0,4000) };
    else if (message.photo?.length) part = { type: "photo", file_id: message.photo.at(-1).file_id, caption: String(message.caption || "").slice(0,1024) };
    else if (message.video) part = { type: "video", file_id: message.video.file_id, caption: String(message.caption || "").slice(0,1024) };
    else if (message.document) part = { type: "document", file_id: message.document.file_id, caption: String(message.caption || "").slice(0,1024) };
    else if (message.audio) part = { type: "audio", file_id: message.audio.file_id, caption: String(message.caption || "").slice(0,1024) };
    else if (message.voice) part = { type: "voice", file_id: message.voice.file_id };
    else if (message.animation) part = { type: "animation", file_id: message.animation.file_id, caption: String(message.caption || "").slice(0,1024) };
    if (!part) return render(env, screen, "نوع الرسالة غير مدعوم حالياً. أرسل نصاً أو صورة أو فيديو أو مستنداً أو صوتاً.");
    if (parts.length >= 30) return render(env, screen, "وصلت للحد الأقصى 30 جزءاً للمحتوى الواحد.");
    parts.push(part); state.parts = parts;
    await setState(env, userId, state);
    return render(env, screen, `تمت إضافة الجزء ${parts.length} (${part.type}). استمر بإرسال المحتوى أو اضغط إنهاء وتجهيز إعدادات الكود.`, { inline_keyboard: [[{ text: "🧩 إدارة/حذف جزء", callback_data: "code_content_manage" }, { text: "✅ إنهاء", callback_data: "code_content_finish" }], [{ text: "إلغاء", callback_data: "code_content_cancel" }]] });
  }
  if (state.action === "code_new_value") {
    if (!text || text.length > 80 || text.startsWith("/")) return render(env, screen, "أرسل كوداً من 1 إلى 80 حرفاً، ولا يبدأ بعلامة /.");
    const codes = await getContentCodes(env), normalized = normalizeAccessCode(text);
    if (codes.some(x => normalizeAccessCode(x.code) === normalized)) return render(env, screen, "هذا الكود موجود مسبقاً. أرسل كوداً مختلفاً.");
    await setState(env, userId, { ...state, action: "code_new_target", newCodeValue: text.slice(0,80) });
    return render(env, screen, `الكود: ${text}\nاختار مصدر المحتوى:`, { inline_keyboard: [[{ text: "📦 ملف موجود", callback_data: "code_target:file" }, { text: "🎓 شرح موجود", callback_data: "code_target:item" }], [{ text: "➕ إنشاء محتوى يدوي متعدد الرسائل", callback_data: "code_target:manual" }, { text: "♻️ استخدام محتوى محفوظ", callback_data: "code_target:reuse" }]] });
  }
  if (state.action === "code_rename") {
    if (!text || text.length > 80 || text.startsWith("/")) return render(env, screen, "أرسل كوداً من 1 إلى 80 حرفاً، ولا يبدأ بعلامة /.");
    const rows = await getContentCodes(env), item = rows.find(x => x.id === state.codeId), normalized = normalizeAccessCode(text);
    if (rows.some(x => x.id !== state.codeId && normalizeAccessCode(x.code) === normalized)) return render(env, screen, "هذا الكود مستخدم لعنصر آخر.");
    if (!item) { await clearState(env,userId); return showCodesAdmin(env,screen); }
    await setState(env,userId,{action:"code_rename_preview",codeId:state.codeId,newCode:text,oldCode:item.code,chatId:screen.chatId,messageId:screen.messageId});
    return render(env,screen,`معاينة تغيير رمز الكود\nالقديم: ${item.code}\nالجديد: ${text}\nالاستخدامات السابقة: ${Number(item.uses||0)}\nسيبقى المحتوى والإعدادات وسجل الاستخدام مرتبطاً بنفس الكود. تأكيد؟`,{inline_keyboard:[[{text:"✅ تأكيد تغيير الرمز",callback_data:"code_rename_apply"}],[{text:"إلغاء",callback_data:`code_edit:${state.codeId}`}]]});
  }
  if (state.action === "reply_new_title") {
    if (!text || text.length > 60 || text.startsWith("/")) return render(env, screen, "أرسل اسماً من 1 إلى 60 حرفاً، ولا يبدأ بعلامة /.");
    const cfg = await config(env); cfg.replyButtons ||= [];
    if (cfg.replyButtons.length >= 60) return render(env, screen, "الحد الأقصى 60 زر.");
    const b = { id: makeId("rb"), title: text, action: "home", enabled: true };
    cfg.removedReplyButtonTitles = (cfg.removedReplyButtonTitles || []).filter(x=>x!==text);
    cfg.replyButtons.push(b); await saveConfig(env, cfg); await clearState(env, userId); await showOneTimeReplyKeyboard(env, screen.chatId, userId); await monitorLog(env,"low","admin","reply_button_created",`إضافة زر ${b.title}`); return showReplyButtonDetails(env, screen, b.id);
  }
  if (state.action === "reply_rename") {
    if (!text || text.length > 60 || text.startsWith("/")) return render(env, screen, "أرسل اسماً من 1 إلى 60 حرفاً، ولا يبدأ بعلامة /.");
    const cfg = await config(env), b = (cfg.replyButtons || []).find(x => x.id === state.replyId);
    if (b) { b.aliases = [...new Set([...(b.aliases || []), b.title].filter(Boolean))].slice(-5); b.title = text; } await saveConfig(env, cfg); await clearState(env, userId); await showOneTimeReplyKeyboard(env, screen.chatId, userId); await monitorLog(env,"low","admin","reply_button_renamed",`إعادة تسمية الزر إلى ${text}`); return showReplyButtonDetails(env, screen, state.replyId);
  }
  if (state.action === "reply_content") {
    const cfg = await config(env), b = (cfg.replyButtons || []).find(x => x.id === state.replyId);
    if (!b) { await clearState(env, userId); return showReplyButtonsAdmin(env, screen); }
    const newAction = state.newAction || b.action;
    if (newAction === "url" && !/^https?:\/\/\S+$/i.test(text)) return render(env, screen, "الرابط غير صالح. أرسله كاملاً ويبدأ بـ https:// أو http://");
    if (newAction === "section" && !findCategory(cfg, text)) return render(env, screen, "معرّف القسم غير موجود. استخدم skins أو reveal أو other أو معرّف قسم صحيح.");
    if (newAction === "code" && !(await getContentCodes(env)).some(x => x.active !== false && normalizeAccessCode(x.code) === normalizeAccessCode(text))) return render(env, screen, "ماكو كود مفعّل بهذه العبارة.");
    if (newAction === "command" && !/^\/?(menu|request|report|paid|services|section|code|url|text)(\s|$)/i.test(text)) return render(env, screen, "الأمر غير مسموح. استخدم /menu أو /request أو /report أو /paid أو /services أو /section أو /code أو /url أو /text.");
    b.action = newAction; b.content = text.slice(0, 1000); await saveConfig(env, cfg); await clearState(env, userId); await showOneTimeReplyKeyboard(env, screen.chatId, userId); await monitorLog(env,"low","admin","reply_button_content_changed",`تعديل وظيفة/محتوى الزر ${b.title} إلى ${newAction}`); return showReplyButtonDetails(env, screen, state.replyId);
  }
  if (state.action === "managed_file_title") {
    if (!text) return render(env, screen, "أرسل اسم الملف كنص.");
    await setState(env, userId, { ...state, action: "managed_file_description", title: text.slice(0, 100) });
    return render(env, screen, "أرسل وصف الملف، أو اكتب skip لتخطي الوصف:");
  }
  if (state.action === "managed_file_description") {
    const description = text.toLowerCase() === "skip" ? "" : text.slice(0, 700);
    await setState(env, userId, { ...state, action: "managed_file_document", description });
    return render(env, screen, "أرسل الملف كـ Document:");
  }
  if (state.action === "managed_file_document") {
    if (!message.document) return render(env, screen, "أرسل الملف كـ Document وليس كرابط.");
    await setState(env, userId, { ...state, action: "managed_file_publish", file_id: message.document.file_id });
    return render(env, screen, "حدد طريقة إتاحة الملف:", { inline_keyboard: [
      [{ text: "🚀 نشر الآن", callback_data: "pubchoice:now" }],
      [{ text: "🕒 جدولة النشر", callback_data: "pubchoice:later" }],
      [{ text: "🙈 حفظ مخفياً", callback_data: "pubchoice:hidden" }]
    ] });
  }
  if (state.action === "managed_file_schedule") {
    const date = parseIraqDateTime(text);
    if (!date || date <= Date.now()) return render(env, screen, "الموعد غير صالح أو بالماضي. أرسل YYYY-MM-DD HH:MM بتوقيت العراق.");
    state.file.status = "scheduled";
    state.file.publishAt = date;
    await setState(env, userId, { action: "managed_file_notify", categoryId: state.categoryId, file: state.file, chatId: screen.chatId, messageId: screen.messageId });
    return render(env, screen, "هل تريد إرسال إشعار للمستخدمين عند نشر الملف بموعده؟", { inline_keyboard: [
      [{ text: "🔔 نعم، أرسل إشعاراً", callback_data: "filenotify:yes" }],
      [{ text: "بدون إشعار", callback_data: "filenotify:no" }]
    ] });
  }
  if (state.action === "mf_rename" || state.action === "mf_desc" || state.action === "mf_expiry" || state.action === "mf_video") {
    const found = await locateFile(env, state.fileId);
    if (!found) { await clearState(env, userId); return render(env, screen, "الملف غير موجود."); }
    if (state.action === "mf_rename") {
      if (!text) return render(env, screen, "أرسل الاسم الجديد.");
      found.file.title = text.slice(0, 100);
    } else if (state.action === "mf_desc") {
      found.file.description = text.slice(0, 700);
    } else if (state.action === "mf_expiry") {
      if (text.toLowerCase() === "unlimited") found.file.expiresAt = null;
      else {
        const ts = parseIraqExpiry(text);
        if (!ts || ts <= Date.now()) return render(env, screen, "التاريخ غير صالح أو بالماضي. أرسل YYYY-MM-DD أو YYYY-MM-DD HH:MM أو unlimited.");
        found.file.expiresAt = ts;
      }
    } else {
      if (!message.video) return render(env, screen, "أرسل فيديو توضيحياً.");
      found.file.video_id = message.video.file_id;
    }
    await saveLocatedFile(env, found); await clearState(env, userId);
    return showFileAdmin(env, screen, state.fileId);
  }
  if (state.action === "mf_replace") {
    const found = await locateFile(env, state.fileId);
    if (!found) { await clearState(env, userId); return render(env, screen, "الملف غير موجود."); }
    if (!message.document) return render(env, screen, "أرسل الملف الجديد كـ Document.");
    found.file.file_id = message.document.file_id;
    found.file.replacedAt = Date.now();
    await saveLocatedFile(env, found); await clearState(env, userId);
    return showFileAdmin(env, screen, state.fileId);
  }
  if (state.action === "user_request" || state.action === "user_report") {
    if (!text) return render(env, screen, "أرسل التفاصيل كنص.");
    await requestAdminHelp(env, message, state.action === "user_request" ? "📩 طلب ملف جديد" : "🚩 بلاغ عن ملف", text.slice(0, 2500));
    await clearState(env, userId);
    return send(env, screen.chatId, "تم إرسال طلبك للإدارة.");
  }
  if (["campaign_edit_text", "campaign_edit_time", "campaign_edit_buttons"].includes(state.action)) {
    const campaign = await loadCampaign(env, state.campaignId);
    if (!campaign || !["scheduled", "queued"].includes(campaign.status)) { await clearState(env, userId); return render(env, screen, "لم تعد هذه الحملة قابلة للتعديل."); }
    if (state.action === "campaign_edit_text") {
      if (!text) return render(env, screen, "أرسل نصاً غير فارغ.");
      campaign.text = text.slice(0, campaign.type === "text" ? 3000 : 900);
    } else if (state.action === "campaign_edit_time") {
      const date = parseIraqDateTime(text);
      if (!date || date <= Date.now()) return render(env, screen, "الموعد غير صالح أو بالماضي. أرسل YYYY-MM-DD HH:MM.");
      campaign.runAt = date;
      campaign.status = "scheduled";
    } else {
      if (text.toLowerCase() === "skip") campaign.buttons = [];
      else {
        const lines = text.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
        if (!lines.length || lines.length > 8) return render(env, screen, "أرسل من 1 إلى 8 أزرار أو skip.");
        const buttons = [];
        for (const line of lines) {
          const parts = line.split("|");
          const label = (parts[0] || "").trim(), url = (parts.slice(1).join("|") || "").trim();
          if (!label || !/^https?:\/\/\S+$/i.test(url)) return render(env, screen, `صيغة غير صحيحة: ${line}`);
          buttons.push({ text: label.slice(0, 64), url: url.slice(0, 1000) });
        }
        campaign.buttons = buttons;
      }
    }
    await saveCampaign(env, campaign);
    await clearState(env, userId);
    return showCampaignDetails(env, screen, campaign.id);
  }

  if (state.action === "campaign_content" || state.action === "campaign_schedule_content") {
    const isScheduled = state.action === "campaign_schedule_content";
    const campaign = { id: makeId("ad"), type: "text", text: text.slice(0, 3000), target: "users", status: "draft", createdAt: Date.now() };
    if (message.photo?.length) { campaign.type = "photo"; campaign.file_id = message.photo.at(-1).file_id; campaign.text = (message.caption || "").slice(0, 900); }
    else if (message.video) { campaign.type = "video"; campaign.file_id = message.video.file_id; campaign.text = (message.caption || "").slice(0, 900); }
    else if (!text) return render(env, screen, "أرسل نص الإعلان أو صورة/فيديو مع وصف.");
    await setState(env, userId, { action: "campaign_target", campaign, scheduled: isScheduled, chatId: screen.chatId, messageId: screen.messageId });
    return render(env, screen, "حدد الجمهور المستهدف:", { inline_keyboard: [
      [{ text: "👥 مستخدمو البوت", callback_data: "camp_target:users" }],
      [{ text: "📢 قناة H4_T3", callback_data: "camp_target:channel" }],
      [{ text: "👥 + 📢 الاثنين", callback_data: "camp_target:both" }]
    ] });
  }
  if (state.action === "campaign_button") {
    if (text.toLowerCase() !== "skip") {
      const lines = text.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
      if (!lines.length || lines.length > 8) return render(env, screen, "أرسل من 1 إلى 8 أزرار، كل زر بسطر، أو skip.");
      const buttons = [];
      for (const line of lines) {
        const split = line.split("|");
        const label = (split[0] || "").trim();
        const url = (split.slice(1).join("|") || "").trim();
        if (!label || !/^https?:\/\/\S+$/i.test(url)) return render(env, screen, `صيغة الزر غير صحيحة: ${line}\nاستخدم: اسم الزر | https://example.com`);
        buttons.push({ text: label.slice(0, 64), url: url.slice(0, 1000) });
      }
      state.campaign.buttons = buttons;
    }
    return showCampaignPreview(env, screen, state.campaign, Boolean(state.scheduled));
  }
  if (state.action === "campaign_schedule_time") {
    const date = parseIraqDateTime(text);
    if (!date || date <= Date.now()) return render(env, screen, "الموعد غير صالح أو بالماضي. أرسل YYYY-MM-DD HH:MM بتوقيت العراق.");
    state.campaign.runAt = date;
    await queueCampaign(env, state.campaign);
    await clearState(env, userId);
    return render(env, screen, "تمت جدولة الإعلان. فعّل Cron Trigger كل دقيقة في Cloudflare حتى يُنشر بموعده.", { inline_keyboard: [[{ text: "⬅️ الإعلانات", callback_data: "campaigns" }]] });
  }

  if (text === "/cancel") {
    await clearState(env, userId);
    return showMain(env, screen);
  }

  if (state.action === "quick_title") {
    if (!text) return render(env, screen, "أرسل اسم الزر كنص.");
    const cfg = await config(env);
    if ((cfg.quickLinks || []).length >= 30) { await clearState(env, userId); return render(env, screen, "وصلت للحد الأقصى (30 زر مباشر)."); }
    await setState(env, userId, { action: "quick_type", title: text.slice(0, 60) });
    return render(env, screen, "اختار شنو يصير من يضغط المستخدم على الزر:", { inline_keyboard: [
      [{ text: "📝 نص", callback_data: "qtype:text" }, { text: "🔗 رابط يفتح مباشرة", callback_data: "qtype:url" }],
      [{ text: "🎥 فيديو", callback_data: "qtype:video" }, { text: "🖼️ صورة", callback_data: "qtype:photo" }],
      [{ text: "📄 ملف أو تطبيق APK", callback_data: "qtype:document" }, { text: "🆕 آخر الملفات المضافة", callback_data: "qtype:latest_files" }]
    ] });
  }

  if (state.action === "quick_content") {
    const item = { id: makeId("q"), title: state.title, type: state.type };
    if (state.type === "text" || state.type === "url") {
      if (!text) return render(env, screen, "أرسل النص أو الرابط.");
      if (state.type === "url" && !/^https?:\/\/\S+$/i.test(text)) return render(env, screen, "الرابط غير صالح. أرسله كاملاً ويبدأ بـ https:// أو http://");
      item.content = text.slice(0, 3500);
    } else if (state.type === "photo") {
      const photo = message.photo?.at(-1);
      if (!photo) return render(env, screen, "أرسل الصورة كصورة داخل تيليجرام.");
      item.file_id = photo.file_id; item.caption = message.caption || state.title;
    } else if (state.type === "video") {
      if (!message.video) return render(env, screen, "أرسل الفيديو داخل تيليجرام.");
      item.file_id = message.video.file_id; item.caption = message.caption || state.title;
    } else if (state.type === "document") {
      if (!message.document) return render(env, screen, "أرسل الملف كـ Document.");
      item.file_id = message.document.file_id; item.caption = message.caption || state.title;
    }
    const cfg = await config(env);
    cfg.quickLinks = cfg.quickLinks || [];
    cfg.quickLinks.push(item);
    await saveConfig(env, cfg);
    await clearState(env, userId);
    return showAdminQuickLinks(env, screen);
  }

  if (state.action === "quick_rename") {
    if (!text) return render(env, screen, "أرسل الاسم الجديد.");
    const cfg = await config(env);
    const item = (cfg.quickLinks || []).find(x => x.id === state.quickId);
    if (item) item.title = text.slice(0, 60);
    await saveConfig(env, cfg);
    await clearState(env, userId);
    return showEditQuickLink(env, screen, state.quickId);
  }

  if (state.action === "cat_new") {
    if (!text) return render(env, screen, "أرسل اسم القسم كنص.");
    const cfg = await config(env);
    if (cfg.categories.length >= 50) {
      await clearState(env, userId);
      return render(env, screen, "وصلت للحد الأقصى للأقسام (50).");
    }
    cfg.categories.push({ id: makeId("c"), title: text.slice(0, 80) });
    await saveConfig(env, cfg);
    await clearState(env, userId);
    return showAdminCategories(env, screen);
  }

  if (state.action === "cat_rename") {
    if (!text) return render(env, screen, "أرسل الاسم الجديد كنص.");
    const cfg = await config(env);
    const c = findCategory(cfg, state.categoryId);
    if (c) c.title = text.slice(0, 80);
    await saveConfig(env, cfg);
    await clearState(env, userId);
    return showAdminCategory(env, screen, state.categoryId);
  }

  if (state.action === "welcome") {
    if (!text) return render(env, screen, "أرسل رسالة الترحيب كنص.");
    const cfg = await config(env);
    cfg.welcome = text.slice(0, 3500);
    await saveConfig(env, cfg);
    await clearState(env, userId);
    return showAdmin(env, screen);
  }

  if (state.action === "item_title") {
    if (!text) return render(env, screen, "أرسل عنواناً نصياً.");
    await setState(env, userId, {
      ...state, action: "item_type", title: text.slice(0, 100)
    });

    return render(env, screen, "اختار نوع المحتوى:", {
      inline_keyboard: [
        [
          { text: "📝 نص", callback_data: `itemtype:${state.categoryId}:text` },
          { text: "🔗 رابط", callback_data: `itemtype:${state.categoryId}:url` }
        ],
        [
          { text: "🖼️ صورة", callback_data: `itemtype:${state.categoryId}:photo` },
          { text: "🎥 فيديو", callback_data: `itemtype:${state.categoryId}:video` }
        ],
        [{ text: "📄 ملف", callback_data: `itemtype:${state.categoryId}:document` }]
      ]
    });
  }

  if (state.action === "item_content") {
    const item = {
      id: makeId("i"),
      title: state.title,
      type: state.type
    };

    if (state.type === "text" || state.type === "url") {
      if (!text) return render(env, screen, "أرسل النص أو الرابط.");
      if (state.type === "url" && !/^https?:\/\/\S+$/i.test(text)) {
        return render(env, screen, "الرابط غير صالح. أرسله كاملاً ويبدأ بـ https:// أو http://");
      }
      item.content = text.slice(0, 3500);
    } else if (state.type === "photo") {
      const photo = message.photo?.at(-1);
      if (!photo) return render(env, screen, "أرسل الصورة كصورة داخل تيليجرام.");
      item.file_id = photo.file_id;
      item.caption = message.caption || state.title;
    } else if (state.type === "video") {
      if (!message.video) return render(env, screen, "أرسل الفيديو داخل تيليجرام.");
      item.file_id = message.video.file_id;
      item.caption = message.caption || state.title;
    } else if (state.type === "document") {
      if (!message.document) return render(env, screen, "أرسل الملف كـ Document.");
      item.file_id = message.document.file_id;
      item.caption = message.caption || state.title;
    }

    const items = await getItems(env, state.categoryId);
    if (items.length >= 100) {
      await clearState(env, userId);
      return render(env, screen, "وصل القسم للحد الأقصى (100 محتوى).");
    }
    items.push(item);
    await saveItems(env, state.categoryId, items);
    await clearState(env, userId);
    return showAdminItems(env, screen, state.categoryId);
  }

  if (state.action === "item_rename") {
    if (!text) return render(env, screen, "أرسل الاسم الجديد.");
    const items = await getItems(env, state.categoryId);
    const item = items.find(x => x.id === state.itemId);
    if (item) item.title = text.slice(0, 100);
    await saveItems(env, state.categoryId, items);
    await clearState(env, userId);
    return showEditItem(env, screen, state.categoryId, state.itemId);
  }

  if (state.action === "legacy_add_title") {
    if (!text) return render(env, screen, "أرسل اسم الملف.");
    await setState(env, userId, {
      ...state, action: "legacy_add_file", title: text.slice(0, 100)
    });
    return render(env, screen, "هسه أرسل الملف كـ Document.");
  }

  if (state.action === "legacy_add_file") {
    if (!message.document) return render(env, screen, "أرسل الملف كـ Document.");
    const files = await getFiles(env, state.categoryId);
    files.push({ title: state.title, file_id: message.document.file_id });
    await saveFiles(env, state.categoryId, files);
    await clearState(env, userId);
    return showAdminItems(env, screen, state.categoryId);
  }

  if (state.action === "legacy_rename") {
    if (!text) return render(env, screen, "أرسل الاسم الجديد.");
    const files = await getFiles(env, state.categoryId);
    if (files[state.index]) files[state.index].title = text.slice(0, 100);
    await saveFiles(env, state.categoryId, files);
    await clearState(env, userId);
    return showAdminItems(env, screen, state.categoryId);
  }

  await clearState(env, userId);
  return showMain(env, screen);
}

async function handleMessage(env, message) {
  if (!message.from || !message.chat) return;

  const userId = message.from.id;
  const chatId = message.chat.id;
  const text = (message.text || "").trim();
  const automationAdminState = isAdmin(env, userId) && !text.startsWith("/start")
    ? await getAutomationAdminState(env, userId) : null;

  // Automation sessions live in D1, so their admin messages do not add KV writes.
  if (!text.startsWith("/start") && !automationAdminState) await trackUser(env, message.from);
  if (text === "/cancel" && automationAdminState) {
    await clearAutomationAdminState(env, userId);
    return showContentCenter(env, { userId, chatId, messageId: null });
  }

  if (text === "/id") return send(env, chatId, `Telegram ID: ${userId}`);

  if (text === "/cancel") {
    await clearState(env, userId);
    const screen = await getScreen(env, userId);
    if (screen) {
      if (!isAdmin(env, userId) && !(await requireSubscription(env, screen))) return;
      return showMain(env, screen);
    }
    return send(env, chatId, "تم إلغاء العملية. أرسل /start.");
  }

  if (text.startsWith("/start")) {
    try { await clearState(env, userId); }
    catch (error) { console.error("/start state cleanup failed:", error?.message || error); }
    // Record the user after starting the response path; storage failure is non-fatal.
    await trackUser(env, message.from);
    const screen = { userId, chatId, messageId: null };
    const startPayload = text.split(/\s+/, 2)[1] || "";
    if (startPayload.startsWith("file_")) {
      const id = startPayload.slice(5);
      await setState(env, userId, { action: "pending_file_link", fileId: id, chatId, messageId: null });
      const member = await subscribed(env, userId);
      if (member === null) return requireSubscription(env, screen);
      if (!member) {
        return requireSubscription(env, screen);
      }
      const found = await locateFile(env, id);
      if (!found || found.file.newSystem !== true || !isPublished(found.file)) return send(env, chatId, "رابط الملف غير صالح أو أن الملف غير متاح.");
      found.file.opens = Number(found.file.opens || 0) + 1;
      addDailyFileMetric(found.file, "opens");
      await recordFileMetric(env, found.file.id, "opens");
      await saveLocatedFile(env, found);
      return deliverManagedFile(env, screen, found);
    }
    const member = await subscribed(env, userId);
    if (member === null) return requireSubscription(env, screen);
    if (!member) {
      await render(env, screen, "حتى تستخدم البوت، اشترك بالقناة أولاً 👇", {
        inline_keyboard: [
          [{ text: "📢 الاشتراك بالقناة", url: CHANNEL_URL }],
          [{ text: "✅ تحققت من الاشتراك", callback_data: "check_sub" }]
        ]
      });
      return;
    }
    await showMain(env, screen);
    await showOneTimeReplyKeyboard(env, chatId, userId);
    return;
  }

  if (automationAdminState && isAdmin(env, userId)) return handleAutomationAdminMessage(env, message, automationAdminState);

  if (text.startsWith("/add ")) {
    if (!isAdmin(env, userId)) return send(env, chatId, "هذا الأمر للإدارة فقط.");
    const parts = text.split(/\s+/);
    const categoryId = parts[1];
    const title = parts.slice(2).join(" ");
    const cfg = await config(env);

    if (!categoryId || !title || !findCategory(cfg, categoryId)) {
      return send(env, chatId, "الاستخدام: /add skins اسم_الملف");
    }

    const screen = await getScreen(env, userId) ||
      { userId, chatId, messageId: null };
    await setState(env, userId, {
      action: "legacy_add_file", categoryId, title: title.slice(0, 100),
      chatId: screen.chatId, messageId: screen.messageId
    });
    return render(env, screen, "أرسل الملف كـ Document.");
  }

  if (text.startsWith("/delete ")) {
    if (!isAdmin(env, userId)) return send(env, chatId, "هذا الأمر للإدارة فقط.");
    const [, categoryId, number] = text.split(/\s+/);
    const files = await getFiles(env, categoryId);
    const index = Number(number) - 1;

    if (!Number.isInteger(index) || index < 0 || !files[index]) {
      return send(env, chatId, "الاستخدام: /delete skins 1");
    }

    files.splice(index, 1);
    await saveFiles(env, categoryId, files);
    return send(env, chatId, "تم حذف الملف.");
  }

  if (text === "/list") {
    if (!isAdmin(env, userId)) return send(env, chatId, "هذا الأمر للإدارة فقط.");
    const cfg = await config(env);
    let out = "الأقسام والملفات القديمة:\n";

    for (const c of cfg.categories) {
      out += `\n${c.id} — ${c.title}\n`;
      const files = await getFiles(env, c.id);
      files.forEach((f, i) => out += `${i + 1}. ${f.title || "ملف"}\n`);
    }
    return send(env, chatId, out.slice(0, 3900));
  }

  const pendingState = await getState(env, userId);
  const messageScreen = {
    userId,
    chatId: pendingState?.chatId || chatId,
    messageId: pendingState?.messageId || null
  };
  if (!pendingState && /^\/(menu|request|report|paid|services|code|section|url|text|admin|monitor)(\s|$)/i.test(text)) {
    const screen = await getScreen(env,userId) || { userId, chatId, messageId: null };
    if (!isAdmin(env,userId) && !(await requireSubscription(env,screen))) return;
    return executeSafeCommand(env,screen,text);
  }
  if (!pendingState && text && !text.startsWith("/")) {
    const cfg = await config(env), button = (cfg.replyButtons || []).find(x => x.title === text || (x.aliases || []).includes(text));
    if (button) {
      if (!(await requireSubscription(env, messageScreen))) return;
      if (button.enabled === false) { await showOneTimeReplyKeyboard(env,chatId,userId); return send(env,chatId,"تم تحديث القائمة السفلية. استخدم الأزرار الظاهرة الآن."); }
      return routeReplyButton(env, messageScreen, button);
    }
    if ((cfg.removedReplyButtonTitles || []).includes(text)) { await showOneTimeReplyKeyboard(env,chatId,userId); return send(env,chatId,"هذا الزر حُذف. تم تحديث قائمتك السفلية."); }
    // Any ordinary text is treated as a content code. Preserve it across the subscription gate.
    await setState(env, userId, { action: "pending_code", code: text.slice(0,80), chatId, messageId: messageScreen.messageId });
    if (!(await requireSubscription(env, messageScreen))) return;
    await clearState(env, userId);
    return processAccessCode(env, messageScreen, text);
  }
  if (!pendingState) {
    if (!text) return send(env, chatId, "استلمت رسالتك، لكن ما أگدر أتعامل ويا هذا النوع مباشرة. أرسل رمز الوصول كنص أو استخدم /menu.");
    if (text.startsWith("/")) return send(env, chatId, "الأمر غير معروف. استخدم /menu أو /help لعرض الأوامر المتاحة.");
    if (text === "الإبلاغ عن ملف") return askForText(env, messageScreen, { action: "user_report" }, "اكتب اسم الملف وسبب الإبلاغ عنه:");
    if (text === "الملفات المدفوعة") return render(env, messageScreen, PAID_TEXT, { inline_keyboard: [[{ text: "💎 تواصل لشراء الملفات", url: OWNER_URL }], [{ text: "⬅️ رجوع", callback_data: "menu" }]] });
    if (text === "القائمة الرئيسية") {
      if (!isAdmin(env, userId) && !(await requireSubscription(env, messageScreen))) return;
      return showMain(env, messageScreen);
    }
  }
  if (!isAdmin(env, userId)) {
    if (!(await requireSubscription(env, messageScreen))) return;
  }
  if (pendingState && (isAdmin(env, userId) || ["user_request", "user_report"].includes(pendingState.action))) {
    return handleStateMessage(env, message, pendingState);
  }

  return;
}

export default {
  async scheduled(controller, env, ctx) {
    const now = Date.now();
    try {
      if (env.WEBHOOK_SECRET && await ensureSystemSchema(env)) {
        const configured = await d1First(env, "SELECT state_value FROM h4_system_state WHERE state_key='webhook_secret_configured'");
        if (!configured) {
          const result = await tg(env, "setWebhook", { url: "https://hussain.hosenaliraqi3.workers.dev", secret_token: env.WEBHOOK_SECRET, allowed_updates: ["message", "callback_query"] });
          if (result?.ok) {
            await d1Run(env, "INSERT INTO h4_system_state(state_key,state_value,updated_at) VALUES('webhook_secret_configured','1',?) ON CONFLICT(state_key) DO UPDATE SET state_value='1',updated_at=excluded.updated_at", now);
            await monitorLog(env, "low", "security", "webhook_secret_configured", "Telegram webhook secret configured successfully");
          } else {
            await monitorLog(env, "critical", "security", "webhook_secret_setup_failed", result?.description || "Telegram setWebhook failed");
            await notifyAdminsOnce(env, "فشل تأمين Webhook", result?.description || "Telegram setWebhook failed");
          }
        }
      }
      if (await ensureSystemSchema(env)) {
        const tick = await d1First(env, "SELECT state_value FROM h4_system_state WHERE state_key='monitor_last_check'");
        if (!tick || now - Number(tick.state_value || 0) >= 6 * 60 * 60 * 1000) {
          await runMonitorHealthCheck(env);
          await monitorCleanup(env);
          await env.DB.prepare("INSERT INTO h4_system_state(state_key,state_value,updated_at) VALUES('monitor_last_check',?,?) ON CONFLICT(state_key) DO UPDATE SET state_value=excluded.state_value,updated_at=excluded.updated_at").bind(String(now), now).run();
        }
      }
    } catch (error) { console.error("Scheduled monitoring check failed:", error?.message || error); await notifyIfKvQuota(env,error,"scheduled_monitor"); }

    // Publish due files by reading only the configured category keys; no namespace scan.
    const cfg = await config(env);
    for (const category of (cfg.categories || [])) {
      const files = await getFiles(env, category.id);
      let changed = false;
      for (const file of files) {
        if (file.status === "scheduled" && Number(file.publishAt) <= now) {
          file.status = "published";
          file.publishedAt = now;
          changed = true;
        }
      }
      if (changed) {
        try { await saveFiles(env, category.id, files); }
        catch (error) { console.error("Scheduled file publish update failed:", error?.message || error); await notifyIfKvQuota(env,error,"scheduled_file_publish"); }
      }
    }

    const lockOwner = `${now}:${Math.random().toString(36).slice(2)}`;
    const lockAcquired = await acquireD1Lock(env, "campaign_scheduler", lockOwner, now, 90000);
    if (lockAcquired) {
      try {
        const dueRows = await d1All(env, "SELECT * FROM campaigns WHERE status IN ('scheduled','queued','sending') AND (run_at IS NULL OR run_at<=?) AND (retry_after_at IS NULL OR retry_after_at<=?) ORDER BY COALESCE(run_at,created_at) ASC LIMIT 10", now, now);
        for (const row of (dueRows || [])) {
          const campaign = await loadAutomationCampaignMetadata(env, campaignFromD1(row));
          if (campaign && ['scheduled','queued','sending'].includes(campaign.status)) {
            await processCampaign(env, campaign);
            await recordAutomationCampaignPublication(env, campaign);
            break;
          }
        }
      } catch (error) { console.error("Campaign scheduler failed:", error?.message || error); await notifyIfKvQuota(env,error,"campaign_scheduler"); }
      finally { await releaseD1Lock(env, "campaign_scheduler", lockOwner); }
    }
    try { await processRecurringMessageSchedules(env, now); }
    catch (error) {
      console.error("Recurring message scheduler invocation failed:", error?.message || error);
      await monitorLog(env, "medium", "publishing", "recurring_scheduler_invocation_failed", error?.message || String(error));
    }
    try { await runScheduledContentDiscovery(env, now); }
    catch (error) {
      console.error("Scheduled content discovery invocation failed:", error?.message || error);
      await monitorLog(env, "medium", "content", "content_discovery_invocation_failed", error?.message || String(error));
    }
  },
  async fetch(request, env) {
    if (request.method !== "POST") {
      return new Response("H4_T3 bot is running", { status: 200 });
    }

    if (!env.BOT_TOKEN || !env.FILES_KV || !env.ADMIN_IDS) {
      return new Response("Missing Worker configuration", { status: 500 });
    }
    if (!env.WEBHOOK_SECRET) {
      await monitorLog(env, "critical", "security", "webhook_secret_missing", "Webhook secret is not configured");
      return new Response("Webhook security is not configured", { status: 503 });
    }
    if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) return new Response("Forbidden", { status: 403 });
    if (!(request.headers.get("content-type") || "").toLowerCase().includes("application/json")) return new Response("Unsupported Media Type", { status: 415 });
    const contentLength = Number(request.headers.get("content-length") || 0);
    if (contentLength > 1048576) return new Response("Payload Too Large", { status: 413 });
    try {
      const update = await request.json();

      if (update.callback_query) {
        try {
          await handleCallback(env, update.callback_query);
        } catch (error) {
          const cb = update.callback_query;
          console.error("Callback handler failed:", error?.message || error, error?.stack);
          await notifyIfKvQuota(env,error,"callback_handler");
          await monitorLog(env, "critical", classifyMonitorError(error), "callback_handler", error?.message || String(error), { operation_id: update.update_id || cb.id || null, callback_data: String(cb.data || "").slice(0,80) });
          if (cb.message?.chat?.id) await send(env, cb.message.chat.id, "تعذر تنفيذ هذا الزر بسبب خلل مؤقت. لم تُحذف بياناتك؛ افتح القائمة وحاول مرة ثانية.");
          try { await answerCallback(env, cb.id, "تعذر تنفيذ العملية. حاول مرة ثانية."); } catch {}
        }
      } else if (update.message) {
        const message = update.message;
        const isStart = typeof message.text === "string" && message.text.trim().startsWith("/start");
        try {
          await handleMessage(env, message);
        } catch (error) {
          console.error("Update handler failed:", error?.message || error, error?.stack);
          await notifyIfKvQuota(env,error,isStart ? "start_handler" : "message_handler");
          await monitorLog(env, "critical", classifyMonitorError(error), isStart ? "start_handler" : "message_handler", error?.message || String(error), { operation_id: update.update_id || message.message_id || null, message_id: message.message_id || null });
          if (message.chat?.id) {
            const fallback = await send(env, message.chat.id,
              isStart ? "تعذر فتح القائمة بسبب خلل مؤقت. حاول مرة ثانية من هنا:" : "تعذر تنفيذ طلبك بسبب خلل مؤقت. لم يُحتسب الكود كمستخدم. أعد المحاولة بعد قليل.",
              isStart ? { inline_keyboard: [[{ text: "🔄 إعادة المحاولة", callback_data: "retry_start" }]] } : undefined
            );
            if (!fallback?.ok) console.error("Message fallback delivery failed:", fallback?.description);
          }
        }
      }

      return new Response("OK", { status: 200 });
    } catch (error) {
  console.error("Worker error details:", {
    name: error?.name,
    message: error?.message,
    stack: error?.stack
  });
  return new Response("Internal error", { status: 200 });
}
  }
};