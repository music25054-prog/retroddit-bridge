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
  const postBlockRegex = /<div\b[^>]*class="[^"]*\bpost\b[^"]*"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/gi;
  let match;
  while ((match = postBlockRegex.exec(htmlText)) !== null && posts.length < limit) {
    const block = match[1];
    const titleLinkMatch = block.match(/<a\b[^>]*class="[^"]*\bpost-title\b[^"]*"[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/i)
      || block.match(/<a\b[^>]*href="([^"]*\/comments\/[^"]*)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!titleLinkMatch) continue;

    const href = decodeHtml(titleLinkMatch[1]);
    const title = decodeHtml(titleLinkMatch[2]);
    const authorMatch = block.match(/class="[^"]*\bpost-author\b[^"]*"[^>]*>([\s\S]*?)</i);
    const scoreMatch = block.match(/class="[^"]*\bpost-score\b[^"]*"[^>]*>([\s\S]*?)</i);
    const timeMatch = block.match(/<time\b[^>]*>([\s\S]*?)<\/time>/i);

    const author = decodeHtml(authorMatch ? authorMatch[1] : "anon").replace(/^u\//i, "");
    const scoreRaw = decodeHtml(scoreMatch ? scoreMatch[1] : "0");
    const score = parseInt(scoreRaw.replace(/[^\d-]/g, ""), 10) || 0;
    const timeAgo = decodeHtml(timeMatch ? timeMatch[1] : "");
    const idMatch = href.match(/\/comments\/([a-z0-9]+)\//i);

    posts.push({
      id: idMatch ? idMatch[1] : "",
      title,
      author,
      subreddit: sub,
      flair: "",
      timeAgo,
      selftext: "",
      url: href.startsWith("http") ? href : "",
      score,
      commentsCount: 0,
      permalink: href
    });
  }

  const after = posts.length > 0 && posts[posts.length - 1].id
    ? `t3_${posts[posts.length - 1].id}`
    : null;

  return { posts, after };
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

  // 1. JSON через инстансы Redlib
  for (const base of candidates) {
    try {
      const jsonUrl = `${base}/r/${encodeURIComponent(sub)}/${encodeURIComponent(sort)}.json?limit=${limit}&raw_json=1${afterQuery}`;
      const raw = await httpGetText(jsonUrl, 8000);
      const parsed = parseJsonListing(raw, sub, limit);
      if (parsed.posts.length > 0) {
        const payload = { ...parsed, source: `redlib-json` };
        storeCache(cacheKey, payload);
        return payload;
      }
    } catch (_) {
      markInstanceBad(base);
    }
  }

  // 2. HTML через инстансы Redlib
  for (const base of candidates) {
    try {
      const htmlUrl = `${base}/r/${encodeURIComponent(sub)}/${encodeURIComponent(sort)}?limit=${limit}${afterQuery}`;
      const html = await httpGetText(htmlUrl, 8000);
      const parsed = parseHtmlPosts(html, sub, limit);
      if (parsed.posts.length > 0) {
        const payload = { ...parsed, source: `redlib-html` };
        storeCache(cacheKey, payload);
        return payload;
      }
    } catch (_) {
      markInstanceBad(base);
    }
  }

  // 3. RSS через old.reddit.com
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

  // 4. Кэш в памяти или на диске
  const diskHit = diskCache[cacheKey] || diskCache[`sub:${sub.toLowerCase()}:${sort}:${limit}:`];
  if (diskHit && Array.isArray(diskHit.posts) && diskHit.posts.length > 0) {
    return { ...diskHit, source: "cache" };
  }

  // 5. Минимальный локальный фолбэк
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

function storeCache(key, payload) {
  memoryCache.set(key, { ts: Date.now(), payload });
  diskCache[key] = payload;
  if (!key.endsWith(":")) {
    const baseKey = key.replace(/:[^:]*$/, ":");
    if (!diskCache[baseKey]) diskCache[baseKey] = payload;
  }
  saveDiskCache();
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
  if (!cleanPath.endsWith(".json")) {
    cleanPath = `${cleanPath}.json`;
  }

  const candidates = getActiveInstances();
  const endpoints = [
    ...candidates.map((base) => `${base}${cleanPath}?raw_json=1`),
    `https://old.reddit.com${cleanPath}?raw_json=1`
  ];

  for (const url of endpoints) {
    try {
      const raw = await httpGetText(url, 9000);
      const json = JSON.parse(raw);
      if (Array.isArray(json) && json.length >= 2) {
        const postChildren = json[0] && json[0].data && json[0].data.children;
        const postRaw = Array.isArray(postChildren) && postChildren[0] ? postChildren[0] : {};
        const post = normalizePost(postRaw, cleanSub);
        const commentChildren = json[1] && json[1].data && json[1].data.children;
        const comments = flattenComments(commentChildren, 0, []);
        return { post, comments };
      }
    } catch (_) {
    }
  }

  return {
    post: {
      id: cleanId,
      title: `Post ${cleanId || cleanSub}`,
      author: "anon",
      subreddit: cleanSub,
      flair: "",
      timeAgo: "",
      selftext: "Could not load full thread from upstream instances.",
      url: "",
      score: 0,
      commentsCount: 0,
      permalink: cleanPath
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