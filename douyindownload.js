// Variables used by Scriptable.
// These must be at the very top of the file. Do not edit.
// always-run-in-app: false;
// icon-color: deep-purple; icon-glyph: download;

// DouyinDownload.js (Scriptable) - supports iPhone Shortcuts via Douyin share links
const MOBILE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) " +
  "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

const DEFAULT_HEADERS = {
  "User-Agent": MOBILE_UA,
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
  "Accept-Encoding": "identity",
  "Connection": "close",
  "Referer": "https://www.douyin.com/",
};

// Optional: use remote resolver service(s) (similar to how many multi-platform shortcuts
// centralize parsing on a server). Set to your own endpoint(s) if you have one.
// Expected response JSON: { urls: ["https://..."], title?: "...", error?: "..." }
const RESOLVER_ENDPOINTS = []; // e.g. ["https://your-resolver.example/resolve"]
const RESOLVER_TOKEN = null; // e.g. "Bearer <token>" or null
const RESOLVER_TIMEOUT_SEC = 20;
const RESOLVER_PREFERRED = true; // Try resolver first if configured

// When captcha/verification is detected, open an in-app WebView so the user can
// complete verification, then re-read the page HTML.
const USE_WEBVIEW_ON_BLOCK = true;
// Set to true if you want to always use WebView (more reliable but slower).
const USE_WEBVIEW_ALWAYS = false;
// Reduce bursty traffic to avoid triggering anti-bot rules.
const REQUEST_JITTER_MS = [150, 450];
// If video URLs expire, re-resolve once and retry.
const MAX_REFRESH_RESOLVE = 1;
// Output mode:
// "url"        -> (Default) Run silently in background without opening Scriptable or saving to Files.
//                 Verifies & returns the direct MP4 URL so iOS Shortcuts can run:
//                 "获取 URL 内容" -> "存储到相簿" -> "显示通知".
// "sharesheet" -> Download to temp dir and present iOS ShareSheet (requires Run In App).
// "icloud"     -> Download to iCloud Drive/Scriptable/Douyin and return the file path.
const OUTPUT_MODE = "url";
// Clean up the temporary video file after ShareSheet is dismissed (only used in "sharesheet" mode).
const CLEANUP_TEMP_FILE = true;

// Explicit in-memory ttwid store so cookies work reliably even in iOS Shortcuts/Siri
// where URLSession cookie persistence across requests/domains can be unreliable.
let SESSION_TTWID = null;

class DownloadError extends Error {
  constructor(message, context = {}) {
    super(message);
    this.name = "DownloadError";
    this.context = context;
  }
}

function cleanUrl(url) {
  return url.trim().replace(/["'()\[\]{}<>，。！？!?,]+$/g, "");
}

function waitMs(ms) {
  return new Promise(resolve => {
    // Scriptable does not always provide setTimeout (e.g. in Shortcuts/Siri).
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

function normalizeInput(value) {
  if (value == null) return null;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(v => normalizeInput(v) || "").join(" ").trim() || null;
  if (typeof value === "object") {
    if (value.url) return String(value.url);
    if (value.text) return String(value.text);
  }
  return String(value);
}

function findFirstUrl(text) {
  const normalized = normalizeInput(text);
  if (!normalized) return null;
  const urls = normalized.match(/https?:\/\/[^\s]+/g);
  if (!urls || urls.length === 0) return null;
  for (const u of urls) {
    const c = cleanUrl(u);
    if (c.includes("douyin.com") || c.includes("iesdouyin.com")) return c;
  }
  return cleanUrl(urls[0]);
}

function uiAllowed() {
  // When launched from Shortcuts with "Run In App" / "Always Run in App",
  // config.runsInApp is true even if config.runsWithSiri is also true.
  if (config.runsInApp || config.runsInActionExtension) return true;
  return !config.runsWithSiri && !config.runsInWidget;
}

function getHeader(resp, name) {
  if (!resp || !resp.headers) return null;
  const lower = name.toLowerCase();
  for (const k of Object.keys(resp.headers)) {
    if (k.toLowerCase() === lower) return resp.headers[k];
  }
  return null;
}

function extractCookieFromResponse(resp, cookieName) {
  if (!resp) return null;
  if (Array.isArray(resp.cookies)) {
    for (const c of resp.cookies) {
      if (c && c.name === cookieName && c.value) return c.value;
    }
  }
  const setCookie = getHeader(resp, "set-cookie");
  if (setCookie) {
    const raw = Array.isArray(setCookie) ? setCookie.join("; ") : String(setCookie);
    const re = new RegExp(`(?:^|[,;\\s])${cookieName}=([^;\\s,]+)`);
    const m = raw.match(re);
    if (m && m[1]) return m[1];
  }
  return null;
}

function captureSessionCookies(resp) {
  const ttwid = extractCookieFromResponse(resp, "ttwid");
  if (ttwid) SESSION_TTWID = ttwid;
}

function isDouyinPageHost(url) {
  return /^https?:\/\/([^/]+\.)?(?:iesdouyin|douyin)\.com(\/|$)/i.test(url || "");
}

function hasHeader(headers, name) {
  const lower = name.toLowerCase();
  for (const k of Object.keys(headers || {})) {
    if (k.toLowerCase() === lower) return true;
  }
  return false;
}

async function registerTtwid(timeoutSec = 10, force = false) {
  if (SESSION_TTWID && !force) return SESSION_TTWID;
  try {
    const req = new Request("https://ttwid.bytedance.com/ttwid/union/register/");
    req.method = "POST";
    req.timeoutInterval = timeoutSec;
    req.headers = {
      "User-Agent": MOBILE_UA,
      "Content-Type": "application/json",
      "Accept": "application/json,text/plain,*/*",
    };
    req.body = JSON.stringify({
      region: "cn",
      aid: 6383,
      needFid: false,
      service: "www.iesdouyin.com",
      migrate_info: { ticket: "", source: "node" },
      cbUrlProtocol: "https",
      union: true,
    });
    await req.loadString();
    captureSessionCookies(req.response);
  } catch (e) {}
  return SESSION_TTWID;
}

async function httpGet(url, timeoutSec = 20, headers = {}) {
  await jitterDelay();
  const req = new Request(url);
  req.method = "GET";
  const merged = Object.assign({}, DEFAULT_HEADERS, headers);
  if (SESSION_TTWID && isDouyinPageHost(url) && !hasHeader(merged, "Cookie")) {
    merged["Cookie"] = `ttwid=${SESSION_TTWID}`;
  }
  req.headers = merged;
  req.timeoutInterval = timeoutSec;
  let lastRedirectUrl = null;
  req.onRedirect = nextReq => {
    if (nextReq && nextReq.url) lastRedirectUrl = nextReq.url;
    return nextReq;
  };
  const body = await req.loadString();
  captureSessionCookies(req.response);
  const finalUrl = (req.response && req.response.url) || lastRedirectUrl || url;
  return { url: finalUrl, body, response: req.response };
}

async function postJson(url, payload, timeoutSec = 20, headers = {}) {
  await jitterDelay();
  const req = new Request(url);
  req.method = "POST";
  req.headers = Object.assign(
    {
      "Content-Type": "application/json",
      "Accept": "application/json,text/plain,*/*",
    },
    headers
  );
  req.timeoutInterval = timeoutSec;
  req.body = JSON.stringify(payload);
  const text = await req.loadString();
  return { text, response: req.response };
}

async function resolveViaServer(shareUrl) {
  if (!RESOLVER_ENDPOINTS || RESOLVER_ENDPOINTS.length === 0) return null;
  const endpoints = shuffle(RESOLVER_ENDPOINTS);
  const headers = {};
  if (RESOLVER_TOKEN) headers["Authorization"] = RESOLVER_TOKEN;

  let lastErr = null;
  for (const endpoint of endpoints) {
    try {
      const { text, response } = await postJson(
        endpoint,
        { url: shareUrl, platform: "douyin" },
        RESOLVER_TIMEOUT_SEC,
        headers
      );
      const status = response ? response.statusCode : null;
      if (status && status >= 400) {
        throw new DownloadError(`Resolver HTTP ${status}.`, { stage: "resolver", endpoint });
      }
      let payload = null;
      try {
        payload = JSON.parse(text);
      } catch (e) {
        payload = null;
      }
      if (payload && payload.error) {
        throw new DownloadError(`Resolver error: ${payload.error}`, { stage: "resolver", endpoint });
      }
      if (payload && Array.isArray(payload.urls) && payload.urls.length) {
        const urls = normalizeCandidateUrls(payload.urls);
        if (urls.length) return { urls, title: payload.title || null };
      }
      // If resolver returns plain text/HTML, try to extract URLs directly.
      const extracted = normalizeCandidateUrls(extractUrlsFromText(text));
      if (extracted.length) return { urls: extracted, title: payload?.title || null };
    } catch (e) {
      lastErr = e;
      continue;
    }
  }

  if (lastErr) throw lastErr;
  return null;
}

async function webViewFetch(url, tip) {
  if (!uiAllowed()) {
    throw new DownloadError(
      "Siri mode doesn't support interactive verification. Run this shortcut from the Shortcuts app or Scriptable app.",
      { stage: "webview" }
    );
  }
  const web = new WebView();
  await web.loadURL(url);
  if (tip) {
    const alert = new Alert();
    alert.title = "Douyin Verification";
    alert.message = tip;
    alert.addAction("Continue");
    await alert.present();
  }
  await web.present(true);
  const html = await web.evaluateJavaScript("document.documentElement.outerHTML");
  let currentUrl = null;
  try {
    currentUrl = await web.evaluateJavaScript("location.href");
  } catch (e) {
    currentUrl = url;
  }
  return { url: currentUrl || url, html };
}

function isLikelyDouyinPageUrl(u) {
  if (!u || !/^https?:\/\//i.test(u)) return false;
  if (!isDouyinPageHost(u)) return false;
  if (/\.(?:ico|css|js|png|jpe?g|gif|webp|svg|woff2?)(\?|$)/i.test(u)) return false;
  return /\/(?:share\/)?(?:video|note|slides)\/\d+|[?&](?:modal_id|aweme_id|item_id)=\d+/i.test(u);
}

function extractUrlFromHtml(html) {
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
      if (isLikelyDouyinPageUrl(candidate)) return candidate;
    }
  }
  return null;
}

function extractAwemeId(url, html) {
  if (url) {
    const urlPatterns = [
      /\/(?:share\/)?(?:video|note|slides)\/(\d+)/i,
      /[?&](?:modal_id|aweme_id|item_id)=(\d+)/i,
    ];
    for (const re of urlPatterns) {
      const m = url.match(re);
      if (m) return m[1];
    }
  }
  if (html) {
    const htmlPatterns = [
      /"(?:aweme_id|item_id|itemId|lastPath)"\s*:\s*"(\d{10,})"/,
      /\/(?:share\/)?(?:video|note|slides)\/(\d{10,})/i,
    ];
    for (const re of htmlPatterns) {
      const m = html.match(re);
      if (m) return m[1];
    }
  }
  return null;
}

async function resolveShareUrl(url) {
  const { url: finalUrl, body } = await httpGet(url, 20);
  if (extractAwemeId(finalUrl)) {
    return { url: finalUrl, html: body };
  }
  const redirect = extractUrlFromHtml(body);
  return { url: redirect || finalUrl, html: body };
}

function parseJsonScript(html, id) {
  const re = new RegExp(`id=["']${id}["'][^>]*>([\\s\\S]*?)<\\/script>`, "i");
  const m = html.match(re);
  if (!m) return null;
  let raw = m[1].trim();
  if (!raw) return null;
  if (id === "RENDER_DATA") {
    try { raw = decodeURIComponent(raw); } catch (e) {}
  }
  try { return JSON.parse(raw); } catch (e) { return null; }
}

function extractJsonObjectAfter(text, marker) {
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

function parseJsonVar(html, varName) {
  const raw = extractJsonObjectAfter(html, `window.${varName}`);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}

function isVideoUrl(u) {
  if (typeof u !== "string" || !u.startsWith("http")) return false;
  if (/\.(?:jpe?g|png|gif|webp|heic|svg|ico|css|js|mp3|m4a)(\?|$)/i.test(u)) return false;
  if (u.includes("douyinpic.com") || u.includes("douyinstatic.com")) return false;
  if (u.includes("aweme") && u.includes("play")) return true;
  if (u.includes("douyinvod.com") || u.includes("zjcdn.com")) return true;
  if (u.match(/\.mp4(\?|$)/i)) return true;
  return false;
}

function findUrlsInJson(obj, out) {
  if (!obj) return;
  if (Array.isArray(obj)) {
    obj.forEach(v => findUrlsInJson(v, out));
    return;
  }
  if (typeof obj === "object") {
    for (const key of ["url_list", "urlList"]) {
      if (Array.isArray(obj[key])) {
        obj[key].forEach(u => { if (isVideoUrl(u)) out.push(u); });
      }
    }
    Object.values(obj).forEach(v => findUrlsInJson(v, out));
  }
}

function findTitleInJson(obj) {
  if (!obj) return null;
  if (Array.isArray(obj)) {
    for (const v of obj) {
      const t = findTitleInJson(v);
      if (t) return t;
    }
    return null;
  }
  if (typeof obj === "object") {
    for (const k of ["desc", "share_title", "shareTitle", "title"]) {
      if (typeof obj[k] === "string" && obj[k].trim()) return obj[k].trim();
    }
    for (const v of Object.values(obj)) {
      const t = findTitleInJson(v);
      if (t) return t;
    }
  }
  return null;
}

function findVideoInfoRes(router) {
  if (!router || typeof router !== "object") return null;
  if (router.videoInfoRes && typeof router.videoInfoRes === "object") {
    return router.videoInfoRes;
  }
  if (router.loaderData && typeof router.loaderData === "object") {
    for (const val of Object.values(router.loaderData)) {
      if (val && typeof val === "object" && val.videoInfoRes && typeof val.videoInfoRes === "object") {
        return val.videoInfoRes;
      }
    }
  }
  return null;
}

function extractUrlsFromAwemeItem(item) {
  const urls = [];
  if (!item || typeof item !== "object") return urls;
  const video = item.video;
  if (video && typeof video === "object") {
    const addAddr = addr => {
      if (addr && Array.isArray(addr.url_list)) {
        for (const u of addr.url_list) {
          if (typeof u === "string" && u.startsWith("http")) urls.push(u);
        }
      }
    };
    addAddr(video.play_addr);
    addAddr(video.play_addr_h264);
    if (Array.isArray(video.bit_rate)) {
      for (const br of video.bit_rate) {
        if (br && br.play_addr) addAddr(br.play_addr);
      }
    }
    const uri = video.play_addr && video.play_addr.uri;
    if (typeof uri === "string" && uri.trim()) {
      urls.push(`https://aweme.snssdk.com/aweme/v1/play/?video_id=${encodeURIComponent(uri.trim())}&ratio=720p&line=0`);
    }
  }
  return Array.from(new Set(urls));
}

function inspectPageHtml(html) {
  const result = {
    videoUrls: [],
    title: null,
    hasVideoInfoRes: false,
    filterInfo: null,
    isImageNote: false,
  };
  if (!html) return result;

  const router = parseJsonVar(html, "_ROUTER_DATA");
  const videoInfoRes = findVideoInfoRes(router);
  if (videoInfoRes) {
    result.hasVideoInfoRes = true;
    const items = Array.isArray(videoInfoRes.item_list) ? videoInfoRes.item_list : [];
    if (items.length > 0) {
      const item = items[0];
      if (item && typeof item.desc === "string" && item.desc.trim()) {
        result.title = item.desc.trim();
      }
      const itemUrls = extractUrlsFromAwemeItem(item);
      if (itemUrls.length > 0) {
        result.videoUrls = itemUrls;
      } else if (Array.isArray(item.images) && item.images.length > 0) {
        result.isImageNote = true;
      }
    } else if (Array.isArray(videoInfoRes.filter_list) && videoInfoRes.filter_list.length > 0) {
      const f = videoInfoRes.filter_list[0] || {};
      result.filterInfo = {
        reason: f.filter_reason || null,
        notice: f.notice || null,
        detail: f.detail_msg || null,
      };
    }
  }

  if (!result.videoUrls.length && !result.filterInfo && !result.isImageNote) {
    const urls = [];
    const blobs = [
      parseJsonScript(html, "RENDER_DATA"),
      parseJsonScript(html, "SIGI_STATE"),
      parseJsonScript(html, "__NEXT_DATA__"),
      router,
      parseJsonVar(html, "_SSR_DATA"),
    ];
    for (const blob of blobs) {
      if (!blob) continue;
      if (!result.title) result.title = findTitleInJson(blob);
      findUrlsInJson(blob, urls);
    }
    result.videoUrls = Array.from(new Set(urls));
  }

  if (!result.title && router) {
    result.title = findTitleInJson(router);
  }
  return result;
}

function isStablePlayHost(u) {
  return /^https?:\/\/(?:aweme\.snssdk\.com|(?:www\.)?(?:iesdouyin|douyin)\.com)\//i.test(u || "");
}

function pickVideoUrls(urls) {
  const expanded = [];
  urls.forEach(u => {
    if (u.includes("playwm")) expanded.push(u.replace("playwm", "play"));
    expanded.push(u);
  });
  const unique = Array.from(new Set(expanded));
  // Prefer fixed-host URLs (e.g. aweme.snssdk.com) before dynamic CDN subdomains
  // so iOS Shortcuts only needs "始终允许" once for a single host.
  const stableNoWm = [];
  const otherNoWm = [];
  const stableWm = [];
  const otherWm = [];
  for (const u of unique) {
    const isWm = u.includes("playwm");
    const isStable = isStablePlayHost(u);
    if (!isWm && isStable) stableNoWm.push(u);
    else if (!isWm) otherNoWm.push(u);
    else if (isStable) stableWm.push(u);
    else otherWm.push(u);
  }
  return [...stableNoWm, ...otherNoWm, ...stableWm, ...otherWm];
}

function safeFilename(name) {
  return (name || "douyin_video")
    .replace(/[\\/:*?"<>|]+/g, "_")
    .replace(/[\r\n]+/g, " ")
    .trim()
    .slice(0, 80) || "douyin_video";
}

function toFileUrl(filePath) {
  const encoded = String(filePath)
    .split("/")
    .map(seg => encodeURIComponent(seg))
    .join("/");
  return `file://${encoded.startsWith("/") ? encoded : "/" + encoded}`;
}

function hasVideoDataSignals(html) {
  if (!html) return false;
  return (
    html.includes("videoInfoRes") ||
    html.includes("play_addr") ||
    html.includes("SIGI_STATE") ||
    html.includes("__NEXT_DATA__") ||
    html.includes("RENDER_DATA")
  );
}

function detectBlock(html) {
  if (!html || typeof html !== "string") return "Empty HTML response.";
  if (hasVideoDataSignals(html)) return null;

  const low = html.toLowerCase();
  const patterns = [
    "ttgcaptcha",
    "verifycenter",
    "captcha_container",
    "请完成安全验证",
    "访问过于频繁",
    "抱歉出错了",
  ];
  for (const p of patterns) {
    if (low.includes(p)) return `Detected security/error page (${p}).`;
  }
  if (low.includes("_$jsvmprt") || low.includes("__ac_nonce")) {
    return "Detected JS challenge page (ac_nonce).";
  }
  return null;
}

function diagnoseHtml(html) {
  if (!html) return null;
  return {
    hasRouter: html.includes("_ROUTER_DATA"),
    hasVideoInfoRes: html.includes("videoInfoRes"),
    hasSSR: html.includes("_SSR_DATA"),
    hasNext: html.includes("__NEXT_DATA__"),
    hasSigi: html.includes("SIGI_STATE"),
    hasRender: html.includes("RENDER_DATA"),
    hasErrorPage: html.includes("抱歉出错了"),
    hasTtwid: Boolean(SESSION_TTWID),
  };
}

async function fetchPageHtml(url, stageLabel) {
  if (USE_WEBVIEW_ALWAYS) {
    return await webViewFetch(url, `Please wait for the page to load (${stageLabel}), then tap Done.`);
  }
  const { url: finalUrl, body } = await httpGet(url, 20, { "Referer": "https://www.douyin.com/" });
  return { url: finalUrl, html: body };
}

async function probeVideoUrl(url, timeoutSec = 20, headers = {}) {
  await jitterDelay();
  const req = new Request(url);
  req.method = "GET";
  req.headers = Object.assign({}, DEFAULT_HEADERS, { "Range": "bytes=0-1" }, headers);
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

async function downloadData(url, timeoutSec = 40, headers = {}) {
  await jitterDelay();
  const req = new Request(url);
  req.method = "GET";
  req.headers = Object.assign({}, DEFAULT_HEADERS, headers);
  req.timeoutInterval = timeoutSec;
  const data = await req.load();
  return { data, response: req.response };
}

function formatError(err) {
  if (err instanceof DownloadError) {
    const ctx = err.context || {};
    const details = Object.keys(ctx).length ? ` Context: ${JSON.stringify(ctx)}` : "";
    return `${err.message}${details}`;
  }
  return `${err && err.message ? err.message : String(err)}`;
}

function shuffle(array) {
  const a = array.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function extractUrlsFromText(text) {
  if (!text) return [];
  const urls = text.match(/https?:\/\/[^\s"'<>]+/g) || [];
  return urls.map(cleanUrl);
}

function normalizeCandidateUrls(urls) {
  const filtered = urls.filter(isVideoUrl);
  return Array.from(new Set(filtered));
}

function formatFilterError(filterInfo) {
  const parts = [];
  if (filterInfo.notice) parts.push(filterInfo.notice);
  if (filterInfo.detail) parts.push(filterInfo.detail);
  if (!parts.length && filterInfo.reason) parts.push(filterInfo.reason);
  return `Video unavailable on Douyin: ${parts.join(" - ") || "filtered"}`;
}

async function main() {
  const input =
    normalizeInput(args.shortcutParameter) ||
    (args.urls && args.urls.length ? normalizeInput(args.urls[0]) : null) ||
    (args.plainTexts && args.plainTexts.length ? normalizeInput(args.plainTexts[0]) : null) ||
    (typeof Pasteboard !== "undefined" && typeof Pasteboard.pasteString === "function"
      ? normalizeInput(Pasteboard.pasteString())
      : null);

  if (!input) throw new DownloadError("No input provided.");

  const rawUrl = findFirstUrl(input);
  if (!rawUrl) throw new DownloadError("No URL found in input.");

  // Obtain a valid ttwid cookie up front so iesdouyin.com renders videoInfoRes in SSR.
  await registerTtwid(10, false);

  let resolverAttempted = false;
  let resolverResult = null;
  let resolverError = null;
  let resolverDownloadError = null;

  let { url: resolvedUrl, html: initialHtml } = await resolveShareUrl(rawUrl);
  let awemeId = extractAwemeId(resolvedUrl, initialHtml);

  // If the short link didn't yield an awemeId and hit a verification page, allow WebView fallback.
  if (!awemeId) {
    const block = detectBlock(initialHtml);
    if (block && USE_WEBVIEW_ON_BLOCK && uiAllowed()) {
      const tip =
        "Verification detected on the share page. Complete it in the web view, " +
        "then tap Done to continue.";
      const web = await webViewFetch(rawUrl, tip);
      resolvedUrl = web.url;
      initialHtml = web.html;
      awemeId = extractAwemeId(resolvedUrl, initialHtml);
    }
  }

  if (RESOLVER_PREFERRED && RESOLVER_ENDPOINTS && RESOLVER_ENDPOINTS.length) {
    resolverAttempted = true;
    try {
      resolverResult = await resolveViaServer(rawUrl);
      if (resolverResult && resolverResult.urls && resolverResult.urls.length) {
        try {
          await downloadFromResolved(resolverResult.urls, resolverResult.title);
          return;
        } catch (e) {
          resolverDownloadError = e;
        }
      }
    } catch (e) {
      resolverError = e;
    }
  }

  async function resolveLocal(skipInitial = false) {
    let title = null;
    let lastDiag = null;
    let lastHtml = null;
    let lastPageUrl = null;

    if (!skipInitial && initialHtml) {
      const initInfo = inspectPageHtml(initialHtml);
      lastDiag = diagnoseHtml(initialHtml);
      lastHtml = initialHtml;
      lastPageUrl = resolvedUrl;
      if (initInfo.title) title = initInfo.title;
      if (initInfo.videoUrls.length) {
        return { videoUrls: initInfo.videoUrls, title, lastDiag };
      }
      if (initInfo.filterInfo) {
        throw new DownloadError(formatFilterError(initInfo.filterInfo), {
          stage: "extract",
          awemeId: awemeId || null,
          filter: initInfo.filterInfo,
        });
      }
      if (initInfo.isImageNote) {
        throw new DownloadError("This Douyin link is an image/photo post (no video stream).", {
          stage: "extract",
          awemeId: awemeId || null,
        });
      }
    }

    const pages = [];
    // Trailing slash is important: iesdouyin.com sets ttwid and serves SSR reliably with `/`.
    if (awemeId) pages.push(`https://www.iesdouyin.com/share/video/${awemeId}/`);
    if (resolvedUrl && isLikelyDouyinPageUrl(resolvedUrl) && !pages.includes(resolvedUrl)) {
      pages.push(resolvedUrl);
    }
    if (awemeId) pages.push(`https://www.douyin.com/video/${awemeId}`);

    for (const p of pages) {
      try {
        if (!SESSION_TTWID) await registerTtwid(10, false);
        const hadTtwidBefore = Boolean(SESSION_TTWID);
        let page = await fetchPageHtml(p, "page");
        let info = inspectPageHtml(page.html);

        // If iesdouyin returned the empty shell without videoInfoRes, ensure a fresh ttwid and retry once.
        if (!info.videoUrls.length && !info.hasVideoInfoRes && p.includes("iesdouyin.com")) {
          if (hadTtwidBefore || !SESSION_TTWID) {
            await registerTtwid(10, true);
          }
          if (SESSION_TTWID) {
            page = await fetchPageHtml(p, "page-retry");
            info = inspectPageHtml(page.html);
          }
        }

        lastDiag = diagnoseHtml(page.html);
        lastHtml = page.html;
        lastPageUrl = page.url || p;

        if (!title && info.title) title = info.title;
        if (info.videoUrls.length) {
          return { videoUrls: info.videoUrls, title, lastDiag };
        }
        if (info.filterInfo) {
          throw new DownloadError(formatFilterError(info.filterInfo), {
            stage: "extract",
            awemeId: awemeId || null,
            filter: info.filterInfo,
          });
        }
        if (info.isImageNote) {
          throw new DownloadError("This Douyin link is an image/photo post (no video stream).", {
            stage: "extract",
            awemeId: awemeId || null,
          });
        }
      } catch (e) {
        if (e instanceof DownloadError) throw e;
        continue;
      }
    }

    // Last-resort interactive WebView fallback if all HTTP attempts were blocked.
    const block = detectBlock(lastHtml);
    if (block && USE_WEBVIEW_ON_BLOCK && uiAllowed()) {
      const targetUrl = awemeId
        ? `https://www.iesdouyin.com/share/video/${awemeId}/`
        : (lastPageUrl || rawUrl);
      const tip =
        "Verification detected. Please complete the verification in the web view, " +
        "then tap Done to continue.";
      const web = await webViewFetch(targetUrl, tip);
      const webInfo = inspectPageHtml(web.html);
      lastDiag = diagnoseHtml(web.html);
      if (!title && webInfo.title) title = webInfo.title;
      if (webInfo.videoUrls.length) {
        return { videoUrls: webInfo.videoUrls, title, lastDiag };
      }
      if (webInfo.filterInfo) {
        throw new DownloadError(formatFilterError(webInfo.filterInfo), {
          stage: "webview",
          awemeId: awemeId || null,
          filter: webInfo.filterInfo,
        });
      }
    }

    return { videoUrls: [], title, lastDiag };
  }

  async function downloadFromResolved(urls, titleOverride) {
    const candidates = pickVideoUrls(urls);
    const baseName = safeFilename(titleOverride || `douyin_${awemeId || Date.now()}`);

    const errors = [];
    const tried = new Set();
    let refreshCount = 0;
    let currentCandidates = candidates.slice();

    // Background mode ("url"): probe with a 2-byte Range request (low memory, no app switch)
    // and return the direct MP4 URL to Shortcuts for "获取 URL 内容" -> "存储到相簿".
    if (OUTPUT_MODE === "url") {
      let fallbackDirectUrl = null;
      while (true) {
        for (const u of currentCandidates) {
          if (tried.has(u)) continue;
          tried.add(u);
          try {
            const { url: finalUrl, data, response } = await probeVideoUrl(u, 20, {
              "Referer": "https://www.douyin.com/",
            });
            const status = response ? response.statusCode : null;
            if (status && status >= 400) {
              throw new DownloadError(`HTTP ${status} from video CDN.`, { url: u });
            }
            const ctype = (getHeader(response, "content-type") || "").toLowerCase();
            if (ctype && (ctype.includes("text/html") || ctype.includes("application/json") || ctype.includes("text/plain"))) {
              throw new DownloadError("Video URL returned non-video response (likely expired or blocked).", {
                url: u,
                contentType: ctype,
              });
            }
            const clen = getHeader(response, "content-length");
            if (!data || clen === "0" || (typeof data.length === "number" && data.length === 0)) {
              throw new DownloadError("Empty response body from video CDN.", { url: u });
            }
            // Prefer returning the fixed-host URL (e.g. aweme.snssdk.com) instead of the
            // redirected CDN edge subdomain (e.g. v5-gz-a.douyinvod.com), so iOS Shortcuts'
            // "始终允许" only needs to be granted once instead of per rotating CDN host.
            const directUrl = isStablePlayHost(u) ? u : (finalUrl || u);
            // Prefer URLs explicitly returning a video/* Content-Type so iOS Shortcuts recognizes MP4 cleanly.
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

        if (refreshCount >= MAX_REFRESH_RESOLVE) break;
        refreshCount += 1;
        const refreshed = await resolveLocal(true);
        if (!refreshed.videoUrls || !refreshed.videoUrls.length) break;
        const refreshedCandidates = pickVideoUrls(refreshed.videoUrls).filter(u => !tried.has(u));
        if (!refreshedCandidates.length) break;
        currentCandidates = refreshedCandidates;
      }

      throw new DownloadError("All candidate URLs failed.", { errors });
    }

    const useShareSheet = OUTPUT_MODE === "sharesheet";
    const fm = useShareSheet ? FileManager.local() : FileManager.iCloud();
    const baseDir = useShareSheet ? fm.temporaryDirectory() : fm.documentsDirectory();
    const dir = fm.joinPath(baseDir, "Douyin");
    if (!fm.fileExists(dir)) fm.createDirectory(dir, true);

    const outPath = fm.joinPath(dir, `${baseName}.mp4`);

    while (true) {
      for (const u of currentCandidates) {
        if (tried.has(u)) continue;
        tried.add(u);
        try {
          const { data, response } = await downloadData(u, 40, { "Referer": "https://www.douyin.com/" });
          const status = response ? response.statusCode : null;
          if (status && status >= 400) {
            throw new DownloadError(`HTTP ${status} from video CDN.`, { url: u });
          }
          const ctype = (getHeader(response, "content-type") || "").toLowerCase();
          if (ctype && (ctype.includes("text/html") || ctype.includes("application/json") || ctype.includes("text/plain"))) {
            throw new DownloadError("Video URL returned non-video response (likely expired or blocked).", {
              url: u,
              contentType: ctype,
            });
          }
          const clen = getHeader(response, "content-length");
          if (!data || clen === "0" || (typeof data.length === "number" && data.length === 0)) {
            throw new DownloadError("Empty response body from video CDN.", { url: u });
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
            Script.setShortcutOutput(`DONE: ${baseName}.mp4`);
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

      if (refreshCount >= MAX_REFRESH_RESOLVE) break;
      refreshCount += 1;
      const refreshed = await resolveLocal(true);
      if (!refreshed.videoUrls || !refreshed.videoUrls.length) break;
      const refreshedCandidates = pickVideoUrls(refreshed.videoUrls).filter(u => !tried.has(u));
      if (!refreshedCandidates.length) break;
      currentCandidates = refreshedCandidates;
    }

    throw new DownloadError("All candidate URLs failed.", { errors });
  }

  const local = await resolveLocal(false);
  if (!local.videoUrls.length) {
    if (!resolverAttempted && RESOLVER_ENDPOINTS && RESOLVER_ENDPOINTS.length) {
      resolverAttempted = true;
      try {
        const remote = await resolveViaServer(rawUrl);
        if (remote && remote.urls && remote.urls.length) {
          return await downloadFromResolved(remote.urls, remote.title);
        }
      } catch (e) {
        resolverError = e;
      }
    }
    throw new DownloadError("Failed to extract video URL.", {
      stage: "extract",
      awemeId: awemeId || null,
      pageSignals: local.lastDiag || null,
      resolverError: resolverError ? formatError(resolverError) : null,
      resolverDownloadError: resolverDownloadError ? formatError(resolverDownloadError) : null,
    });
  }

  await downloadFromResolved(local.videoUrls, local.title);
}

try {
  await main();
} catch (err) {
  const msg = formatError(err);
  console.error(msg);
  Script.setShortcutOutput(`ERROR: ${msg}`);
}

Script.complete();
