#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""seqrChat — приватный мессенджер для двух человек.

Сервер — «слепой» ретранслятор:
  * не знает ключа шифрования: ключ живёт в #fragment ссылки и на сервер не попадает;
  * не пишет переписку на диск и не логирует содержимое;
  * держит последние шифртексты канала только в оперативной памяти (на случай,
    если собеседник был офлайн) — не дольше QUEUE_TTL;
  * отдаёт статическую страницу, принимает шифртекст (POST /api/send) и рассылает
    его подключённым участникам по SSE (/api/events?c=<канал>).

Запуск:
  python server.py                      # 0.0.0.0:8765, доступ по LAN-ссылке
  python server.py --host 127.0.0.1     # только этот компьютер
  python server.py --port 9000
  python server.py --cert cert.pem --key key.pem   # HTTPS (нужен для crypto.subtle на LAN)
  python server.py --public-url https://example.trycloudflare.com
"""
import argparse
import json
import logging
import os
import re
import secrets
import select
import socket
import ssl
import sys
import threading
import time
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

BASE = Path(__file__).resolve().parent
STATIC = BASE / "static"

# ---------- ограничения ----------
MAX_BODY = 256 * 1024            # максимальный размер POST-запроса
MAX_CT_CHARS = 100_000           # максимальная длина шифртекста (одного события)
MAX_QUEUE_EVENTS = 1500          # сколько последних событий канала держим в памяти
MAX_QUEUE_BYTES = 64 * 1024 * 1024  # предел байт очереди канала
QUEUE_TTL = 24 * 3600            # события старше суток выбрасываются
KEEPALIVE = 15                   # период SSE keepalive, сек

CHANNEL_RE = re.compile(r"^[A-Za-z0-9_-]{16,64}$")
CT_RE = re.compile(r"^[A-Za-z0-9_-]{1,100000}$")

# ---------- статика ----------
STATIC_ROUTES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/crypto.js": ("crypto.js", "text/javascript; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/favicon.svg": ("favicon.svg", "image/svg+xml"),
    "/manifest.webmanifest": ("manifest.webmanifest", "application/manifest+json; charset=utf-8"),
    "/app-256.png": ("app-256.png", "image/png"),
    "/app-512.png": ("app-512.png", "image/png"),
    "/apple-touch-icon.png": ("app-256.png", "image/png"),
}

# заполняется в main()
LAN_URLS = []
PUBLIC_URL = ""

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("seqrChat")


# ---------- каналы (только в памяти) ----------
class Subscriber:
    __slots__ = ("conn", "lock", "channel")

    def __init__(self, conn, channel):
        self.conn = conn
        self.lock = threading.Lock()
        self.channel = channel


class Channel:
    __slots__ = ("subs", "queue", "qbytes")

    def __init__(self):
        self.subs = []          # список Subscriber
        self.queue = deque()    # (ts, sse_bytes, nbytes)
        self.qbytes = 0


_channels = {}
_channels_lock = threading.Lock()


def _get_channel_locked(cid):
    ch = _channels.get(cid)
    if ch is None:
        ch = Channel()
        _channels[cid] = ch
    return ch


def _prune_locked(ch, now):
    q = ch.queue
    while q and (now - q[0][0] > QUEUE_TTL or len(q) > MAX_QUEUE_EVENTS or ch.qbytes > MAX_QUEUE_BYTES):
        _ts, _data, n = q.popleft()
        ch.qbytes = max(0, ch.qbytes - n)


def sse_pack(event):
    return ("data: " + json.dumps(event, ensure_ascii=False, separators=(",", ":")) + "\n\n").encode("utf-8")


def _write_chunk(conn, data):
    """Запись одного чанка в HTTP/1.1 chunked-поток."""
    conn.write(("%X\r\n" % len(data)).encode("ascii") + data + b"\r\n")
    conn.flush()


def _sub_send(sub, data):
    with sub.lock:
        _write_chunk(sub.conn, data)


def broadcast(cid, event, packed=None):
    if packed is None:
        packed = sse_pack(event)
    with _channels_lock:
        ch = _channels.get(cid)
        if ch is None:
            return
        subs = list(ch.subs)
    dead = []
    for sub in subs:
        try:
            _sub_send(sub, packed)
        except Exception:
            dead.append(sub)
    for sub in dead:
        _remove_sub(cid, sub)


def announce_presence(cid):
    with _channels_lock:
        ch = _channels.get(cid)
        count = len(ch.subs) if ch else 0
    broadcast(cid, {"type": "presence", "count": count})


def _remove_sub(cid, sub):
    removed = False
    with _channels_lock:
        ch = _channels.get(cid)
        if ch is not None and sub in ch.subs:
            ch.subs.remove(sub)
            removed = True
    # Сам wfile здесь не закрываем: это сделает штатный finish() обработчика,
    # иначе handle_one_request() падает с "I/O operation on closed file".
    if removed:
        try:
            announce_presence(cid)
        except Exception:
            pass


def enqueue_event(cid, packed):
    now = time.time()
    with _channels_lock:
        ch = _get_channel_locked(cid)
        ch.queue.append((now, packed, len(packed)))
        ch.qbytes += len(packed)
        _prune_locked(ch, now)


def _janitor():
    while True:
        time.sleep(300)
        now = time.time()
        with _channels_lock:
            for cid in list(_channels):
                ch = _channels[cid]
                _prune_locked(ch, now)
                if not ch.subs and not ch.queue:
                    del _channels[cid]


# ---------- HTTP ----------
class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "seqrChat/2.0"
    timeout = 60

    def log_message(self, fmt, *args):
        # только метод и путь без query — идентификатор канала и содержимое не логируем.
        # У служебных сообщений (например, таймаут простоя) command/path ещё не заданы.
        command = getattr(self, "command", None)
        if command:
            log.info("%s %s", command, urlparse(getattr(self, "path", "") or "").path)
        else:
            try:
                log.info(fmt % args)
            except Exception:
                log.info("%s", fmt)

    # ----- ответы -----
    def _common_headers(self):
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
            "img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self'; "
            "base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
        )

    def _reply_text(self, status, text, extra_headers=None):
        body = text.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self._common_headers()
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _reply_json(self, status, obj):
        body = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self._common_headers()
        self.end_headers()
        self.wfile.write(body)

    def _send_file(self, name, content_type):
        path = (STATIC / name).resolve()
        try:
            data = path.read_bytes()
        except OSError:
            self._reply_text(404, "Not found")
            return
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self._common_headers()
        self.end_headers()
        self.wfile.write(data)

    # ----- GET -----
    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path
        if path == "/api/events":
            self._events(parse_qs(parsed.query))
            return
        if path == "/api/config":
            self._reply_json(200, {"lan": LAN_URLS, "publicUrl": PUBLIC_URL or None})
            return
        if path == "/api/health":
            self._reply_json(200, {"ok": True})
            return
        if path == "/favicon.ico":
            self.send_response(204)
            self._common_headers()
            self.end_headers()
            return
        route = STATIC_ROUTES.get(path)
        if route:
            self._send_file(*route)
            return
        self._reply_text(404, "Not found")

    # ----- POST -----
    def do_POST(self):
        path = urlparse(self.path).path
        if path != "/api/send":
            self._reply_text(404, "Not found")
            return
        try:
            length = int(self.headers.get("Content-Length", "") or 0)
        except ValueError:
            length = 0
        if length <= 0:
            self._reply_json(400, {"ok": False, "error": "bad length"})
            return
        if length > MAX_BODY:
            self.close_connection = True
            self._reply_json(413, {"ok": False, "error": "too large"})
            return
        try:
            raw = self.rfile.read(length)
            data = json.loads(raw)
            if not isinstance(data, dict):
                raise ValueError("not an object")
            cid = data["c"]
            ct = data["ct"]
            eph = bool(data.get("e"))
            if not isinstance(cid, str) or not CHANNEL_RE.match(cid):
                raise ValueError("bad channel")
            if not isinstance(ct, str) or len(ct) > MAX_CT_CHARS or not CT_RE.match(ct):
                raise ValueError("bad ct")
        except Exception:
            self._reply_json(400, {"ok": False, "error": "bad request"})
            return

        event = {"type": "msg", "id": secrets.token_urlsafe(12), "ts": round(time.time(), 3), "ct": ct}
        if eph:
            event["eph"] = True
        packed = sse_pack(event)
        if not eph:
            enqueue_event(cid, packed)
        broadcast(cid, event, packed)
        self._reply_json(200, {"ok": True, "id": event["id"]})

    # ----- SSE -----
    def _events(self, qs):
        cid = (qs.get("c") or [""])[0]
        if not CHANNEL_RE.match(cid):
            self._reply_text(400, "bad channel")
            return
        with _channels_lock:
            ch = _get_channel_locked(cid)
            _prune_locked(ch, time.time())
        sub = Subscriber(self.wfile, cid)
        self.close_connection = True
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Transfer-Encoding", "chunked")
        self.send_header("Connection", "keep-alive")
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Accel-Buffering", "no")
        self._common_headers()
        self.end_headers()

        with _channels_lock:
            ch = _get_channel_locked(cid)
            _prune_locked(ch, time.time())
            ch.subs.append(sub)
            replay = [item[1] for item in ch.queue]
        try:
            # держим lock подписчика, чтобы broadcast не вклинился между replay и live-потоком
            with sub.lock:
                _write_chunk(self.wfile, b": connected\n\n")
                for packed in replay:
                    _write_chunk(self.wfile, packed)
            announce_presence(cid)
            last_ka = time.time()
            while True:
                # select позволяет почти сразу заметить закрытие вкладки/соединения
                try:
                    readable, _, _ = select.select([self.connection], [], [], 1.0)
                except (OSError, ValueError):
                    break
                if readable:
                    try:
                        chunk = self.connection.recv(1)
                    except (BlockingIOError, ssl.SSLWantReadError):
                        chunk = None
                    except OSError:
                        break
                    if chunk == b"":
                        break  # клиент закрыл соединение
                if time.time() - last_ka >= KEEPALIVE:
                    with sub.lock:
                        _write_chunk(self.wfile, b": keepalive\n\n")
                    last_ka = time.time()
        except Exception:
            pass
        finally:
            _remove_sub(cid, sub)


class Server(ThreadingHTTPServer):
    daemon_threads = True
    # На Windows SO_REUSEADDR позволяет нескольким сокетам занять один порт — не даём этому случиться
    allow_reuse_address = sys.platform != "win32"


# ---------- запуск ----------
def detect_lan_ips():
    ips = []
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            s.connect(("10.255.255.255", 1))
            ips.append(s.getsockname()[0])
        finally:
            s.close()
    except OSError:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if ip not in ips:
                ips.append(ip)
    except OSError:
        pass
    result = []
    for ip in ips:
        if ip.startswith("127.") or ip == "0.0.0.0" or ip.startswith("169.254."):
            continue
        result.append(ip)
    # домашние сети 192.168.x.x обычно и есть та самая LAN — ставим их первыми
    result.sort(key=lambda ip: (0 if ip.startswith("192.168.") else 1 if ip.startswith("10.") else 2))
    return result


def main():
    global LAN_URLS, PUBLIC_URL

    ap = argparse.ArgumentParser(description="seqrChat — приватный мессенджер для двух человек")
    ap.add_argument("--host", default="0.0.0.0", help="адрес прослушивания (по умолчанию 0.0.0.0)")
    ap.add_argument("--port", type=int, default=8765, help="порт (по умолчанию 8765)")
    ap.add_argument("--cert", default="", help="файл сертификата PEM для HTTPS")
    ap.add_argument("--key", default="", help="файл приватного ключа PEM для HTTPS")
    ap.add_argument("--public-url", default=os.environ.get("SEQRCHAT_PUBLIC_URL", ""),
                    help="внешний HTTPS-адрес (туннель/прокси), который попадёт в ссылку-приглашение")
    args = ap.parse_args()

    use_tls = bool(args.cert or args.key)
    if use_tls and not (args.cert and args.key):
        ap.error("--cert и --key нужно указывать вместе")
    scheme = "https" if use_tls else "http"

    host = args.host
    port = args.port
    if host == "localhost":
        host = "127.0.0.1"

    loopback = host in ("127.0.0.1", "::1")
    if loopback:
        LAN_URLS = []
    elif host in ("0.0.0.0", "::", ""):
        LAN_URLS = [f"{scheme}://{ip}:{port}" for ip in detect_lan_ips()]
    else:
        LAN_URLS = [f"{scheme}://{host}:{port}"]
    PUBLIC_URL = (args.public_url or "").strip().rstrip("/")

    try:
        httpd = Server((host, port), Handler)
    except OSError as exc:
        print(f"Не удалось занять {host}:{port}: {exc}", file=sys.stderr)
        print("Возможно, порт уже занят. Попробуйте: python server.py --port 8766", file=sys.stderr)
        sys.exit(1)

    if use_tls:
        try:
            ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            ctx.minimum_version = ssl.TLSVersion.TLSv1_2
            ctx.load_cert_chain(certfile=args.cert, keyfile=args.key)
            httpd.socket = ctx.wrap_socket(httpd.socket, server_side=True)
        except Exception as exc:
            print(f"Ошибка TLS: {exc}", file=sys.stderr)
            httpd.server_close()
            sys.exit(1)

    threading.Thread(target=_janitor, name="janitor", daemon=True).start()

    local_url = f"{scheme}://{'127.0.0.1' if loopback or host in ('0.0.0.0', '::', '') else host}:{port}"
    print("=" * 64)
    print("seqrChat запущен")
    print(f"  На этом компьютере: {local_url}/")
    if LAN_URLS:
        print("  Для второго участника (та же сеть):")
        for u in LAN_URLS:
            print(f"    {u}/")
    elif loopback:
        print("  Доступ только с этого компьютера (--host 127.0.0.1).")
    if PUBLIC_URL:
        print(f"  Внешний адрес: {PUBLIC_URL}/")
    print("  Ссылка-приглашение создаётся кнопкой «Создать ключ и ссылку»: она содержит")
    print("  секретный ключ в части # — передайте её только второму участнику.")
    print("  Сервер не хранит переписку на диске: недоставленные шифртексты живут")
    print("  только в памяти до 24 часов или до перезапуска.")
    print("  Остановить: Ctrl+C")
    print("=" * 64)

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nОстановлено.")
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
