const http = require("http");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");
const { ProxyAgent, fetch: undiciFetch } = require("undici");

const HOST = process.env.HOST || "0.0.0.0";
const PORT = parseInt(process.env.PORT || "4010", 10);
const PROXY_URL = (process.env.PROXY_URL || "").trim();
const CACHE_FILE = path.join(__dirname, "posts-cache.json");

const MEMORY_TTL_MS = 120 * 1000;
const BAD_INSTANCE_COOLDOWN_MS = 10 * 60 * 1000;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX_REQ = 90;
const MAX_CANDIDATE_INSTANCES = 25;
const UPSTREAM_TIMEOUT_MS = 5000;

const VALID_SORTS = new Set(["hot", "new", "top", "rising", "controversial"]);

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

const RSS_FEED_UA = "android:retroddit:v1.0 (by /u/retroddit_bridge)";

const FALLBACK_INSTANCES = [
  "https://redlib.zanity.net",
  "https://redlib.reallyaweso.me",
  "https://redlib.thepixora.com",
  "https://redlib.perennialte.ch",
  "https://redlib.ducks.party",
  "https://redlib.pussthecat.org",
  "https://redlib.nerdvpn.de",
  "https://redlib.privacyredirect.com",
  "https://redlib.r4fo.com",
  "https://l.opnxng.com",
  "https://safereddit.com",
];

const proxyDispatcher = PROXY_URL ? new ProxyAgent(PROXY_URL) : undefined;

const responseCache = new Map();
const badInstanceUntil = new Map();
const rateLimitMap = new Map();
let dynamicInstances = [...FALLBACK_INSTANCES];

function normalizeSort(rawSort) {
  const s = String(rawSort || "hot").toLowerCase().trim();
  return VALID_SORTS.has(s) ? s : "hot";
}

function formatTimeAgoFromUtc(createdUtc) {
  const sec = Number(createdUtc);
  if (!Number.isFinite(sec) || sec <= 0) return "";
  const nowSec = Math.floor(Date.now() / 1000);
  const diff = Math.max(0, nowSec - sec);
  if (diff < 60) return `${diff}s ago`;
  const min = Math.floor(diff / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day}d ago`;
  const mo = Math.floor(day / 30);
  if (mo < 12) return `${mo}mo ago`;
  const yr = Math.floor(day / 365);
  return `${yr}y ago`;
}

function loadDiskCache() {
  try {
    if (!fs.existsSync(CACHE_FILE)) {
      return { subs: {}, posts: {} };
    }
    const raw = fs.readFileSync(CACHE_FILE, "utf8");
    const parsed = JSON.parse(raw);
    return {
      subs: parsed && typeof parsed.subs === "object" && parsed.subs ? parsed.subs : {},
      posts: parsed && typeof parsed.posts === "object" && parsed.posts ? parsed.posts : {},
    };
  } catch (err) {
    console.warn("Failed to read disk cache:", err.message);
    return { subs: {}, posts: {} };
  }
}

let diskCache = loadDiskCache();

function saveDiskCache() {
  try {
    fs.writeFileSync(CACHE_FILE, JSON.stringify(diskCache, null, 2), "utf8");
  } catch (err) {
    console.warn("Failed to save disk cache:", err.message);
  }
}

function getMemCache(key) {
  const entry = responseCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    responseCache.delete(key);
    return null;
  }
  return entry.value;
}

function setMemCache(key, value, ttlMs = MEMORY_TTL_MS) {
  responseCache.set(key, {
    value,
    expiresAt: Date.now() + ttlMs,
  });
}

function isBadInstance(baseUrl) {
  const until = badInstanceUntil.get(baseUrl) || 0;
  return Date.now() < until;
}

function markBadInstance(baseUrl, reason) {
  badInstanceUntil.set(baseUrl, Date.now() + BAD_INSTANCE_COOLDOWN_MS);
  console.warn(`[cooldown] ${baseUrl} -> ${reason}`);
}

function isRateLimited(clientKey) {
  const now = Date.now();
  const bucket = rateLimitMap.get(clientKey);
  if (!bucket || now - bucket.windowStart > RATE_LIMIT_WINDOW_MS) {
    rateLimitMap.set(clientKey, { windowStart: now, count: 1 });
    return false;
  }
  bucket.count += 1;
  return bucket.count > RATE_LIMIT_MAX_REQ;
}

function decodeHtmlEntities(str) {
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&bull;/gi, "•")
    .replace(/&#(\d+);/g, (_, code) => {
      const n = parseInt(code, 10);
      return Number.isFinite(n) ? String.fromCharCode(n) : "";
    });
}

function stripTags(html) {
  return decodeHtmlEntities(
    String(html || "")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(?:p|li|h[1-6]|div|blockquote)>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
  )
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function titleFromSlug(href, fallbackId) {
  const m = String(href || "").match(/\/comments\/[a-z0-9]+\/([^/?#]+)/i);
  if (!m || !m[1]) return `Post ${fallbackId}`;
  const words = decodeURIComponent(m[1]).replace(/[_-]+/g, " ").trim();
  if (!words) return `Post ${fallbackId}`;
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function cleanAuthorName(raw) {
  const s = stripTags(raw)
    .replace(/^\s*(?:u\/|\/u\/|user\/|\/user\/)/i, "")
    .trim();
  return s || "unknown";
}

function extractPostId(rawId, rawPermalink, rawUrl) {
  const direct = String(rawId || "").trim().replace(/[^a-zA-Z0-9]/g, "");
  if (direct) return direct;

  for (const candidate of [rawPermalink, rawUrl]) {
    const s = String(candidate || "");
    const m = s.match(/\/comments\/([a-z0-9]+)/i);
    if (m && m[1]) return m[1];
  }
  return "";
}

function looksLikeBotChallenge(text) {
  const s = String(text || "").toLowerCase();
  return (
    s.includes("just a moment") ||
    s.includes("cf-browser-verification") ||
    s.includes("captcha") ||
    s.includes("bot challenge") ||
    s.includes("enable javascript and cookies") ||
    s.includes("ddos-guard") ||
    s.includes("anubis")
  );
}

async function fetchTextWithTimeout(
  targetUrl,
  acceptHeader,
  timeoutMs = UPSTREAM_TIMEOUT_MS,
  userAgent = BROWSER_UA
) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await undiciFetch(targetUrl, {
      signal: controller.signal,
      dispatcher: proxyDispatcher,
      redirect: "follow",
      headers: {
        "User-Agent": userAgent,
        Accept: acceptHeader,
        "Accept-Language": "en-US,en;q=0.9",
      },
    });

    const text = await response.text();
    return {
      ok: response.ok,
      status: response.status,
      text,
      url: response.url || targetUrl,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function refreshInstances(force = false) {
  const cacheKey = "instances_list";
  if (!force) {
    const cached = getMemCache(cacheKey);
    if (cached) return cached;
  }

  const sources = [
    "https://raw.githubusercontent.com/redlib-org/redlib-instances/main/instances.json",
    "https://libreddit.kavin.rocks/instances.json",
  ];

  for (const src of sources) {
    try {
      const res = await fetchTextWithTimeout(src, "application/json,text/plain,*/*", 5500);
      if (!res.ok) continue;
      const data = JSON.parse(res.text);
      const list = Array.isArray(data)
        ? data
        : Array.isArray(data.instances)
        ? data.instances
        : [];

      const cleaned = [];
      for (const item of list) {
        const raw = typeof item === "string" ? item : item && (item.url || item.uri || item.link);
        if (!raw) continue;
        const normalized = String(raw).trim().replace(/\/+$/, "");
        if (/^https?:\/\//i.test(normalized) && !cleaned.includes(normalized)) {
          cleaned.push(normalized);
        }
      }

      if (cleaned.length > 0) {
        dynamicInstances = Array.from(new Set([...FALLBACK_INSTANCES, ...cleaned]));
        setMemCache(cacheKey, dynamicInstances, 15 * 60 * 1000);
        return dynamicInstances;
      }
    } catch (_) {
      // Переходим к следующему источнику списка инстансов
    }
  }

  dynamicInstances = [...FALLBACK_INSTANCES];
  setMemCache(cacheKey, dynamicInstances, 5 * 60 * 1000);
  return dynamicInstances;
}

function parseJsonPosts(jsonText, subName, limit) {
  const parsed = JSON.parse(jsonText);
  const children =
    parsed && parsed.data && Array.isArray(parsed.data.children)
      ? parsed.data.children
      : Array.isArray(parsed.posts)
      ? parsed.posts
      : [];

  const posts = [];
  for (const item of children) {
    if (posts.length >= limit) break;
    const d = item && item.data ? item.data : item;
    if (!d || !d.title) continue;
    const id = extractPostId(d.id, d.permalink, d.url) || `post_${posts.length + 1}`;
    const flair = stripTags(d.link_flair_text || d.flair || "");
    const timeAgo = stripTags(d.timeAgo || d.createdAgo || "") || formatTimeAgoFromUtc(d.created_utc);

    posts.push({
      id,
      title: String(d.title),
      author: cleanAuthorName(d.author || "unknown"),
      flair,
      timeAgo,
      score: Number(d.score || 0),
      commentsCount: Number(d.num_comments || 0),
      url: String(d.url || ""),
      permalink: String(d.permalink || `/r/${subName}/comments/${id}/`),
      selftext: String(d.selftext || "").slice(0, 400),
    });
  }
  return posts;
}

function parseRssPosts(xmlText, subName, limit) {
  const entries = [];
  const itemRegex = /<item>([\s\S]*?)<\/item>|<entry>([\s\S]*?)<\/entry>/gi;
  let match;

  while ((match = itemRegex.exec(xmlText)) !== null && entries.length < limit) {
    const block = match[1] || match[2] || "";
    const titleMatch = block.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const linkMatch = block.match(
      /<link[^>]*href=["']([^"']+)["'][^>]*>|<link[^>]*>([\s\S]*?)<\/link>/i
    );
    const authorMatch = block.match(
      /<author[^>]*>[\s\S]*?<name[^>]*>([\s\S]*?)<\/name>[\s\S]*?<\/author>|<dc:creator[^>]*>([\s\S]*?)<\/dc:creator>/i
    );
    const descMatch = block.match(
      /<description[^>]*>([\s\S]*?)<\/description>|<content[^>]*>([\s\S]*?)<\/content>/i
    );
    const catMatch = block.match(/<category[^>]*>([\s\S]*?)<\/category>/i);
    const dateMatch = block.match(/<pubDate[^>]*>([\s\S]*?)<\/pubDate>|<updated[^>]*>([\s\S]*?)<\/updated>/i);

    const rawLink = decodeHtmlEntities(stripTags(linkMatch ? linkMatch[1] || linkMatch[2] || "" : ""));
    const postId = extractPostId("", rawLink, rawLink) || `rss_${entries.length + 1}`;
    let title = stripTags(titleMatch ? titleMatch[1] : "");
    if (!title || /^https?:\/\//i.test(title)) {
      title = titleFromSlug(rawLink, postId);
    }

    const author = cleanAuthorName(authorMatch ? authorMatch[1] || authorMatch[2] || "" : "");
    const summary = stripTags(descMatch ? descMatch[1] || descMatch[2] || "" : "").slice(0, 280);
    const flair = stripTags(catMatch ? catMatch[1] : "");

    let timeAgo = "";
    if (dateMatch && dateMatch[1]) {
      const parsedMs = Date.parse(stripTags(dateMatch[1]));
      if (Number.isFinite(parsedMs)) {
        timeAgo = formatTimeAgoFromUtc(Math.floor(parsedMs / 1000));
      }
    }

    const permalinkMatch = rawLink.match(/(\/r\/[^?#]+)/i);
    const permalink = permalinkMatch ? permalinkMatch[1] : `/r/${subName}/comments/${postId}/`;

    if (title) {
      entries.push({
        id: postId,
        title,
        author,
        flair,
        timeAgo,
        score: 0,
        commentsCount: 0,
        url: rawLink,
        permalink,
        selftext: summary,
      });
    }
  }

  return entries;
}

function parseScoreText(raw) {
  const s = stripTags(raw).replace(/,/g, "").trim();
  const m = s.match(/(-?\d+(?:\.\d+)?)\s*([kKmM])?/);
  if (!m) return 0;
  let num = parseFloat(m[1]);
  if (m[2] && m[2].toLowerCase() === "k") num *= 1000;
  if (m[2] && m[2].toLowerCase() === "m") num *= 1000000;
  return Math.round(num);
}

function parseHtmlPosts(htmlText, subName, limit) {
  const posts = [];
  const seenIds = new Set();

  const postStartRegex = /<div\b([^>]*\bclass=["'][^"']*\bpost\b[^"']*["'][^>]*)>/gi;
  const starts = [];
  let m;
  while ((m = postStartRegex.exec(htmlText)) !== null) {
    const attrs = m[1] || "";
    const idAttrMatch = attrs.match(/\bid=["']([^"']+)["']/i);
    starts.push({
      index: m.index,
      endOfOpenTag: postStartRegex.lastIndex,
      divId: idAttrMatch ? idAttrMatch[1].trim() : "",
    });
  }

  for (let i = 0; i < starts.length && posts.length < limit; i += 1) {
    const cur = starts[i];
    const nextIdx = i + 1 < starts.length ? starts[i + 1].index : htmlText.length;
    const block = htmlText.slice(cur.endOfOpenTag, nextIdx);

    let titleLinkMatch = null;
    const h2Match = block.match(/<h2\b[^>]*class=["'][^"']*post_title[^"']*["'][^>]*>([\s\S]*?)<\/h2>/i);
    if (h2Match) {
      const h2Html = h2Match[1];
      const commentLinks = [
        ...h2Html.matchAll(/<a\b[^>]*href=["']([^"']*\/comments\/[a-z0-9]+\/[^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi),
      ];
      if (commentLinks.length > 0) {
        const chosen = commentLinks[commentLinks.length - 1];
        titleLinkMatch = [chosen[0], chosen[1], chosen[2]];
      }
    }

    if (!titleLinkMatch) {
      titleLinkMatch =
        block.match(/<a\b[^>]*class=["'][^"']*post_title[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i) ||
        block.match(
          /<a\b(?![^>]*class=["'][^"']*post_flair[^"']*["'])[^>]*href=["']([^"']*\/comments\/[a-z0-9]+\/[^"']*)["'][^>]*>([\s\S]*?)<\/a>/i
        );
    }

    if (!titleLinkMatch) continue;

    const rawHref = decodeHtmlEntities(titleLinkMatch[1].trim());
    const postId = extractPostId(cur.divId, rawHref, rawHref);
    if (!postId || seenIds.has(postId)) continue;

    let title = stripTags(titleLinkMatch[2]);
    if (!title || /^https?:\/\//i.test(title)) {
      title = titleFromSlug(rawHref, postId);
    }

    const flairMatch =
      block.match(/<(?:span|a|div)\b[^>]*class=["'][^"']*\bpost_flair\b[^"']*["'][^>]*>([\s\S]*?)<\/(?:span|a|div)>/i) ||
      block.match(/<(?:span|a|div)\b[^>]*class=["'][^"']*\bflair\b[^"']*["'][^>]*>([\s\S]*?)<\/(?:span|a|div)>/i);
    const flair = flairMatch ? stripTags(flairMatch[1]) : "";

    const timeMatch =
      block.match(/<time\b[^>]*>([\s\S]*?)<\/time>/i) ||
      block.match(/<(?:span|div)\b[^>]*class=["'][^"']*\b(?:post_time|created|time_ago)\b[^"']*["'][^>]*>([\s\S]*?)<\/(?:span|div)>/i);
    const timeAgo = timeMatch ? stripTags(timeMatch[1]) : "";

    const authorMatch =
      block.match(/<a\b[^>]*class=["'][^"']*\bpost_author\b[^"']*["'][^>]*>([\s\S]*?)<\/a>/i) ||
      block.match(/<a\b[^>]*href=["']\/(?:u|user)\/([^"'/?#]+)["'][^>]*>([\s\S]*?)<\/a>/i);

    let author = "unknown";
    if (authorMatch) {
      author = cleanAuthorName(authorMatch[1] || authorMatch[2] || "");
    }

    const scoreMatch = block.match(/<div\b[^>]*class=["'][^"']*\bpost_score\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
    const score = scoreMatch ? parseScoreText(scoreMatch[1]) : 0;

    const commentsMatch = block.match(/<a\b[^>]*class=["'][^"']*\bpost_comments\b[^"']*["'][^>]*>([\s\S]*?)<\/a>/i);
    const commentsCount = commentsMatch ? parseScoreText(commentsMatch[1]) : 0;

    const previewMatch = block.match(/<div\b[^>]*class=["'][^"']*\bpost_body\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
    const selftext = previewMatch ? stripTags(previewMatch[1]).slice(0, 400) : "";

    const permalink = rawHref.startsWith("/")
      ? rawHref.split("?")[0]
      : `/r/${subName}/comments/${postId}/`;

    seenIds.add(postId);
    posts.push({
      id: postId,
      title,
      author,
      flair,
      timeAgo,
      score,
      commentsCount,
      url: permalink,
      permalink,
      selftext,
    });
  }

  return posts;
}

function estimateHtmlCommentDepth(openTagAttrs, blockBefore) {
  const attrs = String(openTagAttrs || "");
  const depthAttr = attrs.match(/\bdata-depth=["']?(\d+)["']?/i);
  if (depthAttr) {
    return Math.min(8, Math.max(0, parseInt(depthAttr[1], 10) || 0));
  }

  const marginAttr = attrs.match(/margin-left\s*:\s*(\d+)(?:px|rem|em)/i);
  if (marginAttr) {
    const px = parseInt(marginAttr[1], 10) || 0;
    if (px > 0) {
      return Math.min(8, Math.max(1, Math.round(px / 16)));
    }
  }

  const nestedRepliesMatch = String(blockBefore || "").match(/<div\b[^>]*class=["'][^"']*\b(?:replies|children|comment_replies)\b[^"']*["'][^>]*>/gi);
  if (nestedRepliesMatch && nestedRepliesMatch.length > 0) {
    return Math.min(8, nestedRepliesMatch.length);
  }

  return 0;
}

function parseHtmlThread(htmlText, subName, postId) {
  const titleMatch =
    htmlText.match(/<h1\b[^>]*class=["'][^"']*\bpost_title\b[^"']*["'][^>]*>([\s\S]*?)<\/h1>/i) ||
    htmlText.match(/<h2\b[^>]*class=["'][^"']*\bpost_title\b[^"']*["'][^>]*>([\s\S]*?)<\/h2>/i) ||
    htmlText.match(/<title[^>]*>([\s\S]*?)<\/title>/i);

  let title = stripTags(titleMatch ? titleMatch[1] : "");
  title = title
    .replace(/\s*-\s*Redlib\s*$/i, "")
    .replace(/\s*:\s*r\/[a-zA-Z0-9_]+\s*$/i, "")
    .trim();
  if (!title) {
    title = `Post ${postId}`;
  }

  const authorMatch =
    htmlText.match(/<a\b[^>]*class=["'][^"']*\bpost_author\b[^"']*["'][^>]*>([\s\S]*?)<\/a>/i) ||
    htmlText.match(/<a\b[^>]*href=["']\/(?:u|user)\/([^"'/?#]+)["'][^>]*>([\s\S]*?)<\/a>/i);
  const author = authorMatch
    ? cleanAuthorName(authorMatch[1] || authorMatch[2] || "")
    : "unknown";

  const scoreMatch = htmlText.match(/<div\b[^>]*class=["'][^"']*\bpost_score\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
  const score = scoreMatch ? parseScoreText(scoreMatch[1]) : 0;

  const bodyMatch =
    htmlText.match(
      /<div\b[^>]*class=["'][^"']*\bpost_body\b[^"']*["'][^>]*>([\s\S]*?)<\/div>\s*(?:<div\b[^>]*class=["'][^"']*(?:post_footer|post_controls|comments)|<\/article>|<\/div>)/i
    ) ||
    htmlText.match(/<div\b[^>]*class=["'][^"']*\bpost_body\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
  const selftext = bodyMatch ? stripTags(bodyMatch[1]).slice(0, 4000) : "";

  const comments = [];
  const commentStartRegex = /<div\b([^>]*\bclass=["'][^"']*\bcomment\b[^"']*["'][^>]*)>/gi;
  const cStarts = [];
  let cm;
  while ((cm = commentStartRegex.exec(htmlText)) !== null) {
    cStarts.push({
      index: cm.index,
      attrs: cm[1] || "",
      endOfOpenTag: commentStartRegex.lastIndex,
    });
  }

  for (let i = 0; i < cStarts.length && comments.length < 30; i += 1) {
    const cur = cStarts[i];
    const nextIdx = i + 1 < cStarts.length ? cStarts[i + 1].index : htmlText.length;
    const cBlock = htmlText.slice(cur.endOfOpenTag, nextIdx);
    const prevSliceStart = Math.max(0, cur.index - 240);
    const blockBefore = htmlText.slice(prevSliceStart, cur.index);

    const cAuthorMatch =
      cBlock.match(/<a\b[^>]*class=["'][^"']*\bcomment_author\b[^"']*["'][^>]*>([\s\S]*?)<\/a>/i) ||
      cBlock.match(/<a\b[^>]*href=["']\/(?:u|user)\/([^"'/?#]+)["'][^>]*>([\s\S]*?)<\/a>/i);

    const cBodyMatch =
      cBlock.match(/<div\b[^>]*class=["'][^"']*\bcomment_body\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i) ||
      cBlock.match(/<div\b[^>]*class=["'][^"']*\bmd\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);

    if (!cBodyMatch) continue;
    const cBody = stripTags(cBodyMatch[1]).slice(0, 1200);
    if (!cBody) continue;

    const cAuthor = cAuthorMatch
      ? cleanAuthorName(cAuthorMatch[1] || cAuthorMatch[2] || "")
      : "unknown";
    const cScoreMatch = cBlock.match(/<span\b[^>]*class=["'][^"']*\bcomment_score\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i);
    const cScore = cScoreMatch ? parseScoreText(cScoreMatch[1]) : 0;
    const depth = estimateHtmlCommentDepth(cur.attrs, blockBefore);

    comments.push({
      id: `c_${i + 1}`,
      author: cAuthor,
      score: cScore,
      depth,
      body: cBody,
    });
  }

  return {
    post: {
      id: postId,
      title,
      author,
      score,
      selftext,
      url: `/r/${subName}/comments/${postId}/`,
    },
    comments,
  };
}

function flattenJsonComments(commentChildren, depth, out, maxCount) {
  if (!Array.isArray(commentChildren) || out.length >= maxCount) return;
  for (const c of commentChildren) {
    if (out.length >= maxCount) break;
    const cd = c && c.data ? c.data : null;
    if (!cd || !cd.body) continue;
    const resolvedDepth = Number.isFinite(Number(cd.depth)) ? Number(cd.depth) : depth;
    out.push({
      id: String(cd.id || `c_${out.length + 1}`),
      author: cleanAuthorName(cd.author || "unknown"),
      score: Number(cd.score || 0),
      depth: Math.max(0, resolvedDepth),
      body: String(cd.body).slice(0, 1200),
    });

    const repliesObj = cd.replies && typeof cd.replies === "object" ? cd.replies.data : null;
    if (repliesObj && Array.isArray(repliesObj.children)) {
      flattenJsonComments(repliesObj.children, resolvedDepth + 1, out, maxCount);
    }
  }
}

async function fetchFromInstanceChain(baseUrl, cleanSub, safeSort, safeLimit) {
  const encSub = encodeURIComponent(cleanSub);
  const encSort = encodeURIComponent(safeSort);
  const candidates = [
    {
      mode: "json",
      url: `${baseUrl}/r/${encSub}/${encSort}.json?limit=${safeLimit}`,
      accept: "application/json,*/*",
      parse: (txt) => parseJsonPosts(txt, cleanSub, safeLimit),
    },
    {
      mode: "rss",
      url: `${baseUrl}/r/${encSub}/${encSort}.rss?limit=${safeLimit}`,
      accept: "application/rss+xml,application/xml,text/xml,*/*",
      parse: (txt) => parseRssPosts(txt, cleanSub, safeLimit),
    },
    {
      mode: "html",
      url: `${baseUrl}/r/${encSub}/${encSort}`,
      accept: "text/html,application/xhtml+xml,*/*",
      parse: (txt) => parseHtmlPosts(txt, cleanSub, safeLimit),
    },
  ];

  for (const step of candidates) {
    try {
      const res = await fetchTextWithTimeout(step.url, step.accept, UPSTREAM_TIMEOUT_MS, BROWSER_UA);

      if (res.status === 403 || res.status === 418 || res.status === 429) {
        markBadInstance(baseUrl, `HTTP ${res.status}`);
        return null;
      }

      if (looksLikeBotChallenge(res.text)) {
        markBadInstance(baseUrl, "bot challenge");
        return null;
      }

      if (res.status === 404) {
        continue;
      }

      if (!res.ok) {
        console.warn(`[sub:${step.mode}] ${baseUrl} HTTP ${res.status}`);
        continue;
      }

      const posts = step.parse(res.text);
      if (posts.length > 0) {
        return { posts, mode: step.mode };
      }
    } catch (err) {
      console.warn(`[sub:${step.mode}] ${baseUrl} error: ${err.message}`);
      if (step.mode === "json" && /fetch failed|enotfound|econnrefused|etimedout/i.test(err.message)) {
        return null;
      }
    }
  }

  return null;
}

async function fetchSubreddit(subName, sort = "hot", limit = 15) {
  const cleanSub =
    String(subName || "androidafterlife")
      .replace(/^\/?r\//i, "")
      .replace(/[^a-zA-Z0-9_]/g, "") || "androidafterlife";
  const safeSort = normalizeSort(sort);
  const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 15, 1), 50);
  const cacheKey = `sub:${cleanSub.toLowerCase()}:${safeSort}:${safeLimit}`;

  const memHit = getMemCache(cacheKey);
  if (memHit) {
    return { ...memHit, cached: "memory" };
  }

  const instances = await refreshInstances(false);
  const candidates = instances.filter((inst) => !isBadInstance(inst));
  const pool = (candidates.length > 0 ? candidates : instances).slice(0, MAX_CANDIDATE_INSTANCES);

  for (const baseUrl of pool) {
    const result = await fetchFromInstanceChain(baseUrl, cleanSub, safeSort, safeLimit);
    if (result && result.posts.length > 0) {
      const payload = {
        ok: true,
        subreddit: cleanSub,
        sort: safeSort,
        source: "upstream",
        instance: baseUrl,
        mode: result.mode,
        count: result.posts.length,
        posts: result.posts,
      };
      setMemCache(cacheKey, payload);
      diskCache.subs[cacheKey] = {
        updatedAt: new Date().toISOString(),
        instance: baseUrl,
        posts: result.posts,
      };
      saveDiskCache();
      return payload;
    }
  }

  try {
    const rssUrl = `https://old.reddit.com/r/${encodeURIComponent(cleanSub)}/${encodeURIComponent(safeSort)}.rss?limit=${safeLimit}`;
    const rssRes = await fetchTextWithTimeout(
      rssUrl,
      "application/rss+xml,application/xml,text/xml,*/*",
      6500,
      RSS_FEED_UA
    );
    if (rssRes.ok && !looksLikeBotChallenge(rssRes.text)) {
      const posts = parseRssPosts(rssRes.text, cleanSub, safeLimit);
      if (posts.length > 0) {
        const payload = {
          ok: true,
          subreddit: cleanSub,
          sort: safeSort,
          source: "reddit-rss",
          instance: "https://old.reddit.com",
          mode: "rss",
          count: posts.length,
          posts,
        };
        setMemCache(cacheKey, payload);
        diskCache.subs[cacheKey] = {
          updatedAt: new Date().toISOString(),
          instance: "https://old.reddit.com",
          posts,
        };
        saveDiskCache();
        return payload;
      }
    }
  } catch (err) {
    console.warn(`[sub] rss fallback error: ${err.message}`);
  }

  const diskEntry = diskCache.subs[cacheKey] || diskCache.subs[`sub:${cleanSub.toLowerCase()}:${safeLimit}`];
  if (diskEntry && Array.isArray(diskEntry.posts) && diskEntry.posts.length > 0) {
    const posts = diskEntry.posts.slice(0, safeLimit);
    return {
      ok: true,
      subreddit: cleanSub,
      sort: safeSort,
      source: "disk-cache",
      instance: diskEntry.instance || "cache",
      mode: "cache",
      updatedAt: diskEntry.updatedAt,
      count: posts.length,
      posts,
    };
  }

  const localPosts = [
    {
      id: "fallback_1",
      title: `Retroddit offline fallback for r/${cleanSub}`,
      author: "retroddit",
      flair: "",
      timeAgo: "",
      score: 1,
      commentsCount: 0,
      url: `https://old.reddit.com/r/${cleanSub}/`,
      permalink: `/r/${cleanSub}/`,
      selftext: "Upstream Redlib/Reddit instances returned blocks or timeouts; showing local fallback.",
    },
  ];

  return {
    ok: true,
    subreddit: cleanSub,
    sort: safeSort,
    source: "local-fallback",
    instance: "local-fallback",
    mode: "fallback",
    count: localPosts.length,
    posts: localPosts,
  };
}

async function fetchPostThread(subName, postId) {
  const cleanSub =
    String(subName || "androidafterlife")
      .replace(/^\/?r\//i, "")
      .replace(/[^a-zA-Z0-9_]/g, "") || "androidafterlife";
  const cleanId = extractPostId(postId, postId, postId);
  const cacheKey = `post:${cleanSub.toLowerCase()}:${cleanId}`;

  const memHit = getMemCache(cacheKey);
  if (memHit) {
    return { ...memHit, cached: "memory" };
  }

  const instances = await refreshInstances(false);
  const candidates = instances.filter((inst) => !isBadInstance(inst));
  const pool = (candidates.length > 0 ? candidates : instances).slice(0, 15);

  for (const baseUrl of pool) {
    const jsonUrl = `${baseUrl}/r/${encodeURIComponent(cleanSub)}/comments/${encodeURIComponent(cleanId)}.json`;
    try {
      const res = await fetchTextWithTimeout(jsonUrl, "application/json,*/*", UPSTREAM_TIMEOUT_MS);
      if (res.status === 403 || res.status === 418 || res.status === 429) {
        markBadInstance(baseUrl, `HTTP ${res.status}`);
        continue;
      }
      if (!looksLikeBotChallenge(res.text) && res.ok) {
        const data = JSON.parse(res.text);
        if (Array.isArray(data) && data.length >= 1) {
          const postData =
            data[0] &&
            data[0].data &&
            Array.isArray(data[0].data.children) &&
            data[0].data.children[0] &&
            data[0].data.children[0].data
              ? data[0].data.children[0].data
              : {};

          const comments = [];
          const commentChildren =
            data[1] && data[1].data && Array.isArray(data[1].data.children)
              ? data[1].data.children
              : [];

          flattenJsonComments(commentChildren, 0, comments, 30);

          const payload = {
            ok: true,
            subreddit: cleanSub,
            id: cleanId,
            source: "upstream",
            mode: "json",
            instance: baseUrl,
            post: {
              id: String(postData.id || cleanId),
              title: String(postData.title || `Post ${cleanId}`),
              author: cleanAuthorName(postData.author || "unknown"),
              score: Number(postData.score || 0),
              selftext: String(postData.selftext || ""),
              url: String(postData.url || ""),
            },
            comments,
          };

          setMemCache(cacheKey, payload);
          diskCache.posts[cacheKey] = { updatedAt: new Date().toISOString(), payload };
          saveDiskCache();
          return payload;
        }
      }
    } catch (_) {
      // Переходим к HTML этого же инстанса
    }

    const htmlUrl = `${baseUrl}/r/${encodeURIComponent(cleanSub)}/comments/${encodeURIComponent(cleanId)}/`;
    try {
      const htmlRes = await fetchTextWithTimeout(
        htmlUrl,
        "text/html,application/xhtml+xml,*/*",
        UPSTREAM_TIMEOUT_MS
      );
      if (htmlRes.status === 403 || htmlRes.status === 418 || htmlRes.status === 429) {
        markBadInstance(baseUrl, `HTTP ${htmlRes.status}`);
        continue;
      }
      if (htmlRes.ok && !looksLikeBotChallenge(htmlRes.text)) {
        const parsedThread = parseHtmlThread(htmlRes.text, cleanSub, cleanId);
        if (parsedThread && parsedThread.post && parsedThread.post.title) {
          const payload = {
            ok: true,
            subreddit: cleanSub,
            id: cleanId,
            source: "upstream",
            mode: "html",
            instance: baseUrl,
            post: parsedThread.post,
            comments: parsedThread.comments,
          };

          setMemCache(cacheKey, payload);
          diskCache.posts[cacheKey] = { updatedAt: new Date().toISOString(), payload };
          saveDiskCache();
          return payload;
        }
      }
    } catch (_) {
      // Пробуем следующий инстанс
    }
  }

  if (diskCache.posts[cacheKey] && diskCache.posts[cacheKey].payload) {
    return {
      ...diskCache.posts[cacheKey].payload,
      source: "disk-cache",
      updatedAt: diskCache.posts[cacheKey].updatedAt,
    };
  }

  return {
    ok: true,
    subreddit: cleanSub,
    id: cleanId,
    source: "local-fallback",
    mode: "fallback",
    post: {
      id: cleanId,
      title: `Thread ${cleanId} (offline fallback)`,
      author: "retroddit",
      score: 0,
      selftext: "Thread content is unavailable from upstream right now.",
      url: "",
    },
    comments: [],
  };
}

function sendJson(res, statusCode, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body, "utf8"),
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const clientIp =
    (req.headers["x-forwarded-for"] && String(req.headers["x-forwarded-for"]).split(",")[0].trim()) ||
    req.socket.remoteAddress ||
    "unknown";

  if (isRateLimited(clientIp)) {
    sendJson(res, 429, { ok: false, error: "Too many requests" });
    return;
  }

  try {
    const parsedUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = parsedUrl.pathname;

    if (pathname === "/health" || pathname === "/api/health") {
      sendJson(res, 200, {
        ok: true,
        service: "retroddit-bridge",
        proxyConfigured: Boolean(PROXY_URL),
        instancesCount: dynamicInstances.length,
        uptimeSec: Math.floor(process.uptime()),
      });
      return;
    }

    if (pathname === "/api/instances") {
      const force = parsedUrl.searchParams.get("refresh") === "1";
      const list = await refreshInstances(force);
      sendJson(res, 200, {
        ok: true,
        count: list.length,
        instances: list,
      });
      return;
    }

    if (pathname === "/api/sub") {
      const name = parsedUrl.searchParams.get("name") || "androidafterlife";
      const sort = parsedUrl.searchParams.get("sort") || "hot";
      const limit = parsedUrl.searchParams.get("limit") || "15";
      const data = await fetchSubreddit(name, sort, limit);
      sendJson(res, 200, data);
      return;
    }

    if (pathname === "/api/post") {
      const sub = parsedUrl.searchParams.get("sub") || "androidafterlife";
      const rawId = parsedUrl.searchParams.get("id") || "";
      const rawPermalink = parsedUrl.searchParams.get("permalink") || "";
      const rawUrl = parsedUrl.searchParams.get("url") || "";
      const resolvedId = extractPostId(rawId, rawPermalink, rawUrl);

      if (!resolvedId) {
        console.warn(`[post] 400 missing id for query: ${req.url}`);
        sendJson(res, 400, { ok: false, error: "Missing id parameter" });
        return;
      }

      const data = await fetchPostThread(sub, resolvedId);
      sendJson(res, 200, data);
      return;
    }

    sendJson(res, 404, {
      ok: false,
      error: "Not found",
      endpoints: [
        "/health",
        "/api/instances",
        "/api/sub?name=androidafterlife&sort=hot&limit=15",
        "/api/post?sub=...&id=...",
      ],
    });
  } catch (err) {
    console.error("Unhandled request error:", err.message);
    sendJson(res, 500, { ok: false, error: "Internal server error" });
  }
});

let isShuttingDown = false;

async function shutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;

  console.log(`\nReceived ${signal}, closing server...`);

  const forceExitTimer = setTimeout(() => {
    console.warn("Forcing exit after shutdown timeout");
    process.exit(1);
  }, 5000);
  forceExitTimer.unref();

  try {
    await new Promise((resolve) => {
      server.close(() => resolve());
    });

    if (proxyDispatcher) {
      await proxyDispatcher.close();
    }

    clearTimeout(forceExitTimer);
    console.log("Shutdown complete.");
    process.exit(0);
  } catch (err) {
    clearTimeout(forceExitTimer);
    console.error("Error during shutdown:", err.message);
    process.exit(1);
  }
}

process.on("SIGINT", () => {
  void shutdown("SIGINT");
});

process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});

server.listen(PORT, HOST, () => {
  const proxyInfo = PROXY_URL ? ` via proxy ${PROXY_URL}` : " (direct connection)";
  console.log(`Retroddit bridge listening on http://${HOST}:${PORT}${proxyInfo}`);
  void refreshInstances(false);
});
