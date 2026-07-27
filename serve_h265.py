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
import base64
import ipaddress
import json
import os
import socket
import ssl
import sys
import urllib.error
import urllib.parse
import urllib.request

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

    def do_GET(self):
        parsed_request = urllib.parse.urlsplit(self.path)
        if parsed_request.path != "/api/media-proxy":
            return super().do_GET()

        try:
            query = urllib.parse.parse_qs(parsed_request.query)
            media_url = urllib.parse.urlsplit(query.get("url", [""])[0])
            self._validate_private_media_url(media_url)
            clean_netloc = media_url.hostname
            if media_url.port:
                clean_netloc += f":{media_url.port}"
            clean_url = urllib.parse.urlunsplit((
                media_url.scheme,
                clean_netloc,
                media_url.path,
                media_url.query,
                "",
            ))
            request = urllib.request.Request(clean_url)
            if media_url.username:
                username = urllib.parse.unquote(media_url.username)
                password = urllib.parse.unquote(media_url.password or "")
                token = base64.b64encode(
                    f"{username}:{password}".encode("utf-8")
                ).decode("ascii")
                request.add_header("Authorization", f"Basic {token}")
            range_header = self.headers.get("Range")
            if range_header:
                request.add_header("Range", range_header)

            context = None
            if media_url.scheme == "https":
                # Private camera/VMS gateways commonly use an internal
                # self-signed certificate. The proxy is restricted to LAN
                # addresses, so TLS verification is delegated to this gateway.
                context = ssl.create_default_context()
                context.check_hostname = False
                context.verify_mode = ssl.CERT_NONE
            with urllib.request.urlopen(
                request,
                timeout=15,
                context=context,
            ) as response:
                self.send_response(response.status)
                for header in (
                    "Content-Type",
                    "Content-Length",
                    "Content-Range",
                    "Accept-Ranges",
                    "Last-Modified",
                    "ETag",
                ):
                    value = response.headers.get(header)
                    if value is not None:
                        self.send_header(header, value)
                self.end_headers()
                while True:
                    chunk = response.read(64 * 1024)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
        except (ValueError, KeyError) as error:
            self.send_error(400, str(error))
        except (BrokenPipeError, ConnectionResetError):
            pass
        except (OSError, urllib.error.URLError) as error:
            self.send_error(502, f"Không proxy được media: {error}")

    def do_POST(self):
        if self.path != "/api/moq-fingerprint":
            self.send_error(404, "Not found")
            return

        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length <= 0 or length > 16 * 1024:
                raise ValueError("Kích thước request không hợp lệ")
            payload = json.loads(self.rfile.read(length))
            page_url = urllib.parse.urlsplit(payload.get("pageUrl", ""))
            self._validate_private_https_url(page_url)

            path = page_url.path
            if not path.endswith("/"):
                path += "/"
            fingerprint_url = urllib.parse.urlunsplit((
                "https",
                page_url.netloc,
                path + "fingerprint",
                "",
                "",
            ))
            request = urllib.request.Request(fingerprint_url)
            user = payload.get("user", "")
            password = payload.get("pass", "")
            if user:
                token = base64.b64encode(
                    f"{user}:{password}".encode("utf-8")
                ).decode("ascii")
                request.add_header("Authorization", f"Basic {token}")

            # This proxy exists specifically for MediaMTX self-signed
            # certificates. WebTransport itself verifies the returned SHA-256
            # fingerprint through serverCertificateHashes.
            context = ssl.create_default_context()
            context.check_hostname = False
            context.verify_mode = ssl.CERT_NONE
            with urllib.request.urlopen(
                request,
                timeout=5,
                context=context,
            ) as response:
                fingerprint = response.read(256).decode("ascii").strip()

            if len(fingerprint) != 64 or any(
                char not in "0123456789abcdefABCDEF" for char in fingerprint
            ):
                raise ValueError("MediaMTX trả fingerprint không hợp lệ")

            body = fingerprint.encode("ascii")
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (ValueError, KeyError, json.JSONDecodeError) as error:
            self.send_error(400, str(error))
        except (OSError, urllib.error.URLError) as error:
            self.send_error(502, f"Không lấy được MediaMTX fingerprint: {error}")

    @staticmethod
    def _validate_private_https_url(url):
        if url.scheme != "https" or not url.hostname:
            raise ValueError("MoQ URL phải dùng HTTPS")
        try:
            addresses = {
                item[4][0]
                for item in socket.getaddrinfo(url.hostname, url.port or 443)
            }
        except socket.gaierror as error:
            raise ValueError(f"Không phân giải được MoQ host: {error}") from error
        if not addresses or not all(
            ipaddress.ip_address(address).is_private
            or ipaddress.ip_address(address).is_loopback
            for address in addresses
        ):
            raise ValueError("Fingerprint proxy chỉ cho phép host LAN/private")

    @staticmethod
    def _validate_private_media_url(url):
        if url.scheme not in ("http", "https") or not url.hostname:
            raise ValueError("Media proxy chỉ hỗ trợ HTTP/HTTPS")
        try:
            addresses = {
                item[4][0]
                for item in socket.getaddrinfo(url.hostname, url.port)
            }
        except socket.gaierror as error:
            raise ValueError(f"Không phân giải được media host: {error}") from error
        if not addresses or not all(
            ipaddress.ip_address(address).is_private
            or ipaddress.ip_address(address).is_loopback
            for address in addresses
        ):
            raise ValueError("Media proxy chỉ cho phép host LAN/private")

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
        if self.path.startswith("/api/media-proxy"):
            print(f"  {self.address_string()}  media proxy request")
            return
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
