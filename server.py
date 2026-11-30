#!/usr/bin/env python3
"""Резюмио — статика + прокси подсказок hh.ru.

Зачем свой прокси, а не прямые запросы из браузера:
  * hh.ru просит передавать User-Agent с названием приложения и контактом;
  * запросы идут с одного серверного IP, а не с IP каждого пользователя;
  * кэш на несколько дней снимает нагрузку и не даёт упереться в лимиты;
  * источник можно выключить одной опцией (--offline) — клиент откатится
    на локальный справочник.

Запуск:
  python server.py --port 8123
  python server.py --host 0.0.0.0 --port 8080 --contact "you@example.com"

Зависимостей нет — только стандартная библиотека (Python 3.10+).
"""

from __future__ import annotations

import argparse
import json
import mimetypes
import os
import re
import sqlite3
import sys
import threading
import time
import traceback
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, quote, unquote, urlparse
from urllib.request import Request, urlopen

# --- белый список подсказок: всё остальное отклоняем -------------------------
ENDPOINTS = {
    "positions",
    "companies",
    "educational_institutions",
    "skill_set",
    "areas",
}

# text: буквы/цифры (кириллица и латиница), пробелы и безобидная пунктуация
TEXT_RE = re.compile(r"^[\w\s\-.,+#/()&'’]+$", re.UNICODE)
TEXT_MIN, TEXT_MAX = 2, 80

# сколько пунктов отдаём клиенту (hh обычно отдаёт 10, но бывает больше)
ITEMS_LIMIT = 30
# максимум, сколько читаем из ответа hh — защита от гигантского тела
RESPONSE_LIMIT = 256 * 1024

STATIC_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".pdf": "application/pdf",
    ".txt": "text/plain; charset=utf-8",
    ".md": "text/plain; charset=utf-8",
    ".xml": "application/xml; charset=utf-8",
}

# отдаём только «веб»-файлы: исходники, заметки и БД наружу не торчат
ALLOWED_STATIC_EXT = {
    ".html", ".css", ".js", ".mjs", ".json", ".map",
    ".svg", ".png", ".jpg", ".jpeg", ".webp", ".ico", ".gif",
    ".woff", ".woff2", ".ttf", ".otf",
    ".pdf", ".txt", ".xml", ".webmanifest",
}
# служебные каталоги не отдаём даже при совпадении расширения
DENY_DIRS = {"data", "logs", "docs", ".git", "__pycache__", "node_modules"}


def log(msg: str) -> None:
    stamp = time.strftime("%H:%M:%S")
    print(f"{stamp} {msg}", flush=True)


def mask_ip(ip: str) -> str:
    """Сокращаем IP в логах: хвост адреса не нужен для диагностики,
    а полный IP — персональные данные (152-ФЗ)."""
    if not ip:
        return "?"
    if ":" in ip:  # IPv6: оставляем первые четыре группы
        return ":".join(ip.split(":")[:4]) + ":…"
    parts = ip.split(".")
    if len(parts) == 4:
        return ".".join(parts[:3]) + ".0/24"
    return ip[:12]


# ---------------------------------------------------------------------------
#  Кэш подсказок: SQLite, TTL и жёсткий потолок записей
# ---------------------------------------------------------------------------
class SuggestCache:
    """Небольшой кэш «что реально спрашивали».

    Важно: это не справочник и не выгрузка базы hh. Хранятся только
    конкретные префиксы, которые вводили живые пользователи, и только
    на TTL. Потолок записей не даёт кэшу разрастись в базу данных.
    """

    def __init__(self, path: str, ttl_seconds: int, max_entries: int) -> None:
        self.ttl = ttl_seconds
        self.max_entries = max_entries
        self.lock = threading.Lock()
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        self.conn = sqlite3.connect(path, check_same_thread=False)
        self.conn.execute(
            """
            CREATE TABLE IF NOT EXISTS suggest_cache (
                key        TEXT PRIMARY KEY,
                endpoint   TEXT NOT NULL,
                q          TEXT NOT NULL,
                payload    TEXT NOT NULL,
                created_at INTEGER NOT NULL
            )
            """
        )
        self.conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_suggest_created"
            " ON suggest_cache(created_at)"
        )
        self.conn.commit()
        self._writes = 0
        self._prune(force=True)

    def _prune(self, force: bool = False) -> None:
        now = int(time.time())
        self.conn.execute(
            "DELETE FROM suggest_cache WHERE created_at < ?", (now - self.ttl,)
        )
        (count,) = self.conn.execute("SELECT COUNT(*) FROM suggest_cache").fetchone()
        if count > self.max_entries:
            # сносим самые старые 10 %, чтобы не чистить на каждой вставке
            victims = max(1, min(count - self.max_entries + 1, self.max_entries // 10))
            self.conn.execute(
                "DELETE FROM suggest_cache WHERE key IN ("
                " SELECT key FROM suggest_cache ORDER BY created_at ASC LIMIT ?)",
                (victims,),
            )
        self.conn.commit()

    def get(self, key: str) -> list[dict] | None:
        with self.lock:
            row = self.conn.execute(
                "SELECT payload, created_at FROM suggest_cache WHERE key = ?", (key,)
            ).fetchone()
            if not row:
                return None
            payload, created = row
            if created < int(time.time()) - self.ttl:
                self.conn.execute("DELETE FROM suggest_cache WHERE key = ?", (key,))
                self.conn.commit()
                return None
            try:
                data = json.loads(payload)
            except ValueError:
                return None
            return data if isinstance(data, list) else None

    def put(self, key: str, endpoint: str, q: str, items: list[dict]) -> None:
        with self.lock:
            self.conn.execute(
                "INSERT OR REPLACE INTO suggest_cache"
                " (key, endpoint, q, payload, created_at) VALUES (?, ?, ?, ?, ?)",
                (key, endpoint, q, json.dumps(items, ensure_ascii=False), int(time.time())),
            )
            self.conn.commit()
            self._writes += 1
            if self._writes % 100 == 0:
                self._prune()

    def stats(self) -> dict:
        with self.lock:
            count, oldest = self.conn.execute(
                "SELECT COUNT(*), MIN(created_at) FROM suggest_cache"
            ).fetchone()
        return {"entries": count, "oldest": oldest, "ttl_days": round(self.ttl / 86400, 1)}


# ---------------------------------------------------------------------------
#  Ограничитель частоты: скользящее окно в минуту
# ---------------------------------------------------------------------------
class RateLimiter:
    def __init__(self, limit: int, window: int = 60) -> None:
        self.limit = limit
        self.window = window
        self.lock = threading.Lock()
        self.hits: dict[str, deque] = {}

    def allow(self, key: str) -> tuple[bool, int]:
        now = time.monotonic()
        with self.lock:
            if len(self.hits) > 20000:
                dead = [k for k, v in self.hits.items() if not v or now - v[-1] > self.window]
                for k in dead:
                    self.hits.pop(k, None)
            dq = self.hits.setdefault(key, deque())
            while dq and now - dq[0] > self.window:
                dq.popleft()
            if len(dq) >= self.limit:
                retry = int(self.window - (now - dq[0])) + 1
                return False, max(1, retry)
            dq.append(now)
            return True, 0


class Config:
    host = "127.0.0.1"
    port = 8123
    root = "."
    db = "data/suggest-cache.sqlite3"
    ttl_days = 7.0
    max_entries = 20000
    contact = ""
    offline = False
    hh_base = "https://api.hh.ru/suggests/"
    rate_ip = 120
    rate_global = 200
    trust_proxy = False
    cors_origins = ""


CFG = Config()
CACHE: SuggestCache | None = None
IP_LIMIT: RateLimiter | None = None
GLOBAL_LIMIT: RateLimiter | None = None
FLIGHT: dict[str, threading.Lock] = {}
FLIGHT_GUARD = threading.Lock()


def flight_lock(key: str) -> threading.Lock:
    with FLIGHT_GUARD:
        if len(FLIGHT) > 512:
            for k in [k for k, lk in FLIGHT.items() if not lk.locked()][:256]:
                FLIGHT.pop(k, None)
        lock = FLIGHT.get(key)
        if lock is None:
            lock = threading.Lock()
            FLIGHT[key] = lock
        return lock


# ---------------------------------------------------------------------------
#  Запрос к hh.ru
# ---------------------------------------------------------------------------
def user_agent() -> str:
    ua = "Resumio/1.0"
    if CFG.contact:
        ua += f" ({CFG.contact})"
    return ua


def fetch_hh(endpoint: str, text: str) -> list[dict]:
    if CFG.offline:
        raise RuntimeError("hh disabled (--offline)")

    url = CFG.hh_base.rstrip("/") + "/" + endpoint + "?text=" + quote(text)
    req = Request(
        url,
        headers={
            "User-Agent": user_agent(),
            "Accept": "application/json",
            "Accept-Language": "ru-RU,ru;q=0.9",
        },
    )
    with urlopen(req, timeout=5) as resp:
        raw = resp.read(RESPONSE_LIMIT)
    data = json.loads(raw.decode("utf-8", "replace"))
    items = []
    for entry in data.get("items") or []:
        if not isinstance(entry, dict):
            continue
        value = entry.get("text")
        if isinstance(value, str) and value.strip():
            items.append({"text": value.strip()[:200]})
        if len(items) >= ITEMS_LIMIT:
            break
    # города: сначала те, что начинаются с введённого, потом остальные
    if endpoint == "areas":
        low = text.casefold()
        items.sort(key=lambda it: 0 if it["text"].casefold().startswith(low) else 1)
    return items


# ---------------------------------------------------------------------------
#  HTTP
# ---------------------------------------------------------------------------
class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "Resumio"
    sys_version = ""

    # -- утилиты -----------------------------------------------------------
    def log_message(self, format, *args):  # noqa: A002 — глушим стандартный лог
        return

    def send_security_headers(self) -> None:
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "strict-origin-when-cross-origin")
        self.send_header("X-Frame-Options", "SAMEORIGIN")
        self.send_header("Permissions-Policy", "geolocation=(), microphone=(), camera=()")

    def send_cors_headers(self) -> None:
        """CORS для раздельного хостинга: статика на Pages, API на Render.

        Список разрешённых origin задаётся через RESUMIO_CORS_ORIGINS (через запятую).
        Пусто — заголовок не отправляется (локальная работа и same-origin деплой).
        """
        allowed = CFG.cors_origins.strip()
        if not allowed:
            return
        self.send_header("Vary", "Origin")
        if allowed == "*":
            self.send_header("Access-Control-Allow-Origin", "*")
            return
        origin = (self.headers.get("Origin") or "").rstrip("/")
        for item in allowed.split(","):
            if item.strip().rstrip("/") == origin and origin:
                self.send_header("Access-Control-Allow-Origin", origin)
                return

    def send_json(self, code: int, payload: dict, headers: dict | None = None) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_security_headers()
        self.send_cors_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def client_ip(self) -> str:
        if CFG.trust_proxy:
            forwarded = self.headers.get("X-Forwarded-For", "")
            if forwarded:
                return forwarded.split(",")[0].strip()[:64]
        return (self.client_address[0] if self.client_address else "?")[:64]

    # -- маршрутизация -----------------------------------------------------
    def do_GET(self):  # noqa: N802
        started = time.monotonic()
        parsed = urlparse(self.path)
        path = unquote(parsed.path)

        try:
            if path == "/api/health":
                self.send_json(
                    200,
                    {
                        "ok": True,
                        "offline": CFG.offline,
                        "cache": CACHE.stats() if CACHE else None,
                        "user_agent": user_agent(),
                    },
                )
                return
            if path.startswith("/api/suggest"):
                self.handle_suggest(parsed, started)
                return
            self.serve_static(path)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception:  # noqa: BLE001 — сервер не должен падать из-за одного запроса
            log("[error] " + traceback.format_exc(limit=3).replace("\n", " | "))
            try:
                self.send_json(500, {"error": "internal"})
            except Exception:
                pass

    do_HEAD = do_GET

    # -- статика -----------------------------------------------------------
    def serve_static(self, path: str) -> None:
        root = os.path.realpath(CFG.root)
        if path in ("", "/"):
            path = "/index.html"
        rel = path.lstrip("/").replace("\\", "/")
        parts = [p for p in rel.split("/") if p]
        if not parts or ".." in parts or any(p.startswith(".") for p in parts):
            self.send_json(404, {"error": "not found"})
            return
        if parts[0].lower() in DENY_DIRS:
            self.send_json(404, {"error": "not found"})
            return
        target = os.path.realpath(os.path.join(root, rel))
        if not (target == root or target.startswith(root + os.sep)):
            self.send_json(403, {"error": "forbidden"})
            return
        if os.path.isdir(target):
            target = os.path.join(target, "index.html")
        if not os.path.isfile(target):
            self.send_json(404, {"error": "not found"})
            return

        ext = os.path.splitext(target)[1].lower()
        if ext not in ALLOWED_STATIC_EXT:
            self.send_json(404, {"error": "not found"})
            return
        ctype = STATIC_TYPES.get(ext) or mimetypes.guess_type(target)[0] or "application/octet-stream"
        with open(target, "rb") as fh:
            body = fh.read()

        self.send_response(200)
        self.send_security_headers()
        self.send_cors_headers()
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        if ext == ".html":
            self.send_header("Cache-Control", "no-cache")
        else:
            self.send_header("Cache-Control", "public, max-age=3600")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    # -- подсказки ---------------------------------------------------------
    def handle_suggest(self, parsed, started: float) -> None:
        assert CACHE and IP_LIMIT and GLOBAL_LIMIT

        parts = [p for p in parsed.path.strip("/").split("/") if p]
        endpoint = parts[2] if len(parts) > 2 else ""
        if endpoint not in ENDPOINTS:
            # /api/suggest?type=skill_set — тоже поддерживаем
            endpoint = (parse_qs(parsed.query).get("type") or [""])[0]
        if endpoint not in ENDPOINTS:
            self.send_json(400, {"error": "bad endpoint", "allowed": sorted(ENDPOINTS)})
            return

        text = (parse_qs(parsed.query).get("text") or [""])[0].strip()
        text = " ".join(text.split())
        if not (TEXT_MIN <= len(text) <= TEXT_MAX) or not TEXT_RE.match(text):
            self.send_json(400, {"error": "bad text", "min": TEXT_MIN, "max": TEXT_MAX})
            return

        ip = self.client_ip()
        # кэш-хит не тратит лимит: иначе частые повторные префиксы
        # («Моск», «Москв», …) выжигают квоту и подсказки умирают с 429
        key = endpoint + "|" + text.casefold()
        cached = CACHE.get(key)
        if cached is not None:
            self.send_json(
                200,
                {"items": cached, "source": "hh", "cached": True},
                {"X-Cache": "hit"},
            )
            log(
                f"[suggest] {mask_ip(ip)} {endpoint} 200 hit "
                f"{int((time.monotonic() - started) * 1000)}ms"
            )
            return

        ok_ip, retry_ip = IP_LIMIT.allow(ip)
        if not ok_ip:
            self.send_json(429, {"error": "too many requests"}, {"Retry-After": str(retry_ip)})
            return
        ok_all, retry_all = GLOBAL_LIMIT.allow("global")
        if not ok_all:
            self.send_json(429, {"error": "service busy"}, {"Retry-After": str(retry_all)})
            return

        # одинаковые запросы от разных пользователей ждут один поход в hh
        with flight_lock(key):
            cached = CACHE.get(key)
            if cached is not None:
                self.send_json(
                    200,
                    {"items": cached, "source": "hh", "cached": True},
                    {"X-Cache": "hit"},
                )
                log(
                    f"[suggest] {mask_ip(ip)} {endpoint} 200 hit(flight) "
                    f"{int((time.monotonic() - started) * 1000)}ms"
                )
                return
            try:
                items = fetch_hh(endpoint, text)
            except (HTTPError, URLError, TimeoutError, ValueError, RuntimeError) as exc:
                log(f"[suggest] {mask_ip(ip)} {endpoint} 502 {type(exc).__name__}")
                self.send_json(502, {"error": "upstream unavailable"})
                return
            CACHE.put(key, endpoint, text, items)

        self.send_json(
            200,
            {"items": items, "source": "hh", "cached": False},
            {"X-Cache": "miss"},
        )
        log(
            f"[suggest] {mask_ip(ip)} {endpoint} 200 miss {len(items)}items "
            f"{int((time.monotonic() - started) * 1000)}ms"
        )


def cleanup_old_logs(root: str, days: int) -> None:
    """Удаляет файлы журналов старше N дней.

    152-ФЗ: срок хранения технических данных (в т.ч. сокращённых IP-адресов)
    ограничен, поэтому журналы не должны копиться бесконечно.
    """
    logs_dir = os.path.join(root, "logs")
    if not os.path.isdir(logs_dir) or days <= 0:
        return
    cutoff = time.time() - days * 86400
    removed = 0
    for name in os.listdir(logs_dir):
        if not (name.endswith(".log") or ".log." in name):
            continue
        path = os.path.join(logs_dir, name)
        try:
            if os.path.isfile(path) and os.path.getmtime(path) < cutoff:
                os.remove(path)
                removed += 1
        except OSError:
            pass
    if removed:
        log(f"[logs] удалено старых журналов: {removed} (хранение {days} дн.)")


def main() -> None:
    global CACHE, IP_LIMIT, GLOBAL_LIMIT
    parser = argparse.ArgumentParser(description="Резюмио: статика + прокси подсказок hh.ru")
    parser.add_argument("--host", default=os.environ.get("RESUMIO_HOST", CFG.host))
    parser.add_argument("--port", type=int, default=int(os.environ.get("RESUMIO_PORT", CFG.port)))
    parser.add_argument("--root", default=os.environ.get("RESUMIO_ROOT", os.path.dirname(os.path.abspath(__file__))))
    parser.add_argument("--db", default=os.environ.get("RESUMIO_DB", os.path.join(os.path.dirname(os.path.abspath(__file__)), "data", "suggest-cache.sqlite3")))
    parser.add_argument("--ttl-days", type=float, default=float(os.environ.get("RESUMIO_TTL_DAYS", CFG.ttl_days)))
    parser.add_argument("--max-entries", type=int, default=int(os.environ.get("RESUMIO_MAX_ENTRIES", CFG.max_entries)))
    parser.add_argument("--contact", default=os.environ.get("RESUMIO_CONTACT", CFG.contact), help="контакт для User-Agent (почта)")
    parser.add_argument("--offline", action="store_true", help="не ходить в hh.ru, отвечать 502")
    parser.add_argument("--hh-base", default=os.environ.get("RESUMIO_HH_BASE", CFG.hh_base), help="для тестов")
    parser.add_argument("--rate-ip", type=int, default=int(os.environ.get("RESUMIO_RATE_IP", CFG.rate_ip)))
    parser.add_argument("--rate-global", type=int, default=int(os.environ.get("RESUMIO_RATE_GLOBAL", CFG.rate_global)))
    parser.add_argument("--trust-proxy", action="store_true", help="брать IP из X-Forwarded-For")
    parser.add_argument("--cors-origins", default=os.environ.get("RESUMIO_CORS_ORIGINS", CFG.cors_origins), help="разрешённые Origin через запятую, или * (для раздельного хостинга)")
    parser.add_argument("--log-retention-days", type=int, default=int(os.environ.get("RESUMIO_LOG_RETENTION_DAYS", "30")), help="срок хранения журналов, дней")

    args = parser.parse_args()
    CFG.host, CFG.port, CFG.root = args.host, args.port, args.root
    CFG.db, CFG.ttl_days = args.db, args.ttl_days
    CFG.max_entries, CFG.contact = args.max_entries, args.contact.strip()
    CFG.offline, CFG.hh_base = args.offline, args.hh_base
    CFG.rate_ip, CFG.rate_global = args.rate_ip, args.rate_global
    CFG.trust_proxy = args.trust_proxy or os.environ.get("RESUMIO_TRUST_PROXY", "").strip().lower() in ("1", "true", "yes", "on")
    CFG.cors_origins = args.cors_origins

    cleanup_old_logs(CFG.root, args.log_retention_days)

    CACHE = SuggestCache(CFG.db, int(CFG.ttl_days * 86400), CFG.max_entries)
    IP_LIMIT = RateLimiter(CFG.rate_ip)
    GLOBAL_LIMIT = RateLimiter(CFG.rate_global)

    server = ThreadingHTTPServer((CFG.host, CFG.port), Handler)
    server.daemon_threads = True
    log(
        f"Резюмио: http://{CFG.host}:{CFG.port}/  root={os.path.realpath(CFG.root)}  "
        f"ttl={CFG.ttl_days}d  max={CFG.max_entries}  hh={'off' if CFG.offline else 'on'}  "
        f"UA={user_agent()!r}"
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        log("остановлен")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
