#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""seqrChat для Windows.

Запускает локальный сервер seqrChat (локально и в LAN) и открывает приложение
в отдельном окне Microsoft Edge/Chrome в режиме --app (без адресной строки).
Данные приложения (ключ, история) хранятся в отдельном профиле браузера
%LOCALAPPDATA%\\seqrChat\\app-profile.

Запуск из исходников:   python desktop.py
Самопроверка:          python desktop.py --self-test result.txt
"""
import argparse
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import webbrowser
from pathlib import Path


def app_dir():
    """Папка с ресурсами: в собранном exe — _MEIPASS, иначе — папка скрипта."""
    if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
        return Path(sys._MEIPASS)
    return Path(__file__).resolve().parent


def log_line(msg):
    """Простое логирование в %LOCALAPPDATA%\\seqrChat\\launcher.log (для windowed-exe без консоли)."""
    try:
        log_dir = Path(os.environ.get("LOCALAPPDATA", tempfile.gettempdir())) / "seqrChat"
        log_dir.mkdir(parents=True, exist_ok=True)
        with open(log_dir / "launcher.log", "a", encoding="utf-8") as f:
            f.write(time.strftime("%Y-%m-%d %H:%M:%S") + " " + msg + "\n")
    except Exception:
        pass
    if sys.stdout is not None:
        try:
            print(msg, flush=True)
        except Exception:
            pass


def health_ok(port):
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/health", timeout=1.0) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            return data.get("ok") is True
    except Exception:
        return False


def port_free(port):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        try:
            s.bind(("0.0.0.0", port))
            return True
        except OSError:
            return False


def start_local_server(preferred=8765, force_new=False):
    """Возвращает (port, httpd|None). Если seqrChat уже запущен — переиспользуем его."""
    if not force_new and health_ok(preferred):
        log_line(f"Найден уже запущенный seqrChat на порту {preferred} — использую его")
        return preferred, None

    import server as srv

    base = app_dir()
    # В собранном exe статика лежит рядом с распакованными модулями в _MEIPASS
    srv.BASE = base
    srv.STATIC = base / "static"
    if not srv.STATIC.exists():
        # запасной вариант для запуска из нестандартной папки
        alt = Path(__file__).resolve().parent / "static"
        if alt.exists():
            srv.STATIC = alt

    port = None
    for candidate in range(preferred, preferred + 16):
        if port_free(candidate):
            port = candidate
            break
    if port is None:
        raise RuntimeError("Нет свободного порта в диапазоне %d–%d" % (preferred, preferred + 15))

    srv.PUBLIC_URL = ""
    try:
        ips = srv.detect_lan_ips()
        srv.LAN_URLS = [f"http://{ip}:{port}" for ip in ips]
    except Exception:
        srv.LAN_URLS = []

    httpd = srv.Server(("0.0.0.0", port), srv.Handler)
    threading.Thread(target=srv._janitor, name="janitor", daemon=True).start()
    threading.Thread(target=httpd.serve_forever, name="seqrchat-http", daemon=True).start()
    deadline = time.time() + 5
    while time.time() < deadline:
        if health_ok(port):
            break
        time.sleep(0.1)
    if not health_ok(port):
        httpd.shutdown()
        raise RuntimeError("Локальный сервер не ответил на /api/health")
    log_line(f"Локальный сервер seqrChat запущен на 0.0.0.0:{port}; LAN: {srv.LAN_URLS}")
    return port, httpd


def find_browser():
    """Ищем Edge или Chrome (Chromium) для режима --app."""
    pf = os.environ.get("ProgramFiles", r"C:\Program Files")
    pf86 = os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")
    local = os.environ.get("LOCALAPPDATA", "")
    candidates = [
        os.path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
        os.path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
        os.path.join(local, "Microsoft", "Edge", "Application", "msedge.exe"),
        os.path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
        os.path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
        os.path.join(local, "Google", "Chrome", "Application", "chrome.exe"),
    ]
    for path in candidates:
        if path and Path(path).exists():
            return path
    return None


def open_app_window(url):
    """Открывает окно приложения. Возвращает Popen (или None, если открыли системный браузер)."""
    browser = find_browser()
    profile = Path(os.environ.get("LOCALAPPDATA", tempfile.gettempdir())) / "seqrChat" / "app-profile"
    profile.mkdir(parents=True, exist_ok=True)
    if browser:
        args = [
            browser,
            f"--app={url}",
            f"--user-data-dir={profile}",
            "--window-size=1180,800",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-features=Translate,msEdgeTranslate",
            "--disable-sync",
        ]
        log_line("Запускаю окно приложения: " + browser)
        return subprocess.Popen(args)
    log_line("Edge/Chrome не найден — открываю в браузере по умолчанию")
    webbrowser.open(url)
    return None


def self_test(out_path):
    """Проверка собранного приложения без открытия окна: сервер, статика, конфиг."""
    lines = []
    ok = True
    httpd = None
    try:
        # В самопроверке всегда поднимаем собственный сервер (не переиспользуем dev-сервер)
        port, httpd = start_local_server(force_new=True)
        base = f"http://127.0.0.1:{port}"
        checks = [
            ("/api/health", "ok"),
            ("/api/config", "lan"),
            ("/", "seqrChat"),
            ("/app.js", "submitComposer"),
            ("/crypto.js", "SeqrCrypto"),
            ("/style.css", ".bubble"),
            ("/favicon.svg", "<svg"),
            ("/manifest.webmanifest", "standalone"),
            ("/apple-touch-icon.png", "PNG"),
        ]
        for path, needle in checks:
            with urllib.request.urlopen(base + path, timeout=5) as resp:
                raw = resp.read()
                body = raw.decode("utf-8", "replace")
                if resp.status != 200 or needle not in body:
                    ok = False
                    lines.append(f"FAIL {path}: status={resp.status}, needle={needle!r}")
                else:
                    lines.append(f"OK {path} ({len(raw)} bytes)")
        try:
            import server as srv
            lines.append("LAN: " + ", ".join(srv.LAN_URLS))
        except Exception:
            pass
        lines.append("RESULT: " + ("OK" if ok else "FAIL"))
    except Exception as exc:
        ok = False
        lines.append("ERROR: " + repr(exc))
        lines.append("RESULT: FAIL")
    finally:
        if httpd is not None:
            try:
                httpd.shutdown()
                httpd.server_close()
            except Exception:
                pass
    try:
        Path(out_path).write_text("\n".join(lines) + "\n", encoding="utf-8")
    except Exception:
        pass
    log_line("self-test: " + ("OK" if ok else "FAIL"))
    return 0 if ok else 1


def main():
    ap = argparse.ArgumentParser(description="seqrChat для Windows")
    ap.add_argument("--self-test", default="", help="выполнить самопроверку и записать результат в файл")
    ap.add_argument("--port", type=int, default=8765, help="предпочитаемый локальный порт")
    ap.add_argument("--no-browser", action="store_true", help="не открывать окно браузера")
    args = ap.parse_args()

    if args.self_test:
        sys.exit(self_test(args.self_test))

    httpd = None
    try:
        port, httpd = start_local_server(args.port)
        url = f"http://127.0.0.1:{port}/"
        if args.no_browser:
            log_line("Режим --no-browser: сервер работает, нажмите Ctrl+C для выхода")
            while True:
                time.sleep(1)
        proc = open_app_window(url)
        if proc is not None:
            # ждём закрытия окна приложения; если процесс браузера завершился сразу
            # (передача окна уже запущенному экземпляру), просто оставляем сервер работать
            code = proc.wait()
            log_line(f"Окно приложения закрыто (код {code})")
            if httpd is not None and proc.poll() is not None:
                # если окно реально было открыто этим процессом и закрылось — гасим сервер
                # (при быстрой передаче экземпляру код возврата обычно 0, а сервер уже чужой)
                time.sleep(0.3)
        else:
            # fallback: браузер по умолчанию; держим сервер, пока процесс не остановят
            while True:
                time.sleep(60)
    except KeyboardInterrupt:
        log_line("Остановлено пользователем")
    except Exception as exc:
        log_line("Ошибка запуска: " + repr(exc))
        try:
            import ctypes
            ctypes.windll.user32.MessageBoxW(0, "Не удалось запустить seqrChat:\n" + str(exc), "seqrChat", 0x10)
        except Exception:
            pass
        sys.exit(1)
    finally:
        if httpd is not None:
            try:
                httpd.shutdown()
                httpd.server_close()
            except Exception:
                pass


if __name__ == "__main__":
    main()
