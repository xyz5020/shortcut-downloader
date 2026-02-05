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
# shortcut-downloader
