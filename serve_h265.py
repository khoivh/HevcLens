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

    def send_head(self):
        """Serve byte ranges. The MP4 pipeline requires 206 responses, and
        SimpleHTTPRequestHandler always answers 200 with the whole file."""
        range_header = self.headers.get("Range")
        if not range_header:
            return super().send_head()

        parsed = self._parse_byte_range(range_header)
        if parsed is None:
            return super().send_head()

        path = self.translate_path(self.path)
        if os.path.isdir(path):
            return super().send_head()

        try:
            stream = open(path, "rb")
        except OSError:
            self.send_error(404, "File not found")
            return None

        try:
            total_size = os.fstat(stream.fileno()).st_size
            start, end = parsed
            if start >= total_size:
                stream.close()
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{total_size}")
                self.end_headers()
                return None

            # An open-ended range ("bytes=100-") runs to the last byte.
            end = total_size - 1 if end is None else min(end, total_size - 1)
            length = end - start + 1

            self.send_response(206)
            self.send_header("Content-Type", self.guess_type(path))
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Range", f"bytes {start}-{end}/{total_size}")
            self.send_header("Content-Length", str(length))
            self.end_headers()

            stream.seek(start)
            self._remaining_bytes = length
            return stream
        except Exception:
            stream.close()
            raise

    def copyfile(self, source, outputfile):
        """Honour the byte count negotiated by a 206 response."""
        remaining = getattr(self, "_remaining_bytes", None)
        if remaining is None:
            super().copyfile(source, outputfile)
            return

        self._remaining_bytes = None
        while remaining > 0:
            chunk = source.read(min(64 * 1024, remaining))
            if not chunk:
                break
            outputfile.write(chunk)
            remaining -= len(chunk)

    @staticmethod
    def _parse_byte_range(value):
        """Returns (start, end) for a single `bytes=start-end` range, else None.
        Multi-range requests fall back to a normal 200 response."""
        if not value.startswith("bytes=") or "," in value:
            return None

        spec = value[len("bytes="):].strip()
        start_text, _, end_text = spec.partition("-")
        if not start_text:
            return None

        try:
            start = int(start_text)
            end = int(end_text) if end_text else None
        except ValueError:
            return None

        if start < 0 or (end is not None and end < start):
            return None
        return start, end

    def end_headers(self):
        # COOP/COEP cần thiết để SharedArrayBuffer hoạt động (WebAssembly threads)
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
        self.send_header("Pragma", "no-cache")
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
