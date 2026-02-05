// BilibiliDownload.js (Scriptable) - similar flow to Douyin downloader
const MOBILE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) " +
  "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

const DEFAULT_HEADERS = {
  "User-Agent": MOBILE_UA,
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
  "Accept-Encoding": "identity",
  "Connection": "close",
  "Referer": "https://www.bilibili.com/",
};

// If a video only provides DASH streams, choose behavior:
// "error" -> fail with message
// "video-only" -> download video-only (no audio)
// "separate" -> save video and audio separately, return an error with paths
const DASH_FALLBACK_MODE = "error";

// If the video has multiple segments in durl:
// "error" -> fail
// "separate" -> save each segment separately and return an error with paths
const MULTI_PART_MODE = "error";

// Reduce bursty traffic to avoid triggering anti-bot rules.
const REQUEST_JITTER_MS = [150, 450];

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
  const low = min || 0;
  const high = max || min || 0;
  const ms = low + Math.random() * (high - low);
  if (ms > 0) await waitMs(ms);
}

function cleanUrl(url) {
  return url.trim().replace(/["'()\[\]{}<>，。！？!?,]+$/g, "");
}

function findFirstUrl(text) {
  if (!text) return null;
  const urls = text.match(/https?:\/\/[^\s]+/g);
  if (!urls || urls.length === 0) return null;
  for (const u of urls) {
    const c = cleanUrl(u);
    if (c.includes("bilibili.com") || c.includes("b23.tv") || c.includes("bili2233.cn")) return c;
  }
  return cleanUrl(urls[0]);
}

function getQueryParam(url, key) {
  try {
    const q = url.split("?")[1] || "";
    const params = q.split("&");
    for (const p of params) {
      const [k, v] = p.split("=");
      if (k === key) return v ? decodeURIComponent(v) : "";
    }
  } catch (e) {}
  return null;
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

async function httpGetBinary(url, timeoutSec = 30, headers = {}) {
  await jitterDelay();
  const req = new Request(url);
  req.method = "GET";
  req.headers = Object.assign({}, DEFAULT_HEADERS, headers);
  req.timeoutInterval = timeoutSec;
  const data = await req.load();
  return { data, response: req.response };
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

function hasVideoDataSignals(html) {
  return html.includes("__playinfo__") || html.includes("__INITIAL_STATE__");
}

function detectBlock(html) {
  if (!html || typeof html !== "string") return "Empty HTML response.";
  if (hasVideoDataSignals(html)) return null;
  const low = html.toLowerCase();
  const patterns = ["captcha", "geetest", "verify", "security", "risk", "unusual", "robot"];
  for (const p of patterns) {
    if (low.includes(p)) return `Detected security/verification page (${p}).`;
  }
  return null;
}

function extractBvid(url, html) {
  const m = url.match(/\/BV([0-9A-Za-z]+)\b/);
  if (m) return `BV${m[1]}`;
  const q = getQueryParam(url, "bvid");
  if (q) return q;
  if (html) {
    const hm = html.match(/\"bvid\"\s*:\s*\"(BV[0-9A-Za-z]+)\"/);
    if (hm) return hm[1];
  }
  return null;
}

function extractAid(url, html) {
  const m = url.match(/\/av(\d+)\b/);
  if (m) return m[1];
  const q = getQueryParam(url, "aid");
  if (q) return q;
  if (html) {
    const hm = html.match(/\"aid\"\s*:\s*(\d+)/);
    if (hm) return hm[1];
  }
  return null;
}

function extractTitleFromState(state) {
  const vd = state?.videoData;
  if (vd?.title) return vd.title;
  if (state?.h1Title) return state.h1Title;
  return null;
}

function getCidFromState(state, pageIndex) {
  const vd = state?.videoData;
  if (!vd) return null;
  if (Array.isArray(vd.pages) && vd.pages.length) {
    const idx = Math.min(Math.max(pageIndex, 1), vd.pages.length) - 1;
    return vd.pages[idx]?.cid || vd.cid || null;
  }
  return vd.cid || null;
}

function getBestDashItem(list) {
  if (!Array.isArray(list) || !list.length) return null;
  return list.reduce((a, b) => (a.bandwidth || 0) > (b.bandwidth || 0) ? a : b);
}

function getPlayInfoFromHtml(html) {
  return parseJsonVar(html, "__playinfo__");
}

function getInitialStateFromHtml(html) {
  return parseJsonVar(html, "__INITIAL_STATE__");
}

function getHeader(resp, name) {
  if (!resp || !resp.headers) return null;
  const lower = name.toLowerCase();
  for (const k of Object.keys(resp.headers)) {
    if (k.toLowerCase() === lower) return resp.headers[k];
  }
  return null;
}

function safeFilename(name) {
  return (name || "bilibili_video")
    .replace(/[\\/:*?"<>|]+/g, "_")
    .trim()
    .slice(0, 80);
}

function formatError(err) {
  if (err instanceof DownloadError) {
    const ctx = err.context || {};
    const details = Object.keys(ctx).length ? ` Context: ${JSON.stringify(ctx)}` : "";
    return `${err.message}${details}`;
  }
  return `${err && err.message ? err.message : String(err)}`;
}

async function fetchViewInfo(bvid, aid) {
  const url = bvid
    ? `https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`
    : `https://api.bilibili.com/x/web-interface/view?aid=${aid}`;
  const { body } = await httpGet(url, 20, { "Referer": "https://www.bilibili.com/" });
  const data = JSON.parse(body);
  if (data.code !== 0) {
    throw new DownloadError(`View API error: ${data.message || data.code}`, { stage: "view" });
  }
  return data.data;
}

async function fetchPlayUrl(bvid, cid, qn, fnval) {
  const url = `https://api.bilibili.com/x/player/playurl?bvid=${bvid}&cid=${cid}&qn=${qn}&fnval=${fnval}`;
  const { body } = await httpGet(url, 20, { "Referer": "https://www.bilibili.com/" });
  const data = JSON.parse(body);
  if (data.code !== 0) {
    throw new DownloadError(`Playurl API error: ${data.message || data.code}`, { stage: "playurl" });
  }
  return data.data;
}

async function downloadSingleUrl(candidates, outPath, referer) {
  let lastErr = null;
  for (const url of candidates) {
    try {
      const { data, response } = await httpGetBinary(url, 40, { "Referer": referer });
      const status = response ? response.statusCode : null;
      if (status && status >= 400) {
        throw new DownloadError(`HTTP ${status} from CDN.`, { url });
      }
      const ctype = getHeader(response, "content-type") || "";
      if (ctype && ctype.includes("text/html")) {
        throw new DownloadError("URL returned HTML (likely expired or blocked).", { url, contentType: ctype });
      }
      if (!data || data.length === 0) {
        throw new DownloadError("Empty response body from CDN.", { url });
      }
      const fm = FileManager.iCloud();
      fm.write(outPath, data);
      await fm.downloadFileFromiCloud(outPath);
      return;
    } catch (e) {
      lastErr = e;
      continue;
    }
  }
  throw lastErr || new DownloadError("All candidate URLs failed.");
}

async function main() {
  const input =
    (args.shortcutParameter ?? null) ||
    (args.urls && args.urls.length ? args.urls[0] : null) ||
    (args.plainTexts && args.plainTexts.length ? args.plainTexts[0] : null);

  if (!input) throw new DownloadError("No input provided.");

  const rawUrl = findFirstUrl(input);
  if (!rawUrl) throw new DownloadError("No URL found in input.");

  // Resolve short links
  let { url: resolvedUrl, html: initialHtml } = await resolveShareUrl(rawUrl);
  let block = detectBlock(initialHtml);
  if (block) throw new DownloadError(block, { stage: "resolve" });

  const pageIndex = parseInt(getQueryParam(resolvedUrl, "p") || "1", 10) || 1;

  // Fetch the video page to get playinfo + state
  let pageHtml = initialHtml;
  if (!hasVideoDataSignals(pageHtml)) {
    const page = await httpGet(resolvedUrl, 20, { "Referer": "https://www.bilibili.com/" });
    pageHtml = page.body;
  }

  block = detectBlock(pageHtml);
  if (block) throw new DownloadError(block, { stage: "page" });

  const initialState = getInitialStateFromHtml(pageHtml);
  const playInfoRaw = getPlayInfoFromHtml(pageHtml);

  let bvid = extractBvid(resolvedUrl, pageHtml);
  let aid = extractAid(resolvedUrl, pageHtml);

  let title = extractTitleFromState(initialState);
  let cid = getCidFromState(initialState, pageIndex);

  if ((!bvid && !aid) || !cid) {
    const view = await fetchViewInfo(bvid, aid);
    bvid = bvid || view.bvid;
    aid = aid || String(view.aid);
    title = title || view.title;
    if (view.pages && view.pages.length) {
      const idx = Math.min(Math.max(pageIndex, 1), view.pages.length) - 1;
      cid = view.pages[idx].cid;
    } else {
      cid = view.cid || cid;
    }
  }

  if (!bvid) throw new DownloadError("Failed to resolve bvid.", { url: resolvedUrl });
  if (!cid) throw new DownloadError("Failed to resolve cid.", { bvid });

  let playInfo = playInfoRaw ? playInfoRaw.data || playInfoRaw : null;

  if (!playInfo) {
    // Try API for progressive (durl)
    playInfo = await fetchPlayUrl(bvid, cid, 80, 0);
  }

  // Prefer durl (progressive) for single-file download
  if (playInfo && Array.isArray(playInfo.durl) && playInfo.durl.length) {
    if (playInfo.durl.length > 1 && MULTI_PART_MODE === "error") {
      throw new DownloadError("Video has multiple segments; cannot merge on iPhone.", {
        segments: playInfo.durl.length,
        hint: "Set MULTI_PART_MODE=\"separate\" to save parts individually.",
      });
    }

    const fm = FileManager.iCloud();
    const dir = fm.joinPath(fm.documentsDirectory(), "Bilibili");
    if (!fm.fileExists(dir)) fm.createDirectory(dir);

    const baseName = safeFilename(title || `bilibili_${bvid}`);

    if (playInfo.durl.length === 1) {
      const d = playInfo.durl[0];
      const urls = [d.url].concat(d.backup_url || []);
      const outPath = fm.joinPath(dir, `${baseName}.mp4`);
      await downloadSingleUrl(urls, outPath, "https://www.bilibili.com/");
      Script.setShortcutOutput(outPath);
      return;
    }

    if (MULTI_PART_MODE === "separate") {
      const paths = [];
      for (let i = 0; i < playInfo.durl.length; i++) {
        const d = playInfo.durl[i];
        const urls = [d.url].concat(d.backup_url || []);
        const outPath = fm.joinPath(dir, `${baseName}.part${i + 1}.mp4`);
        await downloadSingleUrl(urls, outPath, "https://www.bilibili.com/");
        paths.push(outPath);
      }
      throw new DownloadError("Saved as multiple segments. Merge on desktop.", { paths });
    }
  }

  // If no durl, try DASH
  if (!playInfo || !playInfo.dash) {
    playInfo = await fetchPlayUrl(bvid, cid, 80, 16);
  }

  if (playInfo && playInfo.dash) {
    const dash = playInfo.dash;
    const video = getBestDashItem(dash.video || []);
    const audio = getBestDashItem(dash.audio || []);

    if (!video) throw new DownloadError("No DASH video stream found.");

    const videoUrls = [video.baseUrl || video.base_url].concat(video.backupUrl || video.backup_url || []);
    const audioUrls = audio
      ? [audio.baseUrl || audio.base_url].concat(audio.backupUrl || audio.backup_url || [])
      : [];

    const fm = FileManager.iCloud();
    const dir = fm.joinPath(fm.documentsDirectory(), "Bilibili");
    if (!fm.fileExists(dir)) fm.createDirectory(dir);

    const baseName = safeFilename(title || `bilibili_${bvid}`);

    if (DASH_FALLBACK_MODE === "video-only") {
      const outPath = fm.joinPath(dir, `${baseName}.mp4`);
      await downloadSingleUrl(videoUrls, outPath, "https://www.bilibili.com/");
      Script.setShortcutOutput(outPath);
      return;
    }

    if (DASH_FALLBACK_MODE === "separate") {
      const videoPath = fm.joinPath(dir, `${baseName}.video.mp4`);
      await downloadSingleUrl(videoUrls, videoPath, "https://www.bilibili.com/");
      let audioPath = null;
      if (audioUrls.length) {
        audioPath = fm.joinPath(dir, `${baseName}.audio.m4a`);
        await downloadSingleUrl(audioUrls, audioPath, "https://www.bilibili.com/");
      }
      throw new DownloadError("Saved video/audio separately. Merge on desktop.", {
        videoPath,
        audioPath,
      });
    }

    throw new DownloadError(
      "Only DASH streams are available; cannot produce a single file on iPhone.",
      { hint: "Set DASH_FALLBACK_MODE=\"video-only\" or \"separate\"." }
    );
  }

  throw new DownloadError("Failed to extract any playable URL.");
}

try {
  await main();
} catch (err) {
  const msg = formatError(err);
  console.error(msg);
  Script.setShortcutOutput(`ERROR: ${msg}`);
}

Script.complete();
