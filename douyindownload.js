// DouyinDownload.js (Scriptable) - improved error reporting
const MOBILE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) " +
  "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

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
const REQUEST_JITTER_MS = [200, 600];
// If video URLs expire, re-resolve once and retry.
const MAX_REFRESH_RESOLVE = 1;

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
    // Fallback: no wait available.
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

function findFirstUrl(text) {
  if (!text) return null;
  const urls = text.match(/https?:\/\/[^\s]+/g);
  if (!urls || urls.length === 0) return null;
  for (const u of urls) {
    const c = cleanUrl(u);
    if (c.includes("douyin.com") || c.includes("iesdouyin.com")) return c;
  }
  return cleanUrl(urls[0]);
}

function uiAllowed() {
  // Siri + widgets do not allow alerts or WebView presentation.
  return !config.runsWithSiri && !config.runsInWidget;
}

async function httpGet(url, timeoutSec = 20, headers = {}) {
  await jitterDelay();
  const req = new Request(url);
  req.method = "GET";
  req.headers = Object.assign({}, DEFAULT_HEADERS, headers);
  req.timeoutInterval = timeoutSec;
  const body = await req.loadString();
  const finalUrl = req.response && req.response.url ? req.response.url : url;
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

async function fetchPageHtml(url, stageLabel) {
  if (USE_WEBVIEW_ALWAYS) {
    return await webViewFetch(url, `Please wait for the page to load (${stageLabel}), then tap Done.`);
  }
  const { url: finalUrl, body } = await httpGet(url, 20, { "Referer": "https://www.douyin.com/" });
  const blocked = detectBlock(body);
  if (blocked && USE_WEBVIEW_ON_BLOCK) {
    if (!uiAllowed()) {
      throw new DownloadError(
        "Verification required, but Siri mode doesn't allow UI. Run the shortcut from the Shortcuts app or Scriptable.",
        { stage: stageLabel, page: finalUrl }
      );
    }
    const tip =
      "Verification detected. Please complete the verification in the web view, " +
      "then tap Done to continue.";
    const web = await webViewFetch(finalUrl, tip);
    const stillBlocked = detectBlock(web.html);
    if (stillBlocked) {
      throw new DownloadError("Verification not completed or still blocked.", {
        stage: stageLabel,
        page: web.url,
      });
    }
    return web;
  }
  if (blocked) {
    throw new DownloadError(blocked, { stage: stageLabel, page: finalUrl });
  }
  return { url: finalUrl, html: body };
}

function extractUrlFromHtml(html) {
  if (!html) return null;
  const patterns = [
    /href="(https?:\/\/[^\"]+)"/i,
    /url=\s*(https?:\/\/[^"'>\s]+)/i,
    /location\.href\s*=\s*['"](https?:\/\/[^'"]+)['"]/i,
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m) return cleanUrl(m[1]);
  }
  return null;
}

async function resolveShareUrl(url) {
  const { url: finalUrl, body } = await httpGet(url, 20);
  const redirect = extractUrlFromHtml(body);
  return { url: redirect || finalUrl, html: body };
}

function extractAwemeId(url, html) {
  const patterns = [
    /\/video\/(\d+)/,
    /\/share\/video\/(\d+)/,
    /aweme_id=(\d+)/,
    /item_id=(\d+)/,
  ];
  for (const re of patterns) {
    const m = url.match(re);
    if (m) return m[1];
  }
  if (html) {
    for (const re of [/\"aweme_id\"\s*:\s*\"(\d+)\"/, /\"item_id\"\s*:\s*\"(\d+)\"/]) {
      const m = html.match(re);
      if (m) return m[1];
    }
  }
  return null;
}

function parseJsonScript(html, id) {
  const re = new RegExp(`id=\"${id}\"[^>]*>([\\s\\S]*?)<\\/script>`, "i");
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
  if (u.includes("aweme") && u.includes("play")) return true;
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
    if (Array.isArray(obj.url_list)) {
      obj.url_list.forEach(u => { if (isVideoUrl(u)) out.push(u); });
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

function extractVideoUrlsFromHtml(html) {
  const urls = [];
  const render = parseJsonScript(html, "RENDER_DATA");
  if (render) findUrlsInJson(render, urls);
  const sigi = parseJsonScript(html, "SIGI_STATE");
  if (sigi) findUrlsInJson(sigi, urls);
  const next = parseJsonScript(html, "__NEXT_DATA__");
  if (next) findUrlsInJson(next, urls);
  const router = parseJsonVar(html, "_ROUTER_DATA");
  if (router) findUrlsInJson(router, urls);
  const ssr = parseJsonVar(html, "_SSR_DATA");
  if (ssr) findUrlsInJson(ssr, urls);

  return Array.from(new Set(urls));
}

function extractTitleFromHtml(html) {
  const render = parseJsonScript(html, "RENDER_DATA");
  let t = render ? findTitleInJson(render) : null;
  if (t) return t;
  const sigi = parseJsonScript(html, "SIGI_STATE");
  t = sigi ? findTitleInJson(sigi) : null;
  if (t) return t;
  const next = parseJsonScript(html, "__NEXT_DATA__");
  t = next ? findTitleInJson(next) : null;
  if (t) return t;
  const router = parseJsonVar(html, "_ROUTER_DATA");
  t = router ? findTitleInJson(router) : null;
  if (t) return t;
  const ssr = parseJsonVar(html, "_SSR_DATA");
  t = ssr ? findTitleInJson(ssr) : null;
  return t;
}

function pickVideoUrls(urls) {
  const ordered = [];
  urls.forEach(u => {
    if (u.includes("playwm")) ordered.push(u.replace("playwm", "play"));
    ordered.push(u);
  });
  return Array.from(new Set(ordered));
}

function safeFilename(name) {
  return (name || "douyin_video")
    .replace(/[\\/:*?"<>|]+/g, "_")
    .trim()
    .slice(0, 80);
}

function hasVideoDataSignals(html) {
  return (
    html.includes("_ROUTER_DATA") ||
    html.includes("_SSR_DATA") ||
    html.includes("SIGI_STATE") ||
    html.includes("__NEXT_DATA__") ||
    html.includes("RENDER_DATA")
  );
}

function detectBlock(html) {
  if (!html || typeof html !== "string") return "Empty HTML response.";
  // If we already see data blobs, don't treat as blocked.
  if (hasVideoDataSignals(html)) return null;

  const low = html.toLowerCase();
  const patterns = [
    "ttgcaptcha",
    "verifycenter",
    "captcha",
    "verify",
    "sec_sdk",
    "security",
    "risk",
    "robot",
    "unusual",
  ];
  for (const p of patterns) {
    if (low.includes(p)) return `Detected security/verification page (${p}).`;
  }
  return null;
}

function diagnoseHtml(html) {
  return {
    hasRouter: html.includes("_ROUTER_DATA"),
    hasSSR: html.includes("_SSR_DATA"),
    hasNext: html.includes("__NEXT_DATA__"),
    hasSigi: html.includes("SIGI_STATE"),
    hasRender: html.includes("RENDER_DATA"),
    hasAwemeId: /aweme_id\"\s*:\s*\"\d+\"/.test(html) || /item_id\"\s*:\s*\"\d+\"/.test(html),
  };
}

async function downloadData(url, timeoutSec = 30, headers = {}) {
  await jitterDelay();
  const req = new Request(url);
  req.method = "GET";
  req.headers = Object.assign({}, DEFAULT_HEADERS, headers);
  req.timeoutInterval = timeoutSec;
  const data = await req.load();
  return { data, response: req.response };
}

function getHeader(resp, name) {
  if (!resp || !resp.headers) return null;
  const lower = name.toLowerCase();
  for (const k of Object.keys(resp.headers)) {
    if (k.toLowerCase() === lower) return resp.headers[k];
  }
  return null;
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

async function main() {
  const input =
    (args.shortcutParameter ?? null) ||
    (args.urls && args.urls.length ? args.urls[0] : null) ||
    (args.plainTexts && args.plainTexts.length ? args.plainTexts[0] : null);

  if (!input) throw new DownloadError("No input provided.");

  const rawUrl = findFirstUrl(input);
  if (!rawUrl) throw new DownloadError("No URL found in input.");

  // Warm-up (ignore errors)
  try { await httpGet("https://www.douyin.com/", 10); } catch (e) {}

  let resolverAttempted = false;
  let resolverResult = null;
  let resolverError = null;
  let resolverDownloadError = null;

  let { url: resolvedUrl, html: initialHtml } = await resolveShareUrl(rawUrl);
  let awemeId = extractAwemeId(resolvedUrl, initialHtml);
  let block = detectBlock(initialHtml);
  if (block && USE_WEBVIEW_ON_BLOCK) {
    if (!uiAllowed()) {
      // Try remote resolver as a last resort in Siri mode.
      if (resolverResult && resolverResult.urls && resolverResult.urls.length) {
        try {
          await downloadFromResolved(resolverResult.urls, resolverResult.title);
          return;
        } catch (e) {
          resolverDownloadError = e;
        }
      }
      if (!resolverAttempted && RESOLVER_ENDPOINTS && RESOLVER_ENDPOINTS.length) {
        resolverAttempted = true;
        try {
          const remote = await resolveViaServer(rawUrl);
          if (remote && remote.urls && remote.urls.length) {
            await downloadFromResolved(remote.urls, remote.title);
            return;
          }
        } catch (e) {
          resolverError = e;
        }
      }
      throw new DownloadError(
        "Verification required, but Siri mode doesn't allow UI. Run the shortcut from the Shortcuts app or Scriptable.",
        {
          stage: "resolve",
          resolverError: resolverError ? formatError(resolverError) : null,
          resolverDownloadError: resolverDownloadError ? formatError(resolverDownloadError) : null,
        }
      );
    }
    const tip =
      "Verification detected on the share page. Complete it in the web view, " +
      "then tap Done to continue.";
    const web = await webViewFetch(rawUrl, tip);
    resolvedUrl = web.url;
    initialHtml = web.html;
    awemeId = extractAwemeId(resolvedUrl, initialHtml);
    block = detectBlock(initialHtml);
  }
  if (block) throw new DownloadError(block, { stage: "resolve" });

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

  async function resolveLocal() {
    const pages = [];
    if (awemeId) pages.push(`https://www.iesdouyin.com/share/video/${awemeId}`);
    if (resolvedUrl) pages.push(resolvedUrl);
    if (awemeId) pages.push(`https://www.douyin.com/video/${awemeId}`);

    let videoUrls = [];
    let title = null;
    let lastDiag = null;

    for (const p of pages) {
      try {
        const page = await fetchPageHtml(p, "page");
        if (!title) title = extractTitleFromHtml(page.html);
        const urls = extractVideoUrlsFromHtml(page.html);
        lastDiag = diagnoseHtml(page.html);
        if (urls.length) { videoUrls = urls; break; }
      } catch (e) {
        if (e instanceof DownloadError) throw e;
        continue;
      }
    }
    return { videoUrls, title, lastDiag };
  }

  async function downloadFromResolved(urls, titleOverride) {
    const candidates = pickVideoUrls(urls);
    const baseName = safeFilename(titleOverride || `douyin_${awemeId || Date.now()}`);
    const fm = FileManager.iCloud();
    const dir = fm.joinPath(fm.documentsDirectory(), "Douyin");
    if (!fm.fileExists(dir)) fm.createDirectory(dir);

    const outPath = fm.joinPath(dir, `${baseName}.mp4`);

    const errors = [];
    const tried = new Set();
    let refreshCount = 0;
    let currentCandidates = candidates.slice();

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
          const ctype = getHeader(response, "content-type") || "";
          if (ctype && ctype.includes("text/html")) {
            throw new DownloadError("Video URL returned HTML (likely expired or blocked).", {
              url: u,
              contentType: ctype,
            });
          }
          if (!data || data.length === 0) {
            throw new DownloadError("Empty response body from video CDN.", { url: u });
          }
          fm.write(outPath, data);
          await fm.downloadFileFromiCloud(outPath);
          Script.setShortcutOutput(outPath);
          return;
        } catch (e) {
          errors.push(formatError(e));
        }
      }

      if (refreshCount >= MAX_REFRESH_RESOLVE) break;
      refreshCount += 1;
      const refreshed = await resolveLocal();
      if (!refreshed.videoUrls || !refreshed.videoUrls.length) break;
      const refreshedCandidates = pickVideoUrls(refreshed.videoUrls).filter(u => !tried.has(u));
      if (!refreshedCandidates.length) break;
      currentCandidates = refreshedCandidates;
    }

    throw new DownloadError("All candidate URLs failed.", { errors });
  }

  const local = await resolveLocal();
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
