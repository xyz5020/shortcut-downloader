#!/usr/bin/env python3
import argparse
import html
import json
import os
import re
import sys
import time
import webbrowser
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import unquote
from urllib.request import HTTPCookieProcessor, Request, build_opener
import http.cookiejar as cookiejar

MOBILE_UA = (
    "Mozilla/5.0 (Linux; Android 11; SM-G973U) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/120.0.0.0 Mobile Safari/537.36"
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


def http_get(url, timeout=15, headers=None):
    req_headers = dict(DEFAULT_HEADERS)
    if headers:
        req_headers.update(headers)
    req = Request(url, headers=req_headers)
    with OPENER.open(req, timeout=timeout) as resp:
        data = resp.read()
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


def extract_url_from_html(html_text):
    if not html_text:
        return None
    html_text = html.unescape(html_text)
    # Common patterns: <a href="...">, meta refresh, or JS redirect.
    patterns = [
        r'href="(https?://[^"]+)"',
        r"url=\s*(https?://[^\"'>\s]+)",
        r"location\.href\s*=\s*['\"](https?://[^'\"]+)",
    ]
    for pat in patterns:
        m = re.search(pat, html_text, re.IGNORECASE)
        if m:
            return clean_url(m.group(1))
    return None


def resolve_share_url(url, timeout=15):
    final_url, _, _, data = http_get(url, timeout=timeout)
    html_text = data.decode("utf-8", "ignore")

    # If the response contains a redirect URL in HTML, prefer it.
    redirect_url = extract_url_from_html(html_text)
    if redirect_url:
        return redirect_url, html_text

    return final_url, html_text


def extract_aweme_id(url, html_text=None):
    patterns = [
        r"/video/(\d+)",
        r"/share/video/(\d+)",
        r"aweme_id=(\d+)",
        r"item_id=(\d+)",
    ]
    for pat in patterns:
        m = re.search(pat, url)
        if m:
            return m.group(1)
    if html_text:
        for pat in [r'"aweme_id"\s*:\s*"(\d+)"', r'"item_id"\s*:\s*"(\d+)"']:
            m = re.search(pat, html_text)
            if m:
                return m.group(1)
    return None


def parse_json_script(html_text, script_id):
    if not html_text:
        return None
    m = re.search(rf'id="{re.escape(script_id)}"[^>]*>(.*?)</script>', html_text, re.S)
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
    # Heuristics for Douyin video URLs.
    if "aweme" in url and ("play" in url or "playwm" in url):
        return True
    if url.endswith(".mp4"):
        return True
    return False


def find_urls_in_json(obj, found=None):
    if found is None:
        found = []
    if isinstance(obj, dict):
        # Direct url_list or urlList
        if "url_list" in obj and isinstance(obj["url_list"], list):
            for u in obj["url_list"]:
                if is_video_url(u):
                    found.append(u)
        if "urlList" in obj and isinstance(obj["urlList"], list):
            for u in obj["urlList"]:
                if is_video_url(u):
                    found.append(u)
        # Common containers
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


def extract_video_urls_from_html(html_text):
    urls = []

    render_data = parse_json_script(html_text, "RENDER_DATA")
    if render_data:
        urls.extend(find_urls_in_json(render_data))

    sigi_state = parse_json_script(html_text, "SIGI_STATE")
    if sigi_state:
        urls.extend(find_urls_in_json(sigi_state))

    next_data = parse_json_script(html_text, "__NEXT_DATA__")
    if next_data:
        urls.extend(find_urls_in_json(next_data))

    router_data = parse_json_var(html_text, "_ROUTER_DATA")
    if router_data:
        urls.extend(find_urls_in_json(router_data))

    ssr_data = parse_json_var(html_text, "_SSR_DATA")
    if ssr_data:
        urls.extend(find_urls_in_json(ssr_data))

    # Fallback: scan for direct video URLs in HTML
    for m in re.findall(r"https?://[^\s'\"]+", html_text):
        if is_video_url(m):
            urls.append(clean_url(m))

    # Deduplicate while preserving order
    seen = set()
    deduped = []
    for u in urls:
        if u not in seen:
            seen.add(u)
            deduped.append(u)
    return deduped


def extract_title_from_html(html_text):
    render_data = parse_json_script(html_text, "RENDER_DATA")
    if render_data:
        title = find_title_in_json(render_data)
        if title:
            return title
    sigi_state = parse_json_script(html_text, "SIGI_STATE")
    if sigi_state:
        title = find_title_in_json(sigi_state)
        if title:
            return title
    next_data = parse_json_script(html_text, "__NEXT_DATA__")
    if next_data:
        title = find_title_in_json(next_data)
        if title:
            return title
    router_data = parse_json_var(html_text, "_ROUTER_DATA")
    if router_data:
        title = find_title_in_json(router_data)
        if title:
            return title
    ssr_data = parse_json_var(html_text, "_SSR_DATA")
    if ssr_data:
        title = find_title_in_json(ssr_data)
        if title:
            return title
    return None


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
    # Some sources disagree on whether play or playwm is watermarked, so try both.
    if "playwm" in url:
        return [url.replace("playwm", "play"), url]
    m = re.search(r"/play([/?])", url)
    if m:
        alt = re.sub(r"/play([/?])", r"/playwm\\1", url, count=1)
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
    # Deduplicate while preserving order
    seen = set()
    deduped = []
    for u in ordered:
        if u not in seen:
            seen.add(u)
            deduped.append(u)
    return deduped


def safe_filename(name):
    name = re.sub(r"[\\/:*?\"<>|]+", "_", name)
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
            with OPENER.open(req, timeout=timeout) as resp, open(tmp_path, "wb") as f:
                while True:
                    chunk = resp.read(1024 * 1024)
                    if not chunk:
                        break
                    f.write(chunk)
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
    if resolved_url:
        pages.append(resolved_url)
    if aweme_id:
        pages.append(f"https://www.iesdouyin.com/share/video/{aweme_id}")
        pages.append(f"https://www.douyin.com/video/{aweme_id}")
    # Deduplicate
    seen = set()
    deduped = []
    for p in pages:
        if p and p not in seen:
            seen.add(p)
            deduped.append(p)
    return deduped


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

    # Initialize cookies to reduce 403/empty responses.
    try:
        http_get("https://www.douyin.com/", timeout=args.timeout)
    except Exception:
        pass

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

    # Try parsing HTML from the resolved page and fallback pages
    for page in build_candidate_pages(aweme_id, resolved_url):
        try:
            _, _, _, data = http_get(page, timeout=args.timeout, headers={"Referer": "https://www.douyin.com/"})
            html_text = data.decode("utf-8", "ignore")
        except Exception:
            continue

        if args.debug:
            safe_name = re.sub(r"[^a-zA-Z0-9]+", "_", page).strip("_")
            Path("debug").mkdir(exist_ok=True)
            Path(f"debug/02_page_{safe_name}.html").write_text(html_text, encoding="utf-8", errors="ignore")

        if not title:
            title = extract_title_from_html(html_text)
        urls = extract_video_urls_from_html(html_text)
        if urls:
            video_urls = urls
            break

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
    except (HTTPError, URLError, OSError) as exc:
        print(f"Download failed: {exc}", file=sys.stderr)
        return 5

    print(f"Saved to: {out_path}")
    print(f"Source: {used_url}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
