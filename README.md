# Douyin Downloader (Local)

A small Python 3 CLI tool that extracts a Douyin video from a share link and downloads it locally.

## Usage

```bash
python3 douyin_downloader.py "8.48 v@F.UY 04/01 ufb:/ ... https://v.douyin.com/KMhI_HIudes/ ..."
```

Options:

- `-o, --out-dir` Output directory (default: `downloads`)
- `-f, --filename` Override output filename (without extension)
- `--wm` Prefer watermark URL if available
- `--open` Open the resolved video page in a browser
- `--overwrite` Overwrite existing file
- `--timeout` Network timeout in seconds
- `--debug` Save debug HTML/JSON responses to `./debug`

## Notes

- This tool relies on Douyin's public web/share pages. If Douyin changes the page/API format, the tool may need updates.
- Only download videos you have the right to access and store.

## Bilibili Audio Downloader

Download audio-only from a Bilibili URL using `yt-dlp`.

```bash
python3 bilibili_audio_downloader.py "https://www.bilibili.com/video/BVxxxxxx"
```

Options:

- `-o, --out-dir` Output directory (default: `downloads`)
- `-f, --filename` Override output filename (without extension)
- `--audio-format` Convert audio to a format (e.g. `mp3`, `m4a`) — requires `ffmpeg`
- `--denoise` Apply noise reduction using ffmpeg (default filter `afftdn`)
- `--denoise-filter` Override the ffmpeg filter expression for denoise
- `--vocal-only` Keep vocals only (requires `demucs` or `spleeter`)
- `--separation-tool` Choose `auto`, `demucs`, or `spleeter` for vocals separation
- `--cookies` Path to `cookies.txt` for restricted videos
- `--overwrite` Overwrite existing files
# shortcut-downloader
