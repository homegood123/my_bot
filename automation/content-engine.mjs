const DEFAULT_ALLOWED_HOSTS = Object.freeze(["pubgmobile.com"]);
const MAX_TITLE = 240;
const MAX_SUMMARY = 4000;

export const DEFAULT_SOURCES = Object.freeze([
  { name: "PUBG MOBILE official announcements", type: "html", url: "https://www.pubgmobile.com/en-US/home.shtml" }
]);

function cleanText(value) {
  return decodeEntities(String(value || "")
    .replace(/<!\[CDATA\[|\]\]>/g, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .replace(/\s+([.,!?،؛:])/g, "$1")
    .trim();
}

function decodeEntities(value) {
  return String(value)
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([\da-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

export function isAllowedSourceUrl(value, allowedHosts = DEFAULT_ALLOWED_HOSTS) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return false;
    const host = url.hostname.toLowerCase();
    return allowedHosts.some(domain => host === domain || host.endsWith("." + domain));
  } catch {
    return false;
  }
}

function absoluteAllowedUrl(value, baseUrl, allowedHosts) {
  try {
    const url = new URL(value, baseUrl);
    return isAllowedSourceUrl(url.href, allowedHosts) ? url.href : null;
  } catch {
    return null;
  }
}

function readTag(block, tagNames) {
  for (const tag of tagNames) {
    const re = new RegExp("<" + tag + "(?:\\s[^>]*)?>([\\s\\S]*?)<\\/" + tag + "\\s*>", "i");
    const match = block.match(re);
    if (match) return cleanText(match[1]);
  }
  return "";
}

function readFeedLink(block, isAtom, baseUrl, allowedHosts) {
  if (isAtom) {
    const match = block.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*>/i);
    return match ? absoluteAllowedUrl(decodeEntities(match[1]), baseUrl, allowedHosts) : null;
  }
  const raw = readTag(block, ["link"]);
  return raw ? absoluteAllowedUrl(raw, baseUrl, allowedHosts) : null;
}

export function parseFeedEntries(xml, feedUrl, options = {}) {
  const allowedHosts = options.allowedHosts || DEFAULT_ALLOWED_HOSTS;
  if (!isAllowedSourceUrl(feedUrl, allowedHosts)) throw new TypeError("Feed URL is not on the source allowlist");
  const maxItems = Math.max(1, Math.min(100, Number(options.maxItems || 30)));
  const isAtom = /<feed\b/i.test(xml);
  const tag = isAtom ? "entry" : "item";
  const blocks = String(xml).match(new RegExp("<" + tag + "\\b[^>]*>[\\s\\S]*?<\\/" + tag + "\\s*>", "gi")) || [];
  const entries = [];
  for (const block of blocks) {
    const title = readTag(block, ["title"]).slice(0, MAX_TITLE);
    const summary = readTag(block, ["description", "summary", "content"]).slice(0, MAX_SUMMARY);
    const url = readFeedLink(block, isAtom, feedUrl, allowedHosts);
    const publishedAt = readTag(block, ["pubDate", "published", "updated"]);
    if (!title || !url) continue;
    entries.push({ title, summary, url, publishedAt, sourceUrl: feedUrl });
    if (entries.length >= maxItems) break;
  }
  return entries;
}

export function parseOfficialAnnouncementLinks(html, pageUrl, options = {}) {
  const allowedHosts = options.allowedHosts || DEFAULT_ALLOWED_HOSTS;
  if (!isAllowedSourceUrl(pageUrl, allowedHosts)) throw new TypeError("Index URL is not on the source allowlist");
  const maxItems = Math.max(1, Math.min(100, Number(options.maxItems || 30)));
  const found = new Map();
  const anchors = String(html).match(/<a\b[^>]*>[\s\S]*?<\/a\s*>/gi) || [];
  for (const anchor of anchors) {
    const href = anchor.match(/href=["']([^"']+)["']/i)?.[1];
    const url = href ? absoluteAllowedUrl(decodeEntities(href), pageUrl, allowedHosts) : null;
    const title = cleanText(anchor).slice(0, MAX_TITLE);
    if (!url || title.length < 8) continue;
    if (!/(announcement|update|version|event|patch|إعلان|تحديث)/i.test(title + " " + url)) continue;
    if (!found.has(url)) found.set(url, { title, summary: "", url, publishedAt: "", sourceUrl: pageUrl });
    if (found.size >= maxItems) break;
  }
  return [...found.values()];
}

function makeDedupeKey(item) {
  const normalizedUrl = String(item.url || "").split("#")[0].replace(/\/$/, "").toLowerCase();
  if (normalizedUrl) return normalizedUrl;
  return String(item.title || "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

export async function collectIdeas({
  sources = DEFAULT_SOURCES,
  fetchImpl = fetch,
  maxItemsPerSource = 30,
  allowedHosts = DEFAULT_ALLOWED_HOSTS
}) {
  if (!Array.isArray(sources) || !sources.length) return { ideas: [], errors: [] };
  const ideas = [];
  const errors = [];
  const seen = new Set();

  for (const source of sources) {
    if (!source?.url || !isAllowedSourceUrl(source.url, allowedHosts)) {
      errors.push({ source: source?.name || "unknown", error: "Source URL is not on the allowlist" });
      continue;
    }
    try {
      const response = await fetchImpl(source.url, {
        method: "GET",
        redirect: "manual",
        headers: { accept: "application/rss+xml, application/atom+xml, text/xml, text/html;q=0.9" }
      });
      if (!response.ok) throw new Error("Source returned HTTP " + response.status);
      const body = await response.text();
      const parsed = source.type === "html"
        ? parseOfficialAnnouncementLinks(body, source.url, { maxItems: maxItemsPerSource, allowedHosts })
        : parseFeedEntries(body, source.url, { maxItems: maxItemsPerSource, allowedHosts });
      for (const item of parsed) {
        const key = makeDedupeKey(item);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        ideas.push({
          ...item,
          idempotencyKey: key,
          sourceName: String(source.name || new URL(source.url).hostname),
          discoveredAt: Date.now(),
          verificationStatus: "needs_review",
          status: "new"
        });
      }
    } catch (error) {
      errors.push({ source: source.name || source.url, error: String(error?.message || error).slice(0, 300) });
    }
  }
  return { ideas, errors };
}

export function buildBilingualPrompt(idea, options = {}) {
  if (!idea || !String(idea.title || "").trim() || !String(idea.url || "").trim()) {
    throw new TypeError("An idea with a title and source URL is required");
  }
  const brand = String(options.brandName || "H4_T3").slice(0, 60);
  const factualSummary = String(idea.summary || "").slice(0, MAX_SUMMARY);
  return [
    "You are an experienced gaming community editor, not a generic marketing copywriter.",
    "Create two independently written social posts from the supplied PUBG MOBILE source.",
    "Return valid JSON only with this exact shape:",
    '{"ar":{"title":"...","body":"...","hashtags":["..."]},"en":{"title":"...","body":"...","hashtags":["..."]},"editor_note":"..."}',
    "",
    "EDITORIAL RULES:",
    "- Arabic must sound like a real Iraqi PUBG player/editor: natural, clear Iraqi dialect, not forced slang and not formal press-release Arabic. Use local wording sparingly; never imitate a stereotype or stuff the post with slang.",
    "- Prioritize player interests when supported by the source: update details, events, maps, modes, legitimate rewards, performance/settings tips, rank progress, squad play, and useful community discussion. Mention Iraq/region timing only when the source confirms it.",
    "- Never use fake free-UC claims, fake giveaways, or clickbait promises to attract Iraqi players.",
    "- English must be written naturally for international PUBG MOBILE players. Do not translate the Arabic version word-for-word.",
    "- Avoid AI-sounding openings, generic hype, fake urgency, repeated hooks, filler, and phrases such as 'استعدوا' or 'لا تفوتوا الفرصة' unless genuinely justified.",
    "- Use punctuation only where a person would naturally use it. No decorative separators, excessive exclamation marks, or emoji strings. Use zero or one relevant emoji at most; zero is preferred.",
    "- Vary the structure and opening. Lead with the actual player-relevant change, not a canned introduction.",
    "- Be useful to players: explain what changed, who it affects, timing, and what they should check next when those facts are provided.",
    "- Never invent dates, rewards, features, availability, region support, gameplay effects, or official confirmation.",
    "- Clearly label leaks, rumours, and speculation. If the source does not establish a fact, say that it needs confirmation or omit the claim.",
    "- Do not imply H4_T3 is affiliated with or endorsed by PUBG MOBILE.",
    "- Hashtags: 2 to 5 relevant tags per language, no generic hashtag stuffing.",
    "- Keep each post concise and suitable for a Telegram post or short-video caption.",
    "- editor_note must list any missing facts or verification needed before publication.",
    "",
    "BRAND: " + brand,
    "SOURCE TITLE: " + String(idea.title).slice(0, MAX_TITLE),
    "SOURCE SUMMARY: " + factualSummary,
    "SOURCE URL: " + String(idea.url).slice(0, 1000),
    "SOURCE TYPE: " + String(idea.sourceName || "PUBG MOBILE official source"),
    "",
    "Do not copy long passages from the source. Summarize facts in original wording."
  ].join("\n");
}

function parseModelJson(output) {
  if (output && typeof output === "object") return output;
  const raw = String(output || "").trim().replace(/^\uFEFF/, "");
  const unfenced = raw.replace(/^\x60{3}(?:json)?\s*/i, "").replace(/\s*\x60{3}$/, "");
  try {
    return JSON.parse(unfenced);
  } catch {
    const start = unfenced.indexOf("{");
    const end = unfenced.lastIndexOf("}");
    if (start < 0 || end <= start) throw new Error("Generator did not return valid JSON");
    return JSON.parse(unfenced.slice(start, end + 1));
  }
}

function validateLocaleDraft(value, locale) {
  if (!value || typeof value !== "object") throw new Error("Missing " + locale + " draft");
  const title = String(value.title || "").trim();
  const body = String(value.body || "").trim();
  const hashtags = Array.isArray(value.hashtags) ? value.hashtags.map(x => String(x).trim()).filter(Boolean).slice(0, 5) : [];
  if (!title || !body) throw new Error("The " + locale + " draft needs a title and body");
  if (title.length > 240 || body.length > 3000) throw new Error("The " + locale + " draft is too long");
  return { title, body, hashtags };
}

export async function generateBilingualDraft(idea, generateText, options = {}) {
  if (typeof generateText !== "function") throw new TypeError("A text-generation provider is required");
  const prompt = buildBilingualPrompt(idea, options);
  const raw = await generateText(prompt, { temperature: 0.65, responseFormat: "json" });
  const parsed = parseModelJson(raw);
  return {
    ideaId: idea.id || null,
    source: { name: idea.sourceName || null, url: idea.url },
    ar: validateLocaleDraft(parsed.ar, "ar"),
    en: validateLocaleDraft(parsed.en, "en"),
    editorNote: String(parsed.editor_note || "").trim().slice(0, 1000),
    status: "draft",
    approvalRequired: true,
    approvedBy: null,
    approvedAt: null,
    createdAt: Date.now()
  };
}

export function approveDraft(draft, reviewerId, now = Date.now()) {
  if (!draft || draft.status !== "draft") throw new Error("Only draft content can be approved");
  if (reviewerId === undefined || reviewerId === null || String(reviewerId).trim() === "") {
    throw new TypeError("A reviewer ID is required");
  }
  return { ...draft, status: "approved", approvalRequired: true, approvedBy: String(reviewerId), approvedAt: now };
}

export function rejectDraft(draft, reviewerId, reason = "", now = Date.now()) {
  if (!draft || draft.status !== "draft") throw new Error("Only draft content can be rejected");
  if (reviewerId === undefined || reviewerId === null || String(reviewerId).trim() === "") {
    throw new TypeError("A reviewer ID is required");
  }
  return {
    ...draft,
    status: "rejected",
    rejectedBy: String(reviewerId),
    rejectedAt: now,
    rejectionReason: String(reason).slice(0, 500)
  };
}
