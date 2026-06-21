#!/usr/bin/env python3
"""
Simple HTTP server để test h265-camera-viewer.html độc lập.

Serve:
  /h265-camera-viewer.html  → file HTML
  /static/ffmpeg/           → ffmpeg.wasm wrapper
  /static/ffmpeg-st/        → FFmpeg single-thread core
  /static/mp4box/           → MP4Box parser

Chạy từ thư mục bất kỳ:
    python3 ~/Oryza/test/h265_web/serve_h265.py

Sau đó mở: http://localhost:8765/h265-camera-viewer.html
"""

import http.server
import os
import sys

PORT = 8765

# Package H265 viewer độc lập nằm cùng thư mục với server
REPO_DIR = os.path.dirname(os.path.abspath(__file__))

MIME_EXTRA = {
    ".wasm": "application/wasm",
    ".mjs":  "text/javascript",
    ".m3u8": "application/vnd.apple.mpegurl",
    ".ts":   "video/mp2t",
}


class H265TestHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=REPO_DIR, **kwargs)

    def guess_type(self, path):
        ext = os.path.splitext(path)[1].lower()
        return MIME_EXTRA.get(ext) or super().guess_type(path)

    def end_headers(self):
        # COOP/COEP cần thiết để SharedArrayBuffer hoạt động (WebAssembly threads)
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        self.send_header("Access-Control-Allow-Origin", "*")
        super().end_headers()

    def log_message(self, fmt, *args):
        print(f"  {self.address_string()}  {fmt % args}")


if __name__ == "__main__":
    if not os.path.isdir(REPO_DIR):
        print(f"ERROR: REPO_DIR không tồn tại: {REPO_DIR}")
        sys.exit(1)

    print(f"Serving: {REPO_DIR}")
    print(f"  → http://localhost:{PORT}/h265-camera-viewer.html")
    print("Ctrl+C to stop.\n")

    with http.server.ThreadingHTTPServer(("", PORT), H265TestHandler) as httpd:
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("\nStopped.")
