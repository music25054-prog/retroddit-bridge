const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");

const PORT = process.env.PORT || 4010;
const CACHE_FILE = path.join(__dirname, "posts-cache.json");
const INSTANCES_TTL_OK_MS = 15 * 60 * 1000;
const INSTANCES_TTL_ERR_MS = 5 * 60 * 1000;
const BAD_INSTANCE_COOLDOWN_MS = 10 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 12000;

const FALLBACK_INSTANCES = [
  "https://redlib.catsarch.com",
  "https://redlib.perennialte.ch",
  "https://redlib.ducks.party",
  "https://safereddit.com"
];

const INSTANCE_SOURCES = [
  "https://raw.githubusercontent.com/redlib-org/redlib-instances/main/instances.json",
  "https://libreddit.kavin.rocks/instances.json"
];

const VALID_SORTS = new Set(["hot", "new", "top", "rising", "controversial"]);

let cachedInstances = [...FALLBACK_INSTANCES];
let instancesFetchedAt = 0;
let instancesLastOk = false;
const badInstanceUntil = new Map();

const memoryCache = new Map();
let diskCache = loadDiskCache();

function loadDiskCache() {
  try {
    if (fs.existsSync(CACHE_FILE)) {
      const raw = fs.readFileSync(CACHE_FILE, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        return parsed;
      }
    }
  } catch (_) {
  }
  return {};
}

function saveDiskCache() {
  try {
    fs.writeFileSync(CACHE_FILE, JSON.stringify(diskCache, null, 2), "utf8");
  } catch (_) {
  }
}

function normalizeUrl(raw) {
  if (!raw || typeof raw !== "string") return "";
  let s = raw.trim();
  if (!/^https?:\/\//i.test(s)) {
    s = "https://" + s;
  }
  return s.replace(/\/+$/, "");
}

function decodeHtml(str) {
  if (!str || typeof str !== "string") return "";
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code) || 32))
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function formatTimeAgo(utcSeconds) {
  if (!utcSeconds || Number.isNaN(Number(utcSeconds))) return "";
  const nowSec = Math.floor(Date.now() / 1000);
  const diff = Math.max(0, nowSec - Number(utcSeconds));
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

function parseCompactNumber(raw) {
  if (!raw) return 0;
  const cleaned = String(raw)
    .replace(/,/g, "")
    .replace(/\b(points?|score|karma|comments?)\b/gi, "")
    .trim();
  if (!cleaned || cleaned === "•" || cleaned === "-") return 0;

  const m = cleaned.match(/^(-?\d+(?:\.\d+)?)\s*([kKmM])?$/);
  if (!m) {
    const fallbackNum = parseInt(cleaned.replace(/[^\d-]/g, ""), 10);
    return Number.isNaN(fallbackNum) ? 0 : fallbackNum;
  }

  const num = parseFloat(m[1]);
  const suffix = (m[2] || "").toLowerCase();
  if (suffix === "m") return Math.round(num * 1000000);
  if (suffix === "k") return Math.round(num * 1000);
  return Math.round(num);
}

function extractBalancedBlocks(html, openTagRegex, tagName = "div") {
  const blocks = [];
  const openRe = new RegExp(
    openTagRegex.source,
    openTagRegex.flags.includes("g") ? openTagRegex.flags : openTagRegex.flags + "g"
  );
  const tokenRe = new RegExp(`<\\/?${tagName}\\b[^>]*>`, "gi");

  let match;
  while ((match = openRe.exec(html)) !== null) {
    const startIdx = match.index;
    tokenRe.lastIndex = startIdx;
    let depth = 0;
    let endIdx = -1;
    let tok;

    while ((tok = tokenRe.exec(html)) !== null) {
      const fullTok = tok[0];
      const isClosing = /^<\//.test(fullTok);
      const isSelfClosing = /\/>$/.test(fullTok);

      if (!isClosing && !isSelfClosing) {
        depth += 1;
      } else if (isClosing) {
        depth -= 1;
        if (depth <= 0) {
          endIdx = tokenRe.lastIndex;
          break;
        }
      }
    }

    if (endIdx > startIdx) {
      blocks.push({
        html: html.slice(startIdx, endIdx),
        start: startIdx,
        end: endIdx
      });
      openRe.lastIndex = endIdx;
    }
  }

  return blocks;
}

function extractFirstMatchText(block, patterns) {
  for (const re of patterns) {
    const m = block.match(re);
    if (m && m[1]) {
      const txt = decodeHtml(m[1]);
      if (txt) return txt;
    }
  }
  return "";
}

function extractTimeAgoFromBlock(block) {
  const direct = extractFirstMatchText(block, [
    /<time\b[^>]*>([\s\S]*?)<\/time>/i,
    /<[^>]*class="[^"]*\b(?:post[_-]?time|post[_-]?age|timestamp|age|created)\b[^"]*"[^>]*>([\s\S]*?)<\/[^>]+>/i,
    /<a\b[^>]*href="[^"]*\/comments\/[^"]*"[^>]*title="([^"]+)"/i,
    /<span\b[^>]*title="(\d+\s+(?:second|minute|hour|day|week|month|year)s?\s+ago)"/i
  ]);
  if (direct) {
    const relMatch = direct.match(/\b(\d+\s*[smhdwy]|1\s*mo|\d+\s*mo|\d+\s+(?:sec|secs|second|seconds|min|mins|minute|minutes|hr|hrs|hour|hours|day|days|wk|wks|week|weeks|mo|mos|month|months|yr|yrs|year|years)\s+ago)\b/i);
    if (relMatch) return relMatch[1].trim();
    return direct;
  }

  const plain = decodeHtml(block);
  const relInText = plain.match(/\b(\d+\s+(?:sec|secs|second|seconds|min|mins|minute|minutes|hr|hrs|hour|hours|day|days|wk|wks|week|weeks|mo|mos|month|months|yr|yrs|year|years)\s+ago)\b/i);
  if (relInText) return relInText[1].trim();

  const compactRel = plain.match(/\b(\d+[smhdw])\b(?=\s*(?:\||·|•|comments?|points?|score|share|$))/i);
  return compactRel ? compactRel[1].trim() : "";
}

function httpGetText(targetUrl, timeoutMs = REQUEST_TIMEOUT_MS, redirectsLeft = 4) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch (err) {
      reject(err);
      return;
    }

    const client = parsed.protocol === "https:" ? https : http;
    const req = client.get(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        headers: {
          "User-Agent": "Retroddit-Bridge/1.0",
          "Accept": "application/json, application/rss+xml, application/xml, text/html, */*"
        }
      },
      (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location && redirectsLeft > 0) {
          res.resume();
          const nextUrl = new URL(res.headers.location, targetUrl).toString();
          httpGetText(nextUrl, timeoutMs, redirectsLeft - 1).then(resolve, reject);
          return;
        }

        if (status < 200 || status >= 300) {
          res.resume();
          reject(new Error(`HTTP ${status} from ${parsed.hostname}`));
          return;
        }

        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          resolve(Buffer.concat(chunks).toString("utf8"));
        });
      }
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Timeout after ${timeoutMs}ms (${parsed.hostname})`));
    });
    req.on("error", reject);
  });
}

function extractUrlsFromInstancesPayload(rawText) {
  const found = [];
  const addCandidate = (val) => {
    if (!val || typeof val !== "string") return;
    const cleaned = normalizeUrl(val);
    if (/^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(cleaned) && !found.includes(cleaned)) {
      found.push(cleaned);
    }
  };

  try {
    const json = JSON.parse(rawText);
    if (Array.isArray(json)) {
      for (const item of json) {
        if (typeof item === "string") addCandidate(item);
        else if (item && typeof item === "object") addCandidate(item.url || item.uri || item.instance);
      }
    } else if (json && typeof json === "object") {
      for (const key of Object.keys(json)) {
        const val = json[key];
        if (typeof val === "string") {
          if (/^https?:\/\//i.test(key)) addCandidate(key);
          if (/^https?:\/\//i.test(val)) addCandidate(val);
        } else if (val && typeof val === "object") {
          addCandidate(key);
          addCandidate(val.url || val.uri);
        }
      }
    }
  } catch (_) {
    const matches = rawText.match(/https?:\/\/[^\s"'<>]+/gi) || [];
    for (const m of matches) {
      addCandidate(m);
    }
  }
  return found;
}

async function refreshInstances(force = false) {
  const now = Date.now();
  const ttl = instancesLastOk ? INSTANCES_TTL_OK_MS : INSTANCES_TTL_ERR_MS;
  if (!force && instancesFetchedAt > 0 && now - instancesFetchedAt < ttl) {
    return cachedInstances;
  }

  const merged = [];
  const pushUnique = (u) => {
    const norm = normalizeUrl(u);
    if (norm && !merged.includes(norm)) merged.push(norm);
  };

  let anySuccess = false;
  for (const src of INSTANCE_SOURCES) {
    try {
      const txt = await httpGetText(src, 7000);
      const urls = extractUrlsFromInstancesPayload(txt);
      console.log(`[instances] source=${src} -> found=${urls.length}`);
      if (urls.length > 0) {
        anySuccess = true;
        for (const u of urls) pushUnique(u);
      }
    } catch (err) {
      const reason = err && err.message ? err.message : String(err);
      console.log(`[instances] source=${src} -> failed (${reason})`);
    }
  }

  const beforeFallback = merged.length;
  for (const fb of FALLBACK_INSTANCES) {
    pushUnique(fb);
  }
  const addedFallback = merged.length - beforeFallback;

  cachedInstances = merged;
  instancesFetchedAt = now;
  instancesLastOk = anySuccess;
  console.log(`[instances] total=${cachedInstances.length} (anySuccess=${anySuccess}, addedFallback=${addedFallback})`);
  return cachedInstances;
}
  const merged = [];
  const pushUnique = (u) => {
    const norm = normalizeUrl(u);
    if (norm && !merged.includes(norm)) merged.push(norm);
  };

  let anySuccess = false;
  for (const src of INSTANCE_SOURCES) {
    try {
      const txt = await httpGetText(src, 7000);
      const urls = extractUrlsFromInstancesPayload(txt);
      if (urls.length > 0) {
        anySuccess = true;
        for (const u of urls) pushUnique(u);
      }
    } catch (_) {
    }
  }

  for (const fb of FALLBACK_INSTANCES) {
    pushUnique(fb);
  }

  cachedInstances = merged;
  instancesFetchedAt = now;
  instancesLastOk = anySuccess;
  return cachedInstances;
}

function getActiveInstances() {
  const now = Date.now();
  const healthy = [];
  const coolingDown = [];

  for (const inst of cachedInstances) {
    const until = badInstanceUntil.get(inst) || 0;
    if (until > now) {
      coolingDown.push(inst);
    } else {
      healthy.push(inst);
    }
  }

  return healthy.length > 0 ? [...healthy, ...coolingDown] : [...cachedInstances];
}

function markInstanceBad(inst) {
  badInstanceUntil.set(inst, Date.now() + BAD_INSTANCE_COOLDOWN_MS);
}

function normalizePost(raw, fallbackSub) {
  const d = raw && raw.data ? raw.data : raw || {};
  const id = String(d.id || d.name || "").replace(/^t3_/, "");
  const subreddit = String(d.subreddit || fallbackSub || "popular").replace(/^r\//i, "");
  const author = String(d.author || "anon");
  const title = decodeHtml(String(d.title || "(no title)"));
  const flair = decodeHtml(String(d.link_flair_text || d.flair || ""));
  const createdSec = d.created_utc || d.created || 0;
  const timeAgo = String(d.timeAgo || d.createdAgo || formatTimeAgo(createdSec) || "");
  const selftext = String(d.selftext || "");
  const url = String(d.url || "");
  const score = Number(d.score != null ? d.score : (d.ups != null ? d.ups : 0)) || 0;
  const commentsCount = Number(d.num_comments != null ? d.num_comments : (d.commentsCount != null ? d.commentsCount : 0)) || 0;
  const permalink = String(d.permalink || (id ? `/r/${subreddit}/comments/${id}/` : ""));

  return {
    id,
    title,
    author,
    subreddit,
    flair,
    timeAgo,
    selftext,
    url,
    score,
    commentsCount,
    permalink
  };
}

function parseJsonListing(rawJson, sub, limit) {
  const data = JSON.parse(rawJson);
  const listing = data && data.data ? data.data : data;
  const children = listing && Array.isArray(listing.children)
    ? listing.children
    : (Array.isArray(data && data.posts) ? data.posts : []);

  const posts = [];
  for (const child of children) {
    if (posts.length >= limit) break;
    const item = normalizePost(child, sub);
    if (item.title) posts.push(item);
  }

  let after = listing && typeof listing.after === "string" && listing.after.trim()
    ? listing.after.trim()
    : (typeof data.after === "string" && data.after.trim() ? data.after.trim() : null);

  if (!after && posts.length > 0) {
    const lastId = posts[posts.length - 1].id;
    if (lastId) after = `t3_${lastId}`;
  }

  return { posts, after };
}

function parseRssFeed(xmlText, sub, limit) {
  const items = [];
  const itemRegex = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let match;
  while ((match = itemRegex.exec(xmlText)) !== null && items.length < limit) {
    const block = match[1];
    const titleMatch = block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
    const linkMatch = block.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i);
    const authorMatch = block.match(/<(?:dc:creator|author)\b[^>]*>([\s\S]*?)<\/(?:dc:creator|author)>/i);
    const pubDateMatch = block.match(/<pubDate\b[^>]*>([\s\S]*?)<\/pubDate>/i);
    const descMatch = block.match(/<description\b[^>]*>([\s\S]*?)<\/description>/i);

    const title = decodeHtml(titleMatch ? titleMatch[1] : "(no title)");
    const link = decodeHtml(linkMatch ? linkMatch[1] : "");
    const author = decodeHtml(authorMatch ? authorMatch[1] : "anon");
    const desc = decodeHtml(descMatch ? descMatch[1] : "");

    let timeAgo = "";
    if (pubDateMatch && pubDateMatch[1]) {
      const ts = Date.parse(pubDateMatch[1].trim());
      if (!Number.isNaN(ts)) {
        timeAgo = formatTimeAgo(Math.floor(ts / 1000));
      }
    }

    const idMatch = link.match(/\/comments\/([a-z0-9]+)\//i);
    const id = idMatch ? idMatch[1] : "";
    let permalink = "";
    try {
      permalink = link ? new URL(link).pathname : "";
    } catch (_) {
      permalink = link;
    }

    items.push({
      id,
      title,
      author,
      subreddit: sub,
      flair: "",
      timeAgo,
      selftext: desc,
      url: link,
      score: 0,
      commentsCount: 0,
      permalink
    });
  }

  const after = items.length > 0 && items[items.length - 1].id
    ? `t3_${items[items.length - 1].id}`
    : null;

  return { posts: items, after };
}

function parseHtmlPosts(htmlText, sub, limit) {
  const posts = [];
  const rawBlocks = extractBalancedBlocks(
    htmlText,
    /<div\b[^>]*class="[^"]*\b(?:post|submission|thing)\b[^"]*"[^>]*>/i,
    "div"
  );

  const candidates = rawBlocks.length > 0
    ? rawBlocks
    : extractBalancedBlocks(htmlText, /<article\b[^>]*>/i, "article");

  for (const entry of candidates) {
    if (posts.length >= limit) break;
    const block = entry.html;

    const titleLinkMatch =
      block.match(/<a\b[^>]*class="[^"]*\b(?:post[_-]?title|title|entry-title)\b[^"]*"[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/i)
      || block.match(/<a\b[^>]*href="([^"]*\/comments\/[^"]*)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!titleLinkMatch) continue;

    const href = decodeHtml(titleLinkMatch[1]);
    const title = decodeHtml(titleLinkMatch[2]);
    if (!title) continue;

    const idMatch = href.match(/\/comments\/([a-z0-9]+)\//i);
    const id = idMatch ? idMatch[1] : "";

    let author = extractFirstMatchText(block, [
      /<a\b[^>]*class="[^"]*\b(?:post[_-]?author|author)\b[^"]*"[^>]*>([\s\S]*?)<\/a>/i,
      /<span\b[^>]*class="[^"]*\b(?:post[_-]?author|author)\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i,
      /href="[^"]*\/u(?:ser)?\/([^"/?#]+)/i,
      /\bu\/([A-Za-z0-9_-]{2,24})\b/
    ]).replace(/^u\//i, "");
    if (!author) author = "anon";

    const scoreText = extractFirstMatchText(block, [
      /<[^>]*class="[^"]*\b(?:post[_-]?score|score|unvoted|likes)\b[^"]*"[^>]*>([\s\S]*?)<\/[^>]+>/i,
      /data-score="([^"]+)"/i
    ]);
    const score = parseCompactNumber(scoreText);

    const flair = extractFirstMatchText(block, [
      /<[^>]*class="[^"]*\b(?:post[_-]?flair|linkflairlabel|flair)\b[^"]*"[^>]*>([\s\S]*?)<\/[^>]+>/i
    ]);

    const timeAgo = extractTimeAgoFromBlock(block);

    const commentsText = extractFirstMatchText(block, [
      /<a\b[^>]*class="[^"]*\b(?:post[_-]?comments|comments|bylink)\b[^"]*"[^>]*>([\s\S]*?)<\/a>/i,
      /(\d[\d.,kKmM]*\s+comments?)/i
    ]);
    const commentsCount = parseCompactNumber(commentsText);

    const selftext = extractFirstMatchText(block, [
      /<div\b[^>]*class="[^"]*\b(?:post[_-]?body|post[_-]?selftext|selftext|md|usertext-body)\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i
    ]);

    const externalUrlMatch = block.match(/<a\b[^>]*class="[^"]*\b(?:post[_-]?link|external-link|outbound)\b[^"]*"[^>]*href="(https?:\/\/[^"]+)"/i);
    const url = externalUrlMatch
      ? decodeHtml(externalUrlMatch[1])
      : (href.startsWith("http") ? href : "");

    let permalink = href;
    if (href.startsWith("http")) {
      try {
        permalink = new URL(href).pathname;
      } catch (_) {
        permalink = href;
      }
    }

    posts.push({
      id,
      title,
      author,
      subreddit: sub,
      flair,
      timeAgo,
      selftext,
      url,
      score,
      commentsCount,
      permalink
    });
  }

  const after = posts.length > 0 && posts[posts.length - 1].id
    ? `t3_${posts[posts.length - 1].id}`
    : null;

  return { posts, after };
}

function parseHtmlThread(htmlText, cleanSub, cleanId, cleanPath) {
  const title = extractFirstMatchText(htmlText, [
    /<h1\b[^>]*class="[^"]*\b(?:post[_-]?title|title)\b[^"]*"[^>]*>([\s\S]*?)<\/h1>/i,
    /<h1\b[^>]*>([\s\S]*?)<\/h1>/i,
    /<a\b[^>]*class="[^"]*\b(?:post[_-]?title|title)\b[^"]*"[^>]*>([\s\S]*?)<\/a>/i,
    /<title\b[^>]*>([\s\S]*?)<\/title>/i
  ]).replace(/\s*(?::\s*r\/.*|\s*-\s*Redlib.*|\s*-\s*Reddit.*)$/i, "") || `Post ${cleanId || cleanSub}`;

  const author = (extractFirstMatchText(htmlText, [
    /<div\b[^>]*class="[^"]*\b(?:post[_-]?main|post|submission)\b[^"]*"[^>]*>[\s\S]*?<a\b[^>]*class="[^"]*\b(?:post[_-]?author|author)\b[^"]*"[^>]*>([\s\S]*?)<\/a>/i,
    /href="[^"]*\/u(?:ser)?\/([^"/?#]+)/i
  ]) || "anon").replace(/^u\//i, "");

  const scoreText = extractFirstMatchText(htmlText, [
    /<div\b[^>]*class="[^"]*\b(?:post[_-]?main|post|submission)\b[^"]*"[^>]*>[\s\S]*?<[^>]*class="[^"]*\b(?:post[_-]?score|score)\b[^"]*"[^>]*>([\s\S]*?)<\/[^>]+>/i
  ]);
  const score = parseCompactNumber(scoreText);

  const selftext = extractFirstMatchText(htmlText, [
    /<div\b[^>]*class="[^"]*\b(?:post[_-]?body|post[_-]?selftext|selftext|usertext-body)\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i
  ]);

  const url = extractFirstMatchText(htmlText, [
    /<a\b[^>]*class="[^"]*\b(?:post[_-]?link|external-link)\b[^"]*"[^>]*href="(https?:\/\/[^"]+)"/i
  ]);

  const commentsSectionMatch = htmlText.match(/<(?:div|section)\b[^>]*(?:id="[^"]*comment[^"]*"|class="[^"]*\b(?:comments?[_-]?section|comment[_-]?list|comments?)\b[^"]*")[^>]*>/i);
  const commentsScopeStart = commentsSectionMatch ? commentsSectionMatch.index : 0;
  const commentsScopeHtml = htmlText.slice(commentsScopeStart);

  const comments = [];
  const commentBlocks = extractBalancedBlocks(
    commentsScopeHtml,
    /<div\b[^>]*class="[^"]*\b(?:comment|comment-item|entry)\b[^"]*"[^>]*>/i,
    "div"
  );

  for (const blk of commentBlocks) {
    const cAuthor = (extractFirstMatchText(blk.html, [
      /<a\b[^>]*class="[^"]*\b(?:comment[_-]?author|author)\b[^"]*"[^>]*>([\s\S]*?)<\/a>/i,
      /href="[^"]*\/u(?:ser)?\/([^"/?#]+)/i
    ]) || "anon").replace(/^u\//i, "");

    const cBody = extractFirstMatchText(blk.html, [
      /<div\b[^>]*class="[^"]*\b(?:comment[_-]?body|comment[_-]?text|md|usertext-body)\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i,
      /<p\b[^>]*>([\s\S]*?)<\/p>/i
    ]);
    if (!cBody) continue;

    const cScoreText = extractFirstMatchText(blk.html, [
      /<[^>]*class="[^"]*\b(?:comment[_-]?score|score)\b[^"]*"[^>]*>([\s\S]*?)<\/[^>]+>/i
    ]);
    const cScore = parseCompactNumber(cScoreText);

    const dataDepthAttr = blk.html.match(/\bdata-depth="(\d+)"/i);
    let depth = 0;
    if (dataDepthAttr) {
      depth = Math.max(0, Math.min(8, parseInt(dataDepthAttr[1], 10) || 0));
    } else {
      const enclosingBlocks = commentBlocks.filter(
        (other) => other.start < blk.start && other.end > blk.start
      );
      depth = Math.max(0, Math.min(8, enclosingBlocks.length));
    }

    comments.push({
      author: cAuthor,
      score: cScore,
      body: cBody,
      depth
    });
  }

  return {
    post: {
      id: cleanId,
      title,
      author,
      subreddit: cleanSub,
      flair: "",
      timeAgo: "",
      selftext,
      url,
      score,
      commentsCount: comments.length,
      permalink: cleanPath
    },
    comments
  };
}

function storeCache(key, payload) {
  memoryCache.set(key, { ts: Date.now(), payload });
  diskCache[key] = payload;
  if (!key.endsWith(":")) {
    const baseKey = key.replace(/:[^:]*$/, ":");
    if (!diskCache[baseKey]) diskCache[baseKey] = payload;
  }
  saveDiskCache();
}

async function fetchSubredditData({ sub, sort, limit, after }) {
  await refreshInstances(false);
  const cacheKey = `sub:${sub.toLowerCase()}:${sort}:${limit}:${after || ""}`;

  const memHit = memoryCache.get(cacheKey);
  if (memHit && Date.now() - memHit.ts < 60 * 1000) {
    return { ...memHit.payload, source: `${memHit.payload.source}-mem` };
  }

  const afterQuery = after ? `&after=${encodeURIComponent(after)}` : "";
  const candidates = getActiveInstances();

  for (const base of candidates) {
    try {
      const jsonUrl = `${base}/r/${encodeURIComponent(sub)}/${encodeURIComponent(sort)}.json?limit=${limit}&raw_json=1${afterQuery}`;
      const raw = await httpGetText(jsonUrl, 8000);
      const parsed = parseJsonListing(raw, sub, limit);
      if (parsed.posts.length > 0) {
        const payload = { ...parsed, source: "redlib-json" };
        storeCache(cacheKey, payload);
        return payload;
      }
    } catch (_) {
      markInstanceBad(base);
    }
  }

  for (const base of candidates) {
    try {
      const htmlUrl = `${base}/r/${encodeURIComponent(sub)}/${encodeURIComponent(sort)}?limit=${limit}${afterQuery}`;
      const html = await httpGetText(htmlUrl, 8000);
      const parsed = parseHtmlPosts(html, sub, limit);
      if (parsed.posts.length > 0) {
        const payload = { ...parsed, source: "redlib-html" };
        storeCache(cacheKey, payload);
        return payload;
      }
    } catch (_) {
      markInstanceBad(base);
    }
  }

  try {
    const rssUrl = `https://old.reddit.com/r/${encodeURIComponent(sub)}/${encodeURIComponent(sort)}.rss?limit=${limit}${afterQuery}`;
    const xml = await httpGetText(rssUrl, 10000);
    const parsed = parseRssFeed(xml, sub, limit);
    if (parsed.posts.length > 0) {
      const payload = { ...parsed, source: "reddit-rss" };
      storeCache(cacheKey, payload);
      return payload;
    }
  } catch (_) {
  }

  const diskHit = diskCache[cacheKey] || diskCache[`sub:${sub.toLowerCase()}:${sort}:${limit}:`];
  if (diskHit && Array.isArray(diskHit.posts) && diskHit.posts.length > 0) {
    return { ...diskHit, source: "cache" };
  }

  return {
    source: "fallback",
    after: null,
    posts: [
      {
        id: "offline1",
        title: `Bridge fallback: r/${sub} (${sort}) temporarily unavailable`,
        author: "retroddit",
        subreddit: sub,
        flair: "OFFLINE",
        timeAgo: "now",
        selftext: "All upstream sources timed out or returned empty data. Try again in a moment or switch instance.",
        url: "",
        score: 1,
        commentsCount: 0,
        permalink: ""
      }
    ]
  };
}

function flattenComments(nodes, depth = 0, out = []) {
  if (!Array.isArray(nodes)) return out;
  for (const node of nodes) {
    if (!node || node.kind !== "t1" || !node.data) continue;
    const d = node.data;
    const body = decodeHtml(String(d.body || ""));
    if (body) {
      out.push({
        author: String(d.author || "anon"),
        score: Number(d.score != null ? d.score : 0) || 0,
        body,
        depth
      });
    }
    if (d.replies && typeof d.replies === "object" && d.replies.data && Array.isArray(d.replies.data.children)) {
      flattenComments(d.replies.data.children, depth + 1, out);
    }
  }
  return out;
}

async function fetchPostDetailsData({ sub, id, permalink }) {
  await refreshInstances(false);
  const cleanSub = String(sub || "popular").replace(/^r\//i, "");
  const cleanId = String(id || "").replace(/^t3_/, "");
  let cleanPath = String(permalink || "");
  if (cleanPath.startsWith("http")) {
    try {
      cleanPath = new URL(cleanPath).pathname;
    } catch (_) {
    }
  }
  if (!cleanPath && cleanId) {
    cleanPath = `/r/${cleanSub}/comments/${cleanId}/`;
  }
  cleanPath = cleanPath.replace(/\/+$/, "");
  const baseThreadPath = cleanPath.endsWith(".json") ? cleanPath.slice(0, -5) : cleanPath;
  const jsonThreadPath = `${baseThreadPath}.json`;

  const candidates = getActiveInstances();

  const jsonEndpoints = [
    ...candidates.map((base) => `${base}${jsonThreadPath}?raw_json=1`),
    `https://old.reddit.com${jsonThreadPath}?raw_json=1`
  ];

  for (const url of jsonEndpoints) {
    try {
      const raw = await httpGetText(url, 9000);
      const json = JSON.parse(raw);
      if (Array.isArray(json) && json.length >= 2) {
        const postChildren = json[0] && json[0].data && json[0].data.children;
        const postRaw = Array.isArray(postChildren) && postChildren[0] ? postChildren[0] : {};
        const post = normalizePost(postRaw, cleanSub);
        const commentChildren = json[1] && json[1].data && json[1].data.children;
        const comments = flattenComments(commentChildren, 0, []);
        if (post.title || comments.length > 0) {
          return { post, comments, source: "json" };
        }
      }
    } catch (_) {
    }
  }

  const htmlEndpoints = [
    ...candidates.map((base) => `${base}${baseThreadPath}`),
    `https://old.reddit.com${baseThreadPath}`
  ];

  for (const url of htmlEndpoints) {
    try {
      const html = await httpGetText(url, 9000);
      const parsed = parseHtmlThread(html, cleanSub, cleanId, baseThreadPath);
      if (parsed.post.selftext || parsed.comments.length > 0) {
        return { ...parsed, source: "html" };
      }
    } catch (_) {
    }
  }

  return {
    source: "fallback",
    post: {
      id: cleanId,
      title: `Post ${cleanId || cleanSub}`,
      author: "anon",
      subreddit: cleanSub,
      flair: "",
      timeAgo: "",
      selftext: "Could not load full thread from upstream JSON or HTML sources.",
      url: "",
      score: 0,
      commentsCount: 0,
      permalink: baseThreadPath
    },
    comments: []
  };
}

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body, "utf8"),
    "Access-Control-Allow-Origin": "*"
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const pathname = reqUrl.pathname;

  if (pathname === "/health") {
    sendJson(res, 200, { status: "ok", instancesCount: cachedInstances.length });
    return;
  }

  if (pathname === "/api/instances") {
    const force = reqUrl.searchParams.get("refresh") === "1";
    const list = await refreshInstances(force);
    sendJson(res, 200, { instances: list, updatedAt: instancesFetchedAt });
    return;
  }

  if (pathname === "/api/sub") {
    const sub = (reqUrl.searchParams.get("name") || "popular").trim() || "popular";
    const rawSort = (reqUrl.searchParams.get("sort") || "hot").trim().toLowerCase();
    const sort = VALID_SORTS.has(rawSort) ? rawSort : "hot";
    const limit = Math.min(Math.max(parseInt(reqUrl.searchParams.get("limit") || "25", 10) || 25, 1), 50);
    const after = (reqUrl.searchParams.get("after") || "").trim();

    try {
      const result = await fetchSubredditData({ sub, sort, limit, after });
      sendJson(res, 200, {
        subreddit: sub,
        sort,
        source: result.source,
        after: result.after || null,
        posts: result.posts || []
      });
    } catch (err) {
      sendJson(res, 502, { error: "Failed to load subreddit", details: err.message });
    }
    return;
  }

  if (pathname === "/api/post") {
    const sub = (reqUrl.searchParams.get("sub") || "popular").trim();
    const id = (reqUrl.searchParams.get("id") || "").trim();
    const permalink = (reqUrl.searchParams.get("permalink") || "").trim();

    try {
      const details = await fetchPostDetailsData({ sub, id, permalink });
      sendJson(res, 200, details);
    } catch (err) {
      sendJson(res, 502, { error: "Failed to load post", details: err.message });
    }
    return;
  }

  sendJson(res, 404, { error: "Not found" });
});

refreshInstances(true).finally(() => {
  server.listen(PORT, () => {
    console.log(`Retroddit bridge listening on port ${PORT}`);
  });
});