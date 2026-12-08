// Variables used by Scriptable.
// These must be at the very top of the file. Do not edit.
// always-run-in-app: false;
// icon-color: pink; icon-glyph: download;

// BilibiliDownload.js (Scriptable) - supports iPhone Shortcuts via Bilibili share links
const MOBILE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) " +
  "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

const DEFAULT_HEADERS = {
  "User-Agent": MOBILE_UA,
  "Accept": "application/json,text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
  "Accept-Encoding": "identity",
  "Connection": "close",
  "Referer": "https://www.bilibili.com/",
};

// Optional: set your Bilibili Cookie (e.g. "SESSDATA=xxx") if you need higher quality
// or login-restricted videos. Leave null for normal public videos.
const BILIBILI_COOKIE = null;

// Preferred quality code (80=1080P, 64=720P, 32=480P, 16=360P).
// Bilibili automatically falls back to the highest quality available without login.
const PREFERRED_QN = 80;

// Output mode:
// "url"        -> (Default) Run silently in background without opening Scriptable or saving to Files.
//                 Rewrites UPOS URLs to a fixed Bilibili mirror host, probes with a 2-byte Range request,
//                 and returns the direct MP4 URL for Shortcuts ("获取 URL 内容" -> "存储到相簿" -> "显示通知").
// "sharesheet" -> Download to temp dir and present iOS ShareSheet (requires Run In App).
// "icloud"     -> Download to iCloud Drive/Scriptable/Bilibili and return the file path.
const OUTPUT_MODE = "url";
// Fixed Bilibili UPOS mirror hosts tried first so iOS Shortcuts' "始终允许"
// only needs to be approved once instead of per rotating CDN subdomain.
const PREFERRED_STABLE_MIRRORS = [
  "upos-sz-mirrorcos.bilivideo.com",
  "upos-sz-mirrorali.bilivideo.com",
];
// Clean up the temporary video file after ShareSheet is dismissed (only used in "sharesheet" mode).
const CLEANUP_TEMP_FILE = true;

// Reduce bursty traffic to avoid triggering anti-bot rules.
const REQUEST_JITTER_MS = [100, 300];

// Explicit in-memory buvid3/buvid4 store so Bilibili web APIs pass risk control
// even in iOS Shortcuts background extension where cookies don't persist.
let SESSION_BUVID3 = null;
let SESSION_BUVID4 = null;

class DownloadError extends Error {
  constructor(message, context = {}) {
    super(message);
    this.name = "DownloadError";
    this.context = context;
  }
}

function waitMs(ms) {
  return new Promise(resolve => {
    if (typeof setTimeout !== "undefined") {
      setTimeout(resolve, ms);
      return;
    }
    if (typeof Timer !== "undefined" && typeof Timer.schedule === "function") {
      const seconds = Math.max(0.001, ms / 1000);
      Timer.schedule(seconds, false, resolve);
      return;
    }
    resolve();
  });
}

async function jitterDelay() {
  if (!REQUEST_JITTER_MS) return;
  const [min, max] = REQUEST_JITTER_MS;
  if (!min && !max) return;
  const low = min || 0;
  const high = max || min || 0;
  const ms = low + Math.random() * (high - low);
  if (ms > 0) await waitMs(ms);
}

function uiAllowed() {
  // When launched from Shortcuts with "Run In App" / "Always Run in App",
  // config.runsInApp is true even if config.runsWithSiri is also true.
  if (config.runsInApp || config.runsInActionExtension) return true;
  return !config.runsWithSiri && !config.runsInWidget;
}

function normalizeInput(value) {
  if (value == null) return null;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(v => String(v)).join(" ");
  if (typeof value === "object") {
    if (value.url) return String(value.url);
    if (value.text) return String(value.text);
  }
  return String(value);
}

function cleanUrl(url) {
  return String(url || "").trim().replace(/["'()\[\]{}<>，。！？!?,]+$/g, "");
}

function findFirstUrl(text) {
  if (!text) return null;
  const urls = String(text).match(/https?:\/\/[^\s]+/g);
  if (!urls || urls.length === 0) return null;
  for (const u of urls) {
    const c = cleanUrl(u);
    if (c.includes("bilibili.com") || c.includes("b23.tv") || c.includes("bili2233.cn")) return c;
  }
  return cleanUrl(urls[0]);
}

function getQueryParam(url, key) {
  if (!url) return null;
  try {
    const q = url.split("?")[1] || "";
    const cleanQ = q.split("#")[0];
    for (const part of cleanQ.split("&")) {
      const eq = part.indexOf("=");
      if (eq === -1) continue;
      const k = part.slice(0, eq);
      const v = part.slice(eq + 1);
      if (k === key) return decodeURIComponent(v);
    }
  } catch (e) {}
  return null;
}

function getHeader(resp, name) {
  if (!resp || !resp.headers) return null;
  const lower = name.toLowerCase();
  for (const k of Object.keys(resp.headers)) {
    if (k.toLowerCase() === lower) return resp.headers[k];
  }
  return null;
}

function buildHeaders(extra = {}) {
  const headers = Object.assign({}, DEFAULT_HEADERS, extra);
  if (!headers["Cookie"] && !headers["cookie"]) {
    const parts = [];
    if (BILIBILI_COOKIE) parts.push(BILIBILI_COOKIE);
    if (SESSION_BUVID3 && !String(BILIBILI_COOKIE || "").includes("buvid3=")) {
      parts.push(`buvid3=${SESSION_BUVID3}`);
    }
    if (SESSION_BUVID4 && !String(BILIBILI_COOKIE || "").includes("buvid4=")) {
      parts.push(`buvid4=${SESSION_BUVID4}`);
    }
    if (parts.length) headers["Cookie"] = parts.join("; ");
  }
  return headers;
}

async function ensureBuvidCookies(timeoutSec = 10) {
  if (SESSION_BUVID3) return;
  try {
    const req = new Request("https://api.bilibili.com/x/frontend/finger/spi");
    req.method = "GET";
    req.headers = buildHeaders({ "Referer": "https://www.bilibili.com/" });
    req.timeoutInterval = timeoutSec;
    const text = await req.loadString();
    const json = JSON.parse(text);
    if (json && json.code === 0 && json.data) {
      if (json.data.b_3) SESSION_BUVID3 = String(json.data.b_3);
      if (json.data.b_4) SESSION_BUVID4 = String(json.data.b_4);
    }
  } catch (e) {}
}

async function httpGetText(url, timeoutSec = 20, headers = {}) {
  await jitterDelay();
  const req = new Request(url);
  req.method = "GET";
  req.headers = buildHeaders(headers);
  req.timeoutInterval = timeoutSec;

  let lastRedirectUrl = null;
  req.onRedirect = nextReq => {
    if (nextReq && nextReq.url) lastRedirectUrl = nextReq.url;
    return nextReq;
  };

  let body = "";
  try {
    body = await req.loadString();
  } catch (e) {
    if (lastRedirectUrl) {
      return { url: lastRedirectUrl, body: "", response: req.response };
    }
    throw e;
  }
  const finalUrl = (req.response && req.response.url) || lastRedirectUrl || url;
  return { url: finalUrl, body, response: req.response };
}

async function httpGetJson(url, timeoutSec = 20, headers = {}) {
  const { body, response } = await httpGetText(url, timeoutSec, headers);
  const status = response ? response.statusCode : null;
  if (status && status >= 400) {
    throw new DownloadError(`Bilibili API HTTP ${status}.`, { url, status });
  }
  try {
    return JSON.parse(body);
  } catch (e) {
    throw new DownloadError("Failed to parse JSON response from Bilibili API.", {
      url,
      preview: (body || "").slice(0, 160),
    });
  }
}

async function httpProbeBinary(url, timeoutSec = 20, headers = {}) {
  await jitterDelay();
  const req = new Request(url);
  req.method = "GET";
  req.headers = buildHeaders(Object.assign({ "Range": "bytes=0-1" }, headers));
  req.timeoutInterval = timeoutSec;
  let lastRedirectUrl = null;
  req.onRedirect = nextReq => {
    if (nextReq && nextReq.url) lastRedirectUrl = nextReq.url;
    return nextReq;
  };
  const data = await req.load();
  const finalUrl = (req.response && req.response.url) || lastRedirectUrl || url;
  return { url: finalUrl, data, response: req.response };
}

async function httpGetBinary(url, timeoutSec = 60, headers = {}) {
  await jitterDelay();
  const req = new Request(url);
  req.method = "GET";
  req.headers = buildHeaders(headers);
  req.timeoutInterval = timeoutSec;
  const data = await req.load();
  return { data, response: req.response };
}

function isShortBiliUrl(u) {
  if (!u) return false;
  if (!/^https?:\/\/(?:www\.)?(?:b23\.tv|bili2233\.cn)\//i.test(u)) return false;
  // Only skip redirect resolution when the path is literally a full BV1 ID.
  if (/^https?:\/\/(?:www\.)?(?:b23\.tv|bili2233\.cn)\/BV1[0-9A-Za-z]{9}(?:[/?#]|$)/.test(u)) return false;
  return true;
}

function extractJsonObjectAfter(text, marker) {
  if (!text) return null;
  const idx = text.indexOf(marker);
  if (idx === -1) return null;
  const start = text.indexOf("{", idx);
  if (start === -1) return null;

  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === "\"") inStr = false;
      continue;
    }
    if (ch === "\"") { inStr = true; continue; }
    if (ch === "{") depth++;
    if (ch === "}") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function parseInitialState(html) {
  const raw = extractJsonObjectAfter(html, "__INITIAL_STATE__");
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (e) {
    return null;
  }
}

function extractPageFallbackData(html) {
  const state = parseInitialState(html);
  if (!state || typeof state !== "object") return null;

  // Mobile m.bilibili.com SSR structure: state.video.viewInfo & state.video.playUrlInfo
  if (state.video && typeof state.video === "object") {
    const vi = state.video.viewInfo || {};
    const bvid = vi.bvid || state.video.bvid || null;
    const aid = vi.aid || state.video.avid || null;
    const cid = vi.cid || (Array.isArray(vi.pages) && vi.pages[0] ? vi.pages[0].cid : null);
    const playUrlInfo = Array.isArray(state.video.playUrlInfo) ? state.video.playUrlInfo : null;
    if (bvid || aid || cid) {
      return {
        view: {
          bvid,
          aid,
          cid,
          title: vi.title || "",
          pages: Array.isArray(vi.pages) ? vi.pages : [],
        },
        playUrlInfo,
      };
    }
  }

  // Desktop www.bilibili.com SSR structure: state.videoData
  if (state.videoData && typeof state.videoData === "object") {
    const vd = state.videoData;
    if (vd.bvid || vd.aid || vd.cid) {
      return {
        view: {
          bvid: vd.bvid || null,
          aid: vd.aid || null,
          cid: vd.cid || null,
          title: vd.title || "",
          pages: Array.isArray(vd.pages) ? vd.pages : [],
        },
        playUrlInfo: null,
      };
    }
  }

  return null;
}

function extractVideoIds(text, isHtml = false) {
  if (!text) return { bvid: null, aid: null, epId: null, seasonId: null };
  const s = String(text);

  if (isHtml) {
    const pageData = extractPageFallbackData(s);
    if (pageData && pageData.view && (pageData.view.bvid || pageData.view.aid)) {
      return {
        bvid: pageData.view.bvid || null,
        aid: pageData.view.aid ? String(pageData.view.aid) : null,
        epId: null,
        seasonId: null,
      };
    }
    const bvMatch =
      s.match(/"bvid"\s*:\s*"(BV1[0-9A-Za-z]{9})"/) ||
      s.match(/\/video\/(BV1[0-9A-Za-z]{9})/);
    const avMatch =
      s.match(/"aid"\s*:\s*(\d{4,})/) ||
      s.match(/\/video\/av(\d{4,})/i);
    const epMatch =
      s.match(/\/bangumi\/play\/ep(\d+)/i) ||
      s.match(/"ep_id"\s*:\s*(\d+)/);
    const ssMatch =
      s.match(/\/bangumi\/play\/ss(\d+)/i) ||
      s.match(/"season_id"\s*:\s*(\d+)/);
    return {
      bvid: bvMatch ? bvMatch[1] : null,
      aid: avMatch ? avMatch[1] : null,
      epId: epMatch ? epMatch[1] : null,
      seasonId: ssMatch ? ssMatch[1] : null,
    };
  }

  const bvMatch =
    s.match(/\/video\/(BV1[0-9A-Za-z]{9})/) ||
    s.match(/[?&]bvid=(BV1[0-9A-Za-z]{9})/) ||
    s.match(/\b(BV1[0-9A-Za-z]{9})\b/);
  const avMatch =
    s.match(/\/video\/av(\d+)/i) ||
    s.match(/[?&]aid=(\d+)/i) ||
    (!/^https?:\/\//i.test(s) ? s.match(/\bav(\d{4,})\b/i) : null);
  const epMatch =
    s.match(/\/bangumi\/play\/ep(\d+)/i) ||
    s.match(/[?&]ep_id=(\d+)/i);
  const ssMatch =
    s.match(/\/bangumi\/play\/ss(\d+)/i) ||
    s.match(/[?&]season_id=(\d+)/i);
  return {
    bvid: bvMatch ? bvMatch[1] : null,
    aid: avMatch ? avMatch[1] : null,
    epId: epMatch ? epMatch[1] : null,
    seasonId: ssMatch ? ssMatch[1] : null,
  };
}

function hasAnyVideoId(ids) {
  return Boolean(ids && (ids.bvid || ids.aid || ids.epId || ids.seasonId));
}

function isLikelyBilibiliVideoUrl(u) {
  if (!u || !/^https?:\/\//i.test(u)) return false;
  if (!/^https?:\/\/([^/]+\.)?(?:bilibili\.com|b23\.tv|bili2233\.cn)(\/|$)/i.test(u)) return false;
  if (/\.(?:ico|css|js|png|jpe?g|gif|webp|svg|woff2?)(\?|$)/i.test(u)) return false;
  return hasAnyVideoId(extractVideoIds(u));
}

function extractRedirectUrlFromHtml(html) {
  if (!html) return null;
  const patterns = [
    /<a\b[^>]*\bhref=["'](https?:\/\/[^"']+)["']/gi,
    /url=\s*(https?:\/\/[^"'>\s]+)/gi,
    /location\.href\s*=\s*['"](https?:\/\/[^'"]+)['"]/gi,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(html)) !== null) {
      const candidate = cleanUrl(m[1]);
      if (isLikelyBilibiliVideoUrl(candidate)) return candidate;
    }
  }
  return null;
}

async function resolveShortUrl(url) {
  const { url: finalUrl, body } = await httpGetText(url, 20, {
    "Referer": "https://www.bilibili.com/",
  });
  if (hasAnyVideoId(extractVideoIds(finalUrl))) {
    return { url: finalUrl, html: body };
  }
  const htmlUrl = extractRedirectUrlFromHtml(body);
  return { url: htmlUrl || finalUrl, html: body };
}

function safeFilename(name) {
  return (name || "bilibili_video")
    .replace(/[\\/:*?"<>|]+/g, "_")
    .replace(/[\r\n]+/g, " ")
    .trim()
    .slice(0, 80) || "bilibili_video";
}

function toFileUrl(filePath) {
  const encoded = String(filePath)
    .split("/")
    .map(seg => encodeURIComponent(seg))
    .join("/");
  return `file://${encoded.startsWith("/") ? encoded : "/" + encoded}`;
}

function formatError(err) {
  if (err instanceof DownloadError) {
    const ctx = err.context || {};
    const details = Object.keys(ctx).length ? ` Context: ${JSON.stringify(ctx)}` : "";
    return `${err.message}${details}`;
  }
  return `${err && err.message ? err.message : String(err)}`;
}

async function fetchUgcView(bvid, aid) {
  const qs = bvid
    ? `bvid=${encodeURIComponent(bvid)}`
    : `aid=${encodeURIComponent(aid)}`;
  const json = await httpGetJson(`https://api.bilibili.com/x/web-interface/view?${qs}`, 20);
  if (json.code !== 0 || !json.data) {
    throw new DownloadError(`获取 B 站视频信息失败: ${json.message || json.code}`, {
      stage: "view",
      code: json.code,
      bvid: bvid || null,
      aid: aid || null,
    });
  }
  return json.data;
}

function collectDurlCandidates(playData) {
  if (!playData || !Array.isArray(playData.durl) || playData.durl.length === 0) {
    return null;
  }
  if (playData.durl.length > 1) {
    return { multiSegment: true, count: playData.durl.length, urls: [] };
  }
  const seg = playData.durl[0];
  const urls = [];
  if (seg && typeof seg.url === "string" && seg.url.startsWith("http")) {
    urls.push(seg.url);
  }
  const backups = (seg && (seg.backup_url || seg.backupUrl)) || [];
  if (Array.isArray(backups)) {
    for (const u of backups) {
      if (typeof u === "string" && u.startsWith("http")) urls.push(u);
    }
  }
  return {
    multiSegment: false,
    count: 1,
    format: playData.format || "",
    quality: playData.quality || null,
    urls: Array.from(new Set(urls)),
  };
}

async function fetchUgcPlayUrls(bvid, cid) {
  const referer = `https://www.bilibili.com/video/${bvid}/`;
  // Prefer platform=html5&high_quality=1&fnval=1 so Bilibili returns a single progressive
  // MP4 (video + audio muxed) that iOS Photos can save directly without ffmpeg.
  const attempts = [
    `bvid=${encodeURIComponent(bvid)}&cid=${encodeURIComponent(cid)}&qn=${PREFERRED_QN}&fnval=1&fnver=0&fourk=0&platform=html5&high_quality=1`,
    `bvid=${encodeURIComponent(bvid)}&cid=${encodeURIComponent(cid)}&qn=64&fnval=1&fnver=0&fourk=0&platform=html5`,
    `bvid=${encodeURIComponent(bvid)}&cid=${encodeURIComponent(cid)}&qn=${PREFERRED_QN}&fnval=1&fnver=0&fourk=0`,
  ];

  let lastMsg = null;
  let sawMultiSegment = false;

  for (const qs of attempts) {
    try {
      const json = await httpGetJson(`https://api.bilibili.com/x/player/playurl?${qs}`, 20, {
        "Referer": referer,
      });
      if (json.code !== 0 || !json.data) {
        lastMsg = json.message || String(json.code);
        continue;
      }
      const parsed = collectDurlCandidates(json.data);
      if (parsed && parsed.urls.length) {
        return { urls: parsed.urls, quality: parsed.quality, format: parsed.format, referer };
      }
      if (parsed && parsed.multiSegment) {
        sawMultiSegment = true;
      }
    } catch (e) {
      lastMsg = formatError(e);
    }
  }

  if (sawMultiSegment) {
    throw new DownloadError("该视频仅返回分段流，iPhone 端无法合并为单个 MP4。", {
      stage: "playurl",
      bvid,
      cid,
    });
  }
  throw new DownloadError(`无法获取可播放的 MP4 视频流${lastMsg ? `: ${lastMsg}` : ""}`, {
    stage: "playurl",
    bvid,
    cid,
  });
}

async function fetchPgcPlayUrls(epId, seasonId) {
  const qs = epId
    ? `ep_id=${encodeURIComponent(epId)}`
    : `season_id=${encodeURIComponent(seasonId)}`;
  const seasonJson = await httpGetJson(`https://api.bilibili.com/pgc/view/web/season?${qs}`, 20);
  if (seasonJson.code !== 0 || !seasonJson.result) {
    throw new DownloadError(`获取番剧信息失败: ${seasonJson.message || seasonJson.code}`, {
      stage: "pgc_view",
      epId: epId || null,
      seasonId: seasonId || null,
    });
  }
  const result = seasonJson.result;
  const episodes = Array.isArray(result.episodes) ? result.episodes : [];
  let ep = null;
  if (epId) {
    ep = episodes.find(e => String(e.id) === String(epId)) || episodes[0];
  } else {
    ep = episodes[0];
  }
  if (!ep || !ep.cid) {
    throw new DownloadError("未找到可下载的番剧分集信息。", { stage: "pgc_view" });
  }
  const targetEpId = ep.id || epId;
  const referer = `https://www.bilibili.com/bangumi/play/ep${targetEpId}`;
  const playJson = await httpGetJson(
    `https://api.bilibili.com/pgc/player/web/playurl?ep_id=${encodeURIComponent(targetEpId)}&cid=${encodeURIComponent(ep.cid)}&qn=${PREFERRED_QN}&fnval=1&fnver=0&fourk=0&platform=html5&high_quality=1`,
    20,
    { "Referer": referer }
  );
  if (playJson.code !== 0 || !playJson.result) {
    throw new DownloadError(`该番剧/影视无法直接下载（可能需要大会员或有地区限制）: ${playJson.message || playJson.code}`, {
      stage: "pgc_playurl",
      code: playJson.code,
      epId: targetEpId,
    });
  }
  const parsed = collectDurlCandidates(playJson.result);
  if (!parsed || !parsed.urls.length) {
    throw new DownloadError("该番剧未返回可直接保存的单文件 MP4 流。", {
      stage: "pgc_playurl",
      epId: targetEpId,
    });
  }
  const title = [result.season_title || result.title, ep.share_copy || ep.long_title || ep.title]
    .filter(Boolean)
    .join(" - ");
  return {
    title: title || `bilibili_ep${targetEpId}`,
    urls: parsed.urls,
    referer,
  };
}

function isStableBiliHost(u) {
  const m = String(u || "").match(/^https?:\/\/([^/:]+)(?::\d+)?\//i);
  if (!m) return false;
  const host = m[1].toLowerCase();
  return PREFERRED_STABLE_MIRRORS.includes(host);
}

function rewriteToMirror(u, mirrorHost) {
  const m = String(u || "").match(/^https?:\/\/[^/]+(\/upgcxcode\/.*)$/i);
  if (!m) return null;
  return `https://${mirrorHost}${m[1]}`;
}

function buildCandidateUrls(urls) {
  const stable = [];
  const bilivideo = [];
  const other = [];
  for (const u of urls || []) {
    if (typeof u !== "string" || !u.startsWith("http")) continue;
    for (const mirror of PREFERRED_STABLE_MIRRORS) {
      const rewritten = rewriteToMirror(u, mirror);
      if (rewritten) stable.push(rewritten);
    }
    if (/^https?:\/\/[^/]*\.bilivideo\.com\//i.test(u)) {
      bilivideo.push(u);
    } else {
      other.push(u);
    }
  }
  return Array.from(new Set([...stable, ...bilivideo, ...other]));
}

async function downloadAndSave(urls, baseName, referer) {
  const errors = [];
  const candidates = buildCandidateUrls(urls);

  // Background mode ("url"): probe with a 2-byte Range request (low memory, no app switch)
  // and return the direct MP4 URL to Shortcuts for "获取 URL 内容" -> "存储到相簿".
  if (OUTPUT_MODE === "url") {
    let fallbackDirectUrl = null;
    for (const u of candidates) {
      try {
        const { url: finalUrl, data, response } = await httpProbeBinary(u, 20, {
          "Referer": referer || "https://www.bilibili.com/",
        });
        const status = response ? response.statusCode : null;
        if (status && status >= 400) {
          throw new DownloadError(`HTTP ${status} from Bilibili CDN.`, { url: u });
        }
        const ctype = (getHeader(response, "content-type") || "").toLowerCase();
        if (ctype && (ctype.includes("text/html") || ctype.includes("application/json") || ctype.includes("text/plain"))) {
          throw new DownloadError("Video URL returned non-video response.", {
            url: u,
            contentType: ctype,
          });
        }
        const clen = getHeader(response, "content-length");
        if (!data || clen === "0" || (typeof data.length === "number" && data.length === 0)) {
          throw new DownloadError("Empty response body from Bilibili CDN.", { url: u });
        }
        // Keep the fixed mirror host when probed directly so iOS Shortcuts' "始终允许"
        // stays bound to one host instead of rotating CDN subdomains.
        const directUrl = isStableBiliHost(u) ? u : (finalUrl || u);
        if (ctype.includes("video/")) {
          Script.setShortcutOutput(directUrl);
          return;
        }
        if (!fallbackDirectUrl) fallbackDirectUrl = directUrl;
      } catch (e) {
        errors.push(formatError(e));
      }
    }
    if (fallbackDirectUrl) {
      Script.setShortcutOutput(fallbackDirectUrl);
      return;
    }
    throw new DownloadError("All Bilibili CDN URLs failed.", { errors });
  }

  const useShareSheet = OUTPUT_MODE === "sharesheet";
  const fm = useShareSheet ? FileManager.local() : FileManager.iCloud();
  const baseDir = useShareSheet ? fm.temporaryDirectory() : fm.documentsDirectory();
  const dir = fm.joinPath(baseDir, "Bilibili");
  if (!fm.fileExists(dir)) fm.createDirectory(dir, true);

  const outPath = fm.joinPath(dir, `${safeFilename(baseName)}.mp4`);

  for (const u of candidates) {
    try {
      const { data, response } = await httpGetBinary(u, 60, {
        "Referer": referer || "https://www.bilibili.com/",
      });
      const status = response ? response.statusCode : null;
      if (status && status >= 400) {
        throw new DownloadError(`HTTP ${status} from Bilibili CDN.`, { url: u });
      }
      const ctype = (getHeader(response, "content-type") || "").toLowerCase();
      if (ctype && (ctype.includes("text/html") || ctype.includes("application/json") || ctype.includes("text/plain"))) {
        throw new DownloadError("Video URL returned non-video response.", {
          url: u,
          contentType: ctype,
        });
      }
      const clen = getHeader(response, "content-length");
      if (!data || clen === "0" || (typeof data.length === "number" && data.length === 0)) {
        throw new DownloadError("Empty response body from Bilibili CDN.", { url: u });
      }

      fm.write(outPath, data);

      if (useShareSheet) {
        if (!uiAllowed()) {
          try {
            if (CLEANUP_TEMP_FILE && fm.fileExists(outPath)) fm.remove(outPath);
          } catch (e) {}
          throw new DownloadError(
            "无法在后台弹出「存储视频」分享面板。请在 Scriptable 中打开该脚本，点左下角「设置」开启「Always Run in App」（或在快捷指令中展开该动作开启「在 App 中运行 / Run In App」）。",
            {
              stage: "save",
              env: {
                runsInApp: Boolean(config.runsInApp),
                runsWithSiri: Boolean(config.runsWithSiri),
                runsInActionExtension: Boolean(config.runsInActionExtension),
                runsInWidget: Boolean(config.runsInWidget),
              },
            }
          );
        }
        try {
          await ShareSheet.present([toFileUrl(outPath)]);
        } catch (shareErr) {
          throw new DownloadError(
            "弹出「存储视频」分享面板失败。请确认已在 Scriptable 脚本设置中开启「Always Run in App」。",
            { stage: "save", detail: formatError(shareErr) }
          );
        } finally {
          if (CLEANUP_TEMP_FILE) {
            try {
              if (fm.fileExists(outPath)) fm.remove(outPath);
            } catch (e) {}
          }
        }
        Script.setShortcutOutput(`DONE: ${safeFilename(baseName)}.mp4`);
        return;
      }

      await fm.downloadFileFromiCloud(outPath);
      Script.setShortcutOutput(outPath);
      return;
    } catch (e) {
      if (e instanceof DownloadError && e.context && e.context.stage === "save") throw e;
      errors.push(formatError(e));
    }
  }

  throw new DownloadError("All Bilibili CDN URLs failed.", { errors });
}

async function main() {
  const input =
    normalizeInput(args.shortcutParameter) ||
    (args.urls && args.urls.length ? normalizeInput(args.urls[0]) : null) ||
    (args.plainTexts && args.plainTexts.length ? normalizeInput(args.plainTexts[0]) : null) ||
    (typeof Pasteboard !== "undefined" && typeof Pasteboard.pasteString === "function"
      ? normalizeInput(Pasteboard.pasteString())
      : null);

  if (!input) throw new DownloadError("未收到输入内容，请先复制 B 站分享链接。");

  // Obtain buvid3/buvid4 cookies up front to reduce Bilibili API risk-control rejections (-352/-412).
  await ensureBuvidCookies(10);

  const rawUrl = findFirstUrl(input);
  let ids = isShortBiliUrl(rawUrl)
    ? { bvid: null, aid: null, epId: null, seasonId: null }
    : extractVideoIds(rawUrl || input, false);
  let resolvedUrl = rawUrl || "";
  let resolvedHtml = "";

  // Always resolve short links (b23.tv / bili2233.cn) or URLs that don't expose BV/av/ep/ss directly.
  if (!hasAnyVideoId(ids)) {
    if (!rawUrl) {
      throw new DownloadError("未在输入中找到 B 站视频链接或 BV/AV 号。");
    }
    const resolved = await resolveShortUrl(rawUrl);
    resolvedUrl = resolved.url || rawUrl;
    resolvedHtml = resolved.html || "";
    ids = extractVideoIds(resolvedUrl, false);
    if (!hasAnyVideoId(ids) && resolvedHtml) {
      ids = extractVideoIds(resolvedHtml, true);
    }
  }

  if (!hasAnyVideoId(ids)) {
    throw new DownloadError("未能从链接中解析出 B 站视频 ID。", {
      stage: "resolve",
      url: resolvedUrl || rawUrl,
    });
  }

  // Handle Bangumi/PGC links (ep/ss)
  if (!ids.bvid && !ids.aid && (ids.epId || ids.seasonId)) {
    const pgc = await fetchPgcPlayUrls(ids.epId, ids.seasonId);
    await downloadAndSave(pgc.urls, pgc.title, pgc.referer);
    return;
  }

  // Handle standard UGC videos (BV/av)
  const pParam = getQueryParam(resolvedUrl, "p") || getQueryParam(rawUrl, "p");
  const pageIndex = pParam && /^\d+$/.test(pParam) ? Math.max(1, parseInt(pParam, 10)) : 1;

  let pageFallback = resolvedHtml ? extractPageFallbackData(resolvedHtml) : null;
  let view = null;
  try {
    view = await fetchUgcView(ids.bvid, ids.aid);
  } catch (viewErr) {
    // Fallback to m.bilibili.com SSR HTML (__INITIAL_STATE__) if API returns -352/-412/etc.
    if (!pageFallback || !pageFallback.view || !pageFallback.view.cid) {
      try {
        const videoSeg = ids.bvid || `av${ids.aid}`;
        const pageResp = await httpGetText(`https://m.bilibili.com/video/${videoSeg}`, 20, {
          "Referer": "https://m.bilibili.com/",
        });
        pageFallback = extractPageFallbackData(pageResp.body);
      } catch (e) {}
    }
    if (pageFallback && pageFallback.view && pageFallback.view.cid) {
      view = pageFallback.view;
    } else {
      throw viewErr;
    }
  }

  const bvid = view.bvid || ids.bvid;
  const pages = Array.isArray(view.pages) ? view.pages : [];
  let cid = view.cid;
  let partTitle = null;

  if (pages.length > 0) {
    const idx = Math.min(pageIndex, pages.length) - 1;
    const pageObj = pages[idx];
    if (pageObj && pageObj.cid) cid = pageObj.cid;
    if (pages.length > 1 && pageObj && pageObj.part) {
      partTitle = `P${pageIndex}_${pageObj.part}`;
    }
  }

  if (!bvid || !cid) {
    throw new DownloadError("无法获取视频 cid。", { stage: "view", bvid: bvid || null });
  }

  const baseName = [view.title || `bilibili_${bvid}`, partTitle].filter(Boolean).join(" - ");
  let play = null;
  try {
    play = await fetchUgcPlayUrls(bvid, cid);
  } catch (playErr) {
    // Fallback to m.bilibili.com SSR playUrlInfo (for P1 or matching cid) if API playurl is blocked.
    if (pageIndex === 1 && pageFallback && Array.isArray(pageFallback.playUrlInfo) && pageFallback.playUrlInfo.length === 1) {
      const parsed = collectDurlCandidates({ durl: pageFallback.playUrlInfo });
      if (parsed && parsed.urls.length) {
        play = { urls: parsed.urls, referer: `https://www.bilibili.com/video/${bvid}/` };
      }
    }
    if (!play) throw playErr;
  }
  await downloadAndSave(play.urls, baseName, play.referer);
}

try {
  await main();
} catch (err) {
  const msg = formatError(err);
  console.error(msg);
  Script.setShortcutOutput(`ERROR: ${msg}`);
}

Script.complete();
