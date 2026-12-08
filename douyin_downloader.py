#!/usr/bin/env python3
import argparse
import html
import http.cookiejar as cookiejar
import json
import re
import sys
import time
import webbrowser
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import quote, unquote
from urllib.request import HTTPCookieProcessor, Request, build_opener

MOBILE_UA = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) "
    "AppleWebKit/605.1.15 (KHTML, like Gecko) "
    "Version/18.0 Mobile/15E148 Safari/604.1"
)

DEFAULT_HEADERS = {
    "User-Agent": MOBILE_UA,
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    "Connection": "close",
    "Accept-Encoding": "identity",
}

COOKIE_JAR = cookiejar.CookieJar()
OPENER = build_opener(HTTPCookieProcessor(COOKIE_JAR))
SESSION_TTWID = None


def is_douyin_page_host(url):
    return bool(re.match(r"^https?://([^/]+\.)?(?:iesdouyin|douyin)\.com(?:/|$)", url or "", re.I))


def capture_ttwid(resp_headers):
    global SESSION_TTWID
    if resp_headers is not None:
        set_cookies = resp_headers.get_all("Set-Cookie") or []
        for header in set_cookies:
            m = re.search(r"(?:^|[;,\s])ttwid=([^;\s,]+)", header)
            if m:
                SESSION_TTWID = m.group(1)
                return SESSION_TTWID
    for c in COOKIE_JAR:
        if c.name == "ttwid" and c.value:
            SESSION_TTWID = c.value
            return SESSION_TTWID
    return SESSION_TTWID


def register_ttwid(timeout=10, force=False):
    global SESSION_TTWID
    if SESSION_TTWID and not force:
        return SESSION_TTWID
    payload = json.dumps(
        {
            "region": "cn",
            "aid": 6383,
            "needFid": False,
            "service": "www.iesdouyin.com",
            "migrate_info": {"ticket": "", "source": "node"},
            "cbUrlProtocol": "https",
            "union": True,
        }
    ).encode("utf-8")
    req = Request(
        "https://ttwid.bytedance.com/ttwid/union/register/",
        data=payload,
        headers={
            "User-Agent": MOBILE_UA,
            "Content-Type": "application/json",
            "Accept": "application/json,text/plain,*/*",
        },
    )
    try:
        with OPENER.open(req, timeout=timeout) as resp:
            resp.read()
            capture_ttwid(resp.headers)
    except Exception:
        pass
    return SESSION_TTWID


def http_get(url, timeout=15, headers=None):
    req_headers = dict(DEFAULT_HEADERS)
    if headers:
        req_headers.update(headers)
    if SESSION_TTWID and is_douyin_page_host(url) and not any(k.lower() == "cookie" for k in req_headers):
        req_headers["Cookie"] = f"ttwid={SESSION_TTWID}"
    req = Request(url, headers=req_headers)
    with OPENER.open(req, timeout=timeout) as resp:
        data = resp.read()
        capture_ttwid(resp.headers)
        return resp.geturl(), resp.getcode(), resp.headers, data


def find_first_url(text):
    if not text:
        return None
    text = html.unescape(text)
    urls = re.findall(r"https?://[^\s]+", text)
    if not urls:
        return None
    # Prefer Douyin-related URLs if present.
    for u in urls:
        cleaned = clean_url(u)
        if any(d in cleaned for d in ("douyin.com", "iesdouyin.com")):
            return cleaned
    return clean_url(urls[0])


def clean_url(url):
    url = url.strip()
    # Strip common trailing punctuation copied with share text.
    url = url.strip("\"'()[]{}<>，。！？!?,")
    return url


def is_likely_douyin_page_url(url):
    if not url or not is_douyin_page_host(url):
        return False
    if re.search(r"\.(?:ico|css|js|png|jpe?g|gif|webp|svg|woff2?)(?:\?|$)", url, re.I):
        return False
    return bool(
        re.search(r"/(?:share/)?(?:video|note|slides)/\d+|[?&](?:modal_id|aweme_id|item_id)=\d+", url, re.I)
    )


def extract_url_from_html(html_text):
    if not html_text:
        return None
    html_text = html.unescape(html_text)
    patterns = [
        r'<a\b[^>]*\bhref=["\'](https?://[^"\']+)["\']',
        r"url=\s*(https?://[^\"'>\s]+)",
        r"location\.href\s*=\s*['\"](https?://[^'\"]+)",
    ]
    for pat in patterns:
        for m in re.finditer(pat, html_text, re.IGNORECASE):
            candidate = clean_url(m.group(1))
            if is_likely_douyin_page_url(candidate):
                return candidate
    return None


def extract_aweme_id(url, html_text=None):
    if url:
        patterns = [
            r"/(?:share/)?(?:video|note|slides)/(\d+)",
            r"[?&](?:modal_id|aweme_id|item_id)=(\d+)",
        ]
        for pat in patterns:
            m = re.search(pat, url, re.I)
            if m:
                return m.group(1)
    if html_text:
        for pat in [
            r'"(?:aweme_id|item_id|itemId|lastPath)"\s*:\s*"(\d{10,})"',
            r"/(?:share/)?(?:video|note|slides)/(\d{10,})",
        ]:
            m = re.search(pat, html_text, re.I)
            if m:
                return m.group(1)
    return None


def resolve_share_url(url, timeout=15):
    final_url, _, _, data = http_get(url, timeout=timeout)
    html_text = data.decode("utf-8", "ignore")

    if extract_aweme_id(final_url):
        return final_url, html_text

    redirect_url = extract_url_from_html(html_text)
    if redirect_url:
        return redirect_url, html_text

    return final_url, html_text


def parse_json_script(html_text, script_id):
    if not html_text:
        return None
    m = re.search(rf'id=["\']{re.escape(script_id)}["\'][^>]*>(.*?)</script>', html_text, re.S | re.I)
    if not m:
        return None
    raw = m.group(1).strip()
    if not raw:
        return None
    try:
        if script_id == "RENDER_DATA":
            raw = unquote(raw)
        return json.loads(raw)
    except json.JSONDecodeError:
        return None


def extract_json_object_after(text, marker):
    idx = text.find(marker)
    if idx == -1:
        return None
    idx = text.find("{", idx)
    if idx == -1:
        return None
    depth = 0
    in_str = False
    escape = False
    for i in range(idx, len(text)):
        ch = text[i]
        if in_str:
            if escape:
                escape = False
            elif ch == "\\":
                escape = True
            elif ch == "\"":
                in_str = False
            continue
        if ch == "\"":
            in_str = True
            continue
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return text[idx : i + 1]
    return None


def parse_json_var(html_text, var_name):
    if not html_text:
        return None
    marker = f"window.{var_name}"
    raw = extract_json_object_after(html_text, marker)
    if not raw:
        return None
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return None


def is_video_url(url):
    if not isinstance(url, str):
        return False
    if not url.startswith("http"):
        return False
    if re.search(r"\.(?:jpe?g|png|gif|webp|heic|svg|ico|css|js|mp3|m4a)(?:\?|$)", url, re.I):
        return False
    if "douyinpic.com" in url or "douyinstatic.com" in url:
        return False
    if "aweme" in url and ("play" in url or "playwm" in url):
        return True
    if "douyinvod.com" in url or "zjcdn.com" in url:
        return True
    if re.search(r"\.mp4(?:\?|$)", url, re.I):
        return True
    return False


def find_urls_in_json(obj, found=None):
    if found is None:
        found = []
    if isinstance(obj, dict):
        for key in ("url_list", "urlList"):
            if key in obj and isinstance(obj[key], list):
                for u in obj[key]:
                    if is_video_url(u):
                        found.append(u)
        for v in obj.values():
            find_urls_in_json(v, found)
    elif isinstance(obj, list):
        for v in obj:
            find_urls_in_json(v, found)
    elif isinstance(obj, str) and is_video_url(obj):
        found.append(obj)
    return found


def find_title_in_json(obj):
    if isinstance(obj, dict):
        for key in ("desc", "share_title", "shareTitle", "title"):
            val = obj.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
        for v in obj.values():
            title = find_title_in_json(v)
            if title:
                return title
    elif isinstance(obj, list):
        for v in obj:
            title = find_title_in_json(v)
            if title:
                return title
    return None


def find_video_info_res(router_data):
    if not isinstance(router_data, dict):
        return None
    if isinstance(router_data.get("videoInfoRes"), dict):
        return router_data["videoInfoRes"]
    loader = router_data.get("loaderData")
    if isinstance(loader, dict):
        for val in loader.values():
            if isinstance(val, dict) and isinstance(val.get("videoInfoRes"), dict):
                return val["videoInfoRes"]
    return None


def extract_urls_from_aweme_item(item):
    urls = []
    if not isinstance(item, dict):
        return urls
    video = item.get("video")
    if isinstance(video, dict):
        def add_addr(addr):
            if isinstance(addr, dict) and isinstance(addr.get("url_list"), list):
                for u in addr["url_list"]:
                    if isinstance(u, str) and u.startswith("http"):
                        urls.append(u)

        add_addr(video.get("play_addr"))
        add_addr(video.get("play_addr_h264"))
        bit_rate = video.get("bit_rate")
        if isinstance(bit_rate, list):
            for br in bit_rate:
                if isinstance(br, dict):
                    add_addr(br.get("play_addr"))
        play_addr = video.get("play_addr")
        uri = play_addr.get("uri") if isinstance(play_addr, dict) else None
        if isinstance(uri, str) and uri.strip():
            urls.append(
                f"https://aweme.snssdk.com/aweme/v1/play/?video_id={quote(uri.strip())}&ratio=720p&line=0"
            )
    seen = set()
    deduped = []
    for u in urls:
        if u not in seen:
            seen.add(u)
            deduped.append(u)
    return deduped


def inspect_page_html(html_text):
    result = {
        "video_urls": [],
        "title": None,
        "has_video_info_res": False,
        "filter_info": None,
        "is_image_note": False,
    }
    if not html_text:
        return result

    router_data = parse_json_var(html_text, "_ROUTER_DATA")
    video_info_res = find_video_info_res(router_data)
    if video_info_res:
        result["has_video_info_res"] = True
        items = video_info_res.get("item_list") or []
        if isinstance(items, list) and items:
            item = items[0]
            if isinstance(item, dict):
                desc = item.get("desc")
                if isinstance(desc, str) and desc.strip():
                    result["title"] = desc.strip()
                item_urls = extract_urls_from_aweme_item(item)
                if item_urls:
                    result["video_urls"] = item_urls
                elif isinstance(item.get("images"), list) and item["images"]:
                    result["is_image_note"] = True
        else:
            filter_list = video_info_res.get("filter_list") or []
            if isinstance(filter_list, list) and filter_list:
                f = filter_list[0] or {}
                result["filter_info"] = {
                    "reason": f.get("filter_reason"),
                    "notice": f.get("notice"),
                    "detail": f.get("detail_msg"),
                }

    if not result["video_urls"] and not result["filter_info"] and not result["is_image_note"]:
        urls = []
        blobs = [
            parse_json_script(html_text, "RENDER_DATA"),
            parse_json_script(html_text, "SIGI_STATE"),
            parse_json_script(html_text, "__NEXT_DATA__"),
            router_data,
            parse_json_var(html_text, "_SSR_DATA"),
        ]
        for blob in blobs:
            if not blob:
                continue
            if not result["title"]:
                result["title"] = find_title_in_json(blob)
            urls.extend(find_urls_in_json(blob))
        for m in re.findall(r"https?://[^\s'\"]+", html_text):
            if is_video_url(m):
                urls.append(clean_url(m))
        seen = set()
        deduped = []
        for u in urls:
            if u not in seen:
                seen.add(u)
                deduped.append(u)
        result["video_urls"] = deduped

    if not result["title"] and router_data:
        result["title"] = find_title_in_json(router_data)
    return result


def extract_video_urls_from_html(html_text):
    return inspect_page_html(html_text)["video_urls"]


def extract_title_from_html(html_text):
    return inspect_page_html(html_text)["title"]


def iteminfo_api(aweme_id, timeout=15):
    endpoints = [
        f"https://www.iesdouyin.com/web/api/v2/aweme/iteminfo/?item_ids={aweme_id}",
        f"https://www.douyin.com/web/api/v2/aweme/iteminfo/?item_ids={aweme_id}",
    ]
    for url in endpoints:
        try:
            _, _, _, data = http_get(url, timeout=timeout, headers={"Referer": "https://www.douyin.com/"})
            payload = json.loads(data.decode("utf-8", "ignore"))
            return payload
        except Exception:
            continue
    return None


def expand_play_variants(url):
    if "playwm" in url:
        return [url.replace("playwm", "play"), url]
    m = re.search(r"/play([/?])", url)
    if m:
        alt = re.sub(r"/play([/?])", r"/playwm\1", url, count=1)
        return [url, alt]
    return [url]


def pick_video_urls(urls, prefer_no_watermark=True):
    if not urls:
        return []
    ordered = []
    for u in urls:
        variants = expand_play_variants(u)
        if prefer_no_watermark:
            ordered.extend(variants)
        else:
            ordered.extend(reversed(variants))
    seen = set()
    deduped = []
    for u in ordered:
        if u not in seen:
            seen.add(u)
            deduped.append(u)
    return deduped


def safe_filename(name):
    name = re.sub(r"[\\/:*?\"<>|]+", "_", name)
    name = re.sub(r"[\r\n]+", " ", name)
    name = name.strip().strip(".")
    return name or "douyin_video"


def download_with_fallback(urls, out_path, timeout=30, overwrite=False):
    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)

    if out_path.exists() and not overwrite:
        raise FileExistsError(f"File already exists: {out_path}")

    last_err = None
    for url in urls:
        tmp_path = out_path.with_suffix(out_path.suffix + ".part")
        try:
            req = Request(
                url,
                headers={
                    "User-Agent": MOBILE_UA,
                    "Referer": "https://www.douyin.com/",
                },
            )
            with OPENER.open(req, timeout=timeout) as resp:
                ctype = (resp.headers.get("Content-Type") or "").lower()
                if any(t in ctype for t in ("text/html", "application/json", "text/plain")):
                    raise RuntimeError(f"Video URL returned non-video Content-Type: {ctype}")
                total = 0
                with open(tmp_path, "wb") as f:
                    while True:
                        chunk = resp.read(1024 * 1024)
                        if not chunk:
                            break
                        total += len(chunk)
                        f.write(chunk)
                if total == 0:
                    raise RuntimeError("Empty response body from video CDN")
            tmp_path.replace(out_path)
            return url
        except Exception as exc:
            last_err = exc
            if tmp_path.exists():
                try:
                    tmp_path.unlink()
                except Exception:
                    pass
            continue

    if last_err:
        raise last_err
    raise RuntimeError("No downloadable URL found")


def build_candidate_pages(aweme_id, resolved_url):
    pages = []
    # Trailing slash is important for iesdouyin.com SSR + ttwid handling.
    if aweme_id:
        pages.append(f"https://www.iesdouyin.com/share/video/{aweme_id}/")
    if resolved_url and is_likely_douyin_page_url(resolved_url):
        pages.append(resolved_url)
    if aweme_id:
        pages.append(f"https://www.douyin.com/video/{aweme_id}")
    seen = set()
    deduped = []
    for p in pages:
        if p and p not in seen:
            seen.add(p)
            deduped.append(p)
    return deduped


def format_filter_error(filter_info):
    parts = []
    if filter_info.get("notice"):
        parts.append(filter_info["notice"])
    if filter_info.get("detail"):
        parts.append(filter_info["detail"])
    if not parts and filter_info.get("reason"):
        parts.append(filter_info["reason"])
    return " - ".join(parts) or "filtered"


def main():
    parser = argparse.ArgumentParser(
        description="Download a Douyin video from a share link or share text.",
    )
    parser.add_argument("share_text", help="Douyin share text or URL")
    parser.add_argument("-o", "--out-dir", default="downloads", help="Output directory")
    parser.add_argument("-f", "--filename", default=None, help="Override output filename (without extension)")
    parser.add_argument("--wm", action="store_true", help="Prefer watermark URL if available")
    parser.add_argument("--open", action="store_true", help="Open the resolved video page in a browser")
    parser.add_argument("--overwrite", action="store_true", help="Overwrite existing file")
    parser.add_argument("--timeout", type=int, default=20, help="Network timeout in seconds")
    parser.add_argument(
        "--debug",
        action="store_true",
        help="Save debug HTML/JSON responses to ./debug for troubleshooting",
    )

    args = parser.parse_args()

    # Register ttwid up front so iesdouyin.com returns videoInfoRes in SSR.
    register_ttwid(timeout=min(args.timeout, 15))

    raw_url = find_first_url(args.share_text)
    if not raw_url:
        print("Error: no URL found in input.", file=sys.stderr)
        return 2

    resolved_url, initial_html = resolve_share_url(raw_url, timeout=args.timeout)
    if args.debug:
        Path("debug").mkdir(exist_ok=True)
        Path("debug/01_resolve.html").write_text(initial_html, encoding="utf-8", errors="ignore")
    if args.open:
        webbrowser.open(resolved_url)

    aweme_id = extract_aweme_id(resolved_url, initial_html)

    video_urls = []
    title = None
    filter_info = None
    is_image_note = False

    # Check initial_html first in case it already has videoInfoRes.
    init_info = inspect_page_html(initial_html)
    if init_info["title"]:
        title = init_info["title"]
    if init_info["video_urls"]:
        video_urls = init_info["video_urls"]
    elif init_info["filter_info"]:
        filter_info = init_info["filter_info"]
    elif init_info["is_image_note"]:
        is_image_note = True

    # Try parsing HTML from candidate pages if needed.
    if not video_urls and not filter_info and not is_image_note:
        for page in build_candidate_pages(aweme_id, resolved_url):
            try:
                if not SESSION_TTWID:
                    register_ttwid(timeout=min(args.timeout, 15))
                had_ttwid_before = bool(SESSION_TTWID)
                _, _, _, data = http_get(page, timeout=args.timeout, headers={"Referer": "https://www.douyin.com/"})
                html_text = data.decode("utf-8", "ignore")
                info = inspect_page_html(html_text)

                if not info["video_urls"] and not info["has_video_info_res"] and "iesdouyin.com" in page:
                    if had_ttwid_before or not SESSION_TTWID:
                        register_ttwid(timeout=min(args.timeout, 15), force=True)
                    if SESSION_TTWID:
                        _, _, _, data = http_get(
                            page, timeout=args.timeout, headers={"Referer": "https://www.douyin.com/"}
                        )
                        html_text = data.decode("utf-8", "ignore")
                        info = inspect_page_html(html_text)
            except Exception:
                continue

            if args.debug:
                safe_name = re.sub(r"[^a-zA-Z0-9]+", "_", page).strip("_")
                Path("debug").mkdir(exist_ok=True)
                Path(f"debug/02_page_{safe_name}.html").write_text(html_text, encoding="utf-8", errors="ignore")

            if not title and info["title"]:
                title = info["title"]
            if info["video_urls"]:
                video_urls = info["video_urls"]
                break
            if info["filter_info"]:
                filter_info = info["filter_info"]
                break
            if info["is_image_note"]:
                is_image_note = True
                break

    if filter_info and not video_urls:
        print(f"Error: video unavailable on Douyin ({format_filter_error(filter_info)}).", file=sys.stderr)
        return 3

    if is_image_note and not video_urls:
        print("Error: this Douyin link is an image/photo post (no video stream).", file=sys.stderr)
        return 3

    # Fallback: try iteminfo API
    if not video_urls and aweme_id:
        payload = iteminfo_api(aweme_id, timeout=args.timeout)
        if payload:
            video_urls = find_urls_in_json(payload)
            if not title:
                title = find_title_in_json(payload)
            if args.debug:
                Path("debug").mkdir(exist_ok=True)
                Path("debug/03_iteminfo.json").write_text(
                    json.dumps(payload, ensure_ascii=False, indent=2),
                    encoding="utf-8",
                )

    if not video_urls:
        print("Error: failed to extract video URL. The page/API format may have changed.", file=sys.stderr)
        return 3

    candidates = pick_video_urls(video_urls, prefer_no_watermark=not args.wm)

    base_name = args.filename
    if not base_name:
        if title:
            base_name = safe_filename(title)[:80]
        else:
            base_name = f"douyin_{aweme_id or int(time.time())}"

    out_dir = Path(args.out_dir)
    out_path = out_dir / f"{base_name}.mp4"

    try:
        used_url = download_with_fallback(
            candidates,
            out_path,
            timeout=max(args.timeout, 20),
            overwrite=args.overwrite,
        )
    except FileExistsError as exc:
        print(str(exc), file=sys.stderr)
        return 4
    except (HTTPError, URLError, OSError, RuntimeError) as exc:
        print(f"Download failed: {exc}", file=sys.stderr)
        return 5

    print(f"Saved to: {out_path}")
    print(f"Source: {used_url}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
