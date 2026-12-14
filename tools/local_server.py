#!/usr/bin/env python3
"""Stand-in for the AirSafe cloud: log everything the sensor sends over Wi-Fi.

The sensor uploads to the address it was given as `cl_base_url` in set_config
(originally https://jeniotiot.nuvap.eu:55443/api/qbo/v1). Point it at this
server to see what it sends. Nothing outside the standard library is needed.

    python3 tools/local_server.py                  # plain HTTP on port 8080
    python3 tools/local_server.py --tls --port 8443  # HTTPS with a self-signed certificate

Every request is printed and appended to airsafe-requests.jsonl, together with
the reply it got. By default each request is answered 200 with
{"status":true,"code":"Ok"}. To experiment without restarting, pass
--replies replies.json: the file is re-read on every request and maps the last
path segment ("status", "update", ...) or "*" to a reply, for example
    {"update": {"code": 200, "body": {"status": "ok"}}, "*": {"code": 204}}
"body" may be a JSON value or a string; "{now}" in a string body is replaced by
the current UTC time. Your computer's LAN addresses are printed at start:
use one of them in the PWA's Wi-Fi setup, e.g. http://192.168.1.20:8080/api/qbo/v1
"""
from __future__ import annotations

import argparse
import json
import socket
import ssl
import subprocess
import sys
import tempfile
import warnings
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

LOG_FILE = Path("airsafe-requests.jsonl")
REPLY = {"code": 200, "body": {"status": True, "code": "Ok"}}
REPLIES_FILE: Path | None = None


def pick_reply(path: str) -> dict:
    """The reply for this path: from the replies file when given (re-read each time), else REPLY."""
    if REPLIES_FILE is not None:
        try:
            table = json.loads(REPLIES_FILE.read_text())
            seg = path.split("?")[0].rstrip("/").rsplit("/", 1)[-1]
            if seg in table or "*" in table:
                return table.get(seg, table.get("*"))
        except (OSError, ValueError) as e:
            print(f"  (replies file unusable, using default: {e})")
    return REPLY


def encode_body(body) -> bytes:
    if body is None:
        return b""
    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    text = body if isinstance(body, str) else json.dumps(body)
    return text.replace("{now}", now).encode()


def lan_addresses() -> list[str]:
    addrs = set()
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("192.0.2.1", 9))  # no packet is sent; picks the outgoing interface
        addrs.add(s.getsockname()[0])
        s.close()
    except OSError:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            addrs.add(info[4][0])
    except OSError:
        pass
    return sorted(a for a in addrs if not a.startswith("127."))


class Handler(BaseHTTPRequestHandler):
    server_version = "OpenAirSensor/0.1"

    def _handle(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""
        text = body.decode("utf-8", "replace")
        try:
            parsed = json.loads(text) if text else None
        except ValueError:
            parsed = None
        entry = {
            "time": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "client": self.client_address[0],
            "method": self.command,
            "path": self.path,
            "headers": dict(self.headers),
            "body": parsed if parsed is not None else text,
        }
        reply = pick_reply(self.path)
        out = encode_body(reply.get("body"))
        entry["reply"] = {"code": reply.get("code", 200), "body": out.decode("utf-8", "replace")}
        with LOG_FILE.open("a") as f:
            f.write(json.dumps(entry) + "\n")
        print(f"\n=== {entry['time']} {self.client_address[0]} {self.command} {self.path}")
        for k, v in self.headers.items():
            print(f"  {k}: {v}")
        if text:
            print("  body:", json.dumps(parsed, indent=2) if parsed is not None else text[:2000])
        print(f"  reply: {entry['reply']['code']} {entry['reply']['body'][:300]}")
        sys.stdout.flush()
        self.send_response(entry["reply"]["code"])
        if out:
            self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        if out:
            self.wfile.write(out)

    do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = _handle

    def log_message(self, fmt, *args):  # quieter default logging
        pass


def self_signed_context() -> ssl.SSLContext:
    tmp = Path(tempfile.mkdtemp())
    key, crt = tmp / "key.pem", tmp / "cert.pem"
    subprocess.run(
        ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "365",
         "-subj", "/CN=jeniotiot.nuvap.eu", "-keyout", str(key), "-out", str(crt)],
        check=True, capture_output=True,
    )
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", DeprecationWarning)
        ctx.minimum_version = ssl.TLSVersion.TLSv1  # the Wi-Fi module may only speak old TLS
    ctx.set_ciphers("ALL:@SECLEVEL=0")
    ctx.load_cert_chain(crt, key)
    return ctx


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--port", type=int, default=8080)
    ap.add_argument("--tls", action="store_true", help="serve HTTPS with a self-signed certificate")
    ap.add_argument("--replies", type=Path, help="JSON file of replies per path, re-read on every request")
    a = ap.parse_args()
    global REPLIES_FILE
    REPLIES_FILE = a.replies

    httpd = ThreadingHTTPServer(("0.0.0.0", a.port), Handler)
    scheme = "http"
    if a.tls:
        httpd.socket = self_signed_context().wrap_socket(httpd.socket, server_side=True)
        scheme = "https"
    print(f"Listening on port {a.port}. Logging to {LOG_FILE.resolve()}")
    for addr in lan_addresses():
        print(f"  cl_base_url to use: {scheme}://{addr}:{a.port}/api/qbo/v1")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
