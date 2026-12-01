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
import hashlib
import hmac
import json
import mimetypes
import os
import re
import secrets
import sqlite3
import sys
import threading
import time
import traceback
from collections import deque
from email import message_from_bytes
from email.message import Message
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, quote, unquote, urlencode, urlparse
from urllib.request import Request, urlopen

import docx_export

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

# --- оплата через Prodamus ---------------------------------------------------
# Заказы: resumio-YYYYMMDD-xxxxxx (6 строчных букв/цифр).
PAY_ORDER_RE = re.compile(r"^resumio-\d{8}-[a-z0-9]{6}$")
# Простая проверка e-mail: без фанатизма, Prodamus всё равно проверит адрес.
PAY_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
PAY_CREATE_BODY_LIMIT = 16 * 1024
PAY_WEBHOOK_BODY_LIMIT = 1024 * 1024
PAY_TOKEN_TTL = 24 * 3600  # доступ к результату живёт 24 часа
DOCX_BODY_LIMIT = 256 * 1024  # резюме в JSON — с большим запасом
PAY_PRODUCT_NAME = "Резюме PDF"
# Публичный демо-ключ и хост из docs/payments-prodamus.md — только для проверки
# интеграции, реальные платежи через них не проходят.
PAY_PRODAMUS_DEMO_HOST = "demo.payform.ru"
PAY_PRODAMUS_DEMO_SECRET = "2y2aw4oknnke80bp1a8fniwuuq7tdkwmmuq7vwi4nzbr8z1182ftbn6p8mhw3bhz"
PAY_NOTIFY_URL_DEFAULT = "https://resumio-api-q695.onrender.com/api/pay/prodamus/webhook"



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


# ---------------------------------------------------------------------------
#  Заказы Prodamus: JSON-файл, атомарная запись, блокировка
# ---------------------------------------------------------------------------
def _sort_deep(value):
    """PHP-рецепт Prodamus: значения — строки, ключи отсортированы вглубь.

    Подписывается исходная вложенная структура (products как список словарей),
    а не плоские ключи вида products[0][name].
    """
    if isinstance(value, dict):
        return {k: _sort_deep(value[k]) for k in sorted(value)}
    if isinstance(value, list):
        return [_sort_deep(v) for v in value]
    return str(value)


def prodamus_signature(payload: dict, secret: str) -> str:
    """HMAC-SHA256 подпись Prodamus по docs/payments-prodamus.md."""
    body = json.dumps(_sort_deep(payload), ensure_ascii=False, separators=(",", ":"))
    # Prodamus (PHP) экранирует слеши в JSON; json.dumps этого не делает.
    # r"\/" — это ровно два символа: обратный слеш и слеш.
    body = body.replace("/", r"\/")
    return hmac.new(secret.encode("utf-8"), body.encode("utf-8"), hashlib.sha256).hexdigest()


def parse_multipart_form(body: bytes, content_type: str) -> dict[str, str]:
    """Разбирает multipart/form-data вебхука Prodamus.

    Поля читаем как текст; вложенный products нам не нужен — подпись
    проверяем по полю submit, как описано в документации.
    """
    raw = b"Content-Type: " + content_type.encode("latin-1", "replace") + b"\r\n\r\n" + body
    msg = message_from_bytes(raw)
    payload = msg.get_payload()
    if not isinstance(payload, list):
        raise ValueError("not multipart")
    fields: dict[str, str] = {}
    for part in payload:
        if not isinstance(part, Message):
            continue
        name = part.get_param("name", header="content-disposition")
        if not name:
            continue
        chunk = part.get_payload(decode=True)
        if isinstance(chunk, bytes):
            fields[str(name)] = chunk.decode("utf-8", "replace")
        elif isinstance(chunk, str):
            fields[str(name)] = chunk
        else:
            fields[str(name)] = ""
    return fields


def _safe_int(value, default: int = 0) -> int:
    try:
        return int(str(value).strip())
    except (TypeError, ValueError):
        return default


class OrderStore:
    """Заказы в data/orders.json.

    Запись атомарная (временный файл + os.replace), доступ — под Lock.
    Файл перечитывается только при старте: заказы переживают рестарт,
    пока жив диск Render.
    """

    def __init__(self, path: str) -> None:
        self.path = path
        self.lock = threading.Lock()
        self.orders: dict[str, dict] = {}
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        self._load()

    def _load(self) -> None:
        try:
            with open(self.path, "r", encoding="utf-8") as fh:
                data = json.load(fh)
        except FileNotFoundError:
            return
        except (OSError, ValueError) as exc:
            log(f"[pay] не прочитать {self.path} ({type(exc).__name__}); стартуем с пустого списка")
            try:
                os.replace(self.path, self.path + ".corrupt-" + time.strftime("%Y%m%d-%H%M%S"))
            except OSError:
                pass
            return
        orders = data.get("orders") if isinstance(data, dict) else None
        if isinstance(orders, dict):
            self.orders = {str(k): v for k, v in orders.items() if isinstance(v, dict)}
            log(f"[pay] загружено заказов: {len(self.orders)}")

    def _save_locked(self) -> None:
        tmp = self.path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump({"version": 1, "orders": self.orders}, fh, ensure_ascii=False, indent=1)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, self.path)

    def create(self, order_id: str, amount: int, email: str = "") -> dict:
        now = int(time.time())
        order = {
            "order_id": order_id,
            "created_at": now,
            "amount": int(amount),
            "status": "pending",
            "paid_at": None,
            "payment_type": "",
            "prodamus_order_id": "",
            "attempts": 0,
        }
        if email:
            order["email"] = email
        with self.lock:
            if order_id in self.orders:
                raise ValueError("duplicate order_id")
            self.orders[order_id] = order
            self._save_locked()
        return dict(order)

    def get(self, order_id: str) -> dict | None:
        with self.lock:
            order = self.orders.get(order_id)
            return dict(order) if order else None

    def mark_paid(
        self, order_id: str, prodamus_order_id: str, payment_type: str, attempt: int
    ) -> tuple[dict | None, bool]:
        """Переводит заказ в paid. Возвращает (заказ, уже_был_оплачен).

        Повторный вебхук не трогает paid_at — идемпотентность.
        """
        with self.lock:
            order = self.orders.get(order_id)
            if order is None:
                return None, False
            if order.get("status") == "paid":
                return dict(order), True
            order["status"] = "paid"
            order["paid_at"] = int(time.time())
            order["prodamus_order_id"] = str(prodamus_order_id)[:128]
            order["payment_type"] = str(payment_type)[:64]
            order["attempts"] = max(_safe_int(order.get("attempts")), max(0, attempt))
            self._save_locked()
            return dict(order), False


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
    cors_origins = (
        "https://nufman-cmd.github.io,"
        "https://rezumio.ru,"
        "https://www.rezumio.ru"
    )

    # --- оплата -----------------------------------------------------------
    prodamus_host = ""
    prodamus_secret = ""
    prodamus_sys = ""
    prodamus_demo = False
    prodamus_notify_url = PAY_NOTIFY_URL_DEFAULT
    pay_price = 99
    public_base_url = "https://rezumio.ru"
    pay_token_secret = ""
    orders_db = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data", "orders.json")
    pay_rate_ip = 10

    # Бесплатная выдача Word только в разработке: включается явно
    # (--dev или RESUME_DEV=1). По адресу запроса не определяем —
    # на Render все запросы приходят с внутреннего 127.0.0.1.
    dev = False


CFG = Config()
CACHE: SuggestCache | None = None
IP_LIMIT: RateLimiter | None = None
GLOBAL_LIMIT: RateLimiter | None = None
ORDERS: OrderStore | None = None
PAY_LIMIT: RateLimiter | None = None
DOCX_LIMIT: RateLimiter | None = None
# Отдельный лимит на заказ: после оплаты файл можно качать не чаще
# одного раза в минуту (требование владельца). Ключ — order_id из токена.
DOCX_ORDER_LIMIT: RateLimiter | None = None
FLIGHT: dict[str, threading.Lock] = {}
FLIGHT_GUARD = threading.Lock()

# Момент старта процесса: по нему видно, что контейнер действительно заменён,
# даже если хостинг не сообщает хеш коммита.
STARTED_AT = int(time.time())


def prodamus_credentials() -> tuple[str, str, str]:
    """Возвращает (host, secret, sys) для Prodamus.

    В демо-режиме принудительно берём demo.payform.ru и публичный ключ
    из документации: так платёжная ссылка реально открывается и подпись
    проверяется той же демо-формой. В обычном режиме нужны все три env.
    """
    if CFG.prodamus_demo:
        return (
            PAY_PRODAMUS_DEMO_HOST,
            PAY_PRODAMUS_DEMO_SECRET,
            CFG.prodamus_sys.strip() or "resumio",
        )
    host = CFG.prodamus_host.strip()
    if "://" in host:
        host = host.split("://", 1)[1]
    host = host.strip().strip("/")
    secret = CFG.prodamus_secret.strip()
    sys_code = CFG.prodamus_sys.strip()
    # sys — код платёжной системы. Он не обязателен: без него Prodamus
    # показывает на форме выбор способа оплаты. Требуем только хост и ключ.
    if not (host and secret):
        return "", "", ""
    return host, secret, sys_code


def access_token_secret() -> str:
    """Секрет для access_token: PAY_TOKEN_SECRET, иначе ключ Prodamus.

    В демо-режиме это публичный демо-ключ (настоящие данные он не защищает).
    """
    if CFG.pay_token_secret.strip():
        return CFG.pay_token_secret.strip()
    _, secret, _ = prodamus_credentials()
    return secret


def build_pay_url(order_id: str, email: str, amount: int) -> str:
    """Собирает подписанную ссылку на платёжную страницу Prodamus.

    Подпись считается по вложенной структуре (do, order_id, products, ...),
    а в query отдаём те же поля в плоском виде products[0][name] и т.д.
    """
    host, secret, sys_code = prodamus_credentials()
    if not secret:
        raise RuntimeError("prodamus is not configured")

    core = {
        "do": "pay",
        "order_id": order_id,
        "urlSuccess": f"{CFG.public_base_url.rstrip('/')}/success.html?order={quote(order_id)}",
        "urlNotification": CFG.prodamus_notify_url,
        "products": [
            {"name": PAY_PRODUCT_NAME, "price": str(amount), "quantity": "1"},
        ],
    }
    if sys_code:
        core["sys"] = sys_code
    if email:
        core["customer_email"] = email
    core["signature"] = prodamus_signature(core, secret)

    flat: dict[str, str] = {
        "do": core["do"],
        "order_id": core["order_id"],
        "urlSuccess": core["urlSuccess"],
        "urlNotification": core["urlNotification"],
        "products[0][name]": PAY_PRODUCT_NAME,
        "products[0][price]": str(amount),
        "products[0][quantity]": "1",
        "signature": core["signature"],
    }
    if sys_code:
        flat["sys"] = sys_code
    if email:
        flat["customer_email"] = email
    return f"https://{host}/?" + urlencode(flat)


def make_access_token(order_id: str, expires_at: int) -> str:
    """HMAC-SHA256 от order_id + expires_at.

    Формат сообщения фиксирован: f"{order_id}{expires_at}" — его же
    должна использовать будущая проверка токена на бэкенде.
    """
    secret = access_token_secret()
    if not secret:
        return ""
    message = f"{order_id}{expires_at}".encode("utf-8")
    return hmac.new(secret.encode("utf-8"), message, hashlib.sha256).hexdigest()


def verify_access_token(order_id: str, expires_at: int, token: str) -> bool:
    """Проверяет токен доступа к результату, выданный после оплаты.

    Токен привязан к заказу и сроку: подделать без секрета нельзя,
    перенести на другой заказ — тоже.
    """
    if not order_id or not token:
        return False
    if not PAY_ORDER_RE.match(order_id):
        return False
    if expires_at < int(time.time()):
        return False
    expected = make_access_token(order_id, expires_at)
    if not expected:
        return False
    return hmac.compare_digest(expected, token.strip().lower())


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


def build_info() -> dict:
    """Чем именно собран запущенный процесс — для проверки деплоя.

    Render подставляет RENDER_GIT_COMMIT при сборке. Без него (локальный запуск,
    другой хостинг) поля нет, и это честнее, чем выдумывать значение: пустой
    commit означает «идентичность сборки неизвестна», а не «всё хорошо».
    """
    commit = (os.environ.get("RENDER_GIT_COMMIT") or "").strip()
    if not commit:
        commit = (os.environ.get("GIT_COMMIT") or "").strip()
    return {
        "commit": commit or None,
        "branch": (os.environ.get("RENDER_GIT_BRANCH") or "").strip() or None,
        "started_at": STARTED_AT,
    }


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
                        "build": build_info(),
                    },
                )
                return
            if path.startswith("/api/suggest"):
                self.handle_suggest(parsed, started)
                return
            if path == "/api/pay/status":
                self.handle_pay_status(parsed)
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

    # -- POST: оплата ------------------------------------------------------
    def do_POST(self):  # noqa: N802
        parsed = urlparse(self.path)
        path = unquote(parsed.path)
        try:
            if path == "/api/pay/create":
                self.handle_pay_create()
                return
            if path == "/api/pay/prodamus/webhook":
                self.handle_pay_webhook()
                return
            if path == "/api/export/docx":
                self.handle_export_docx()
                return
            # Тело неизвестного POST не читаем — закрываем соединение,
            # чтобы не рассинхронизировать keep-alive.
            self.close_connection = True
            self.send_json(404, {"error": "not found"})
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception:  # noqa: BLE001
            log("[error] " + traceback.format_exc(limit=3).replace("\n", " | "))
            try:
                self.send_json(500, {"error": "internal"})
            except Exception:
                pass

    def do_OPTIONS(self):  # noqa: N802
        """CORS preflight: браузер проверяет /api/pay/* перед POST."""
        self.send_response(204)
        self.send_security_headers()
        self.send_cors_headers()
        self.send_header("Access-Control-Allow-Methods", "GET, POST, HEAD, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Max-Age", "86400")
        self.send_header("Content-Length", "0")
        self.end_headers()

    # -- чтение тела -------------------------------------------------------
    def read_request_body(self, limit: int) -> bytes | None:
        """Читает тело запроса. None — ответ уже отправлен (ошибка)."""
        raw_length = self.headers.get("Content-Length")
        if not raw_length:
            return b""
        try:
            length = int(raw_length)
        except ValueError:
            length = -1
        if length < 0 or length > limit:
            self.close_connection = True
            self.send_json(400, {"error": "body too large"})
            return None
        body = self.rfile.read(length)
        if len(body) != length:
            self.close_connection = True
            self.send_json(400, {"error": "short body"})
            return None
        return body

    def send_text(self, code: int, text: str) -> None:
        body = text.encode("utf-8")
        self.send_response(code)
        self.send_security_headers()
        self.send_cors_headers()
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    # -- экспорт в Word (.docx) --------------------------------------------
    def handle_export_docx(self) -> None:
        """Отдаёт резюме файлом Word: текст в нём настоящий, его читают ATS.

        Файл закрыт оплатой. Бесплатно он отдаётся только локальным
        запросам с 127.0.0.1 (разработка и тесты). Пока платёжный ключ
        не настроен, публичные запросы получают 503: бесплатный доступ
        в проде не выдаём никогда.
        """
        if DOCX_LIMIT is None:
            self.send_json(503, {"error": "export unavailable"})
            return
        ip = self.client_ip()
        allowed, retry_after = DOCX_LIMIT.allow(ip)
        if not allowed:
            self.send_json(429, {"error": "too many requests"}, {"Retry-After": str(retry_after)})
            return

        body = self.read_request_body(DOCX_BODY_LIMIT)
        if body is None:
            return
        try:
            data = json.loads(body.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            self.send_json(400, {"error": "bad json"})
            return
        if not isinstance(data, dict):
            self.send_json(400, {"error": "bad json"})
            return

        pay_host, _, _ = prodamus_credentials()
        # Локальность определяем по адресу TCP-соединения, а не по
        # X-Forwarded-For: заголовок подделывается и не годится для доступа.
        peer = (self.client_address[0] if self.client_address else "")[:64]
        # На Render приложение слушает за внутренним прокси, поэтому адрес
        # TCP-соединения у внешних запросов тоже 127.0.0.1. Бесплатную выдачу
        # разрешаем только при явно включённом режиме разработки.
        local_request = bool(getattr(CFG, "dev", False)) and peer in ("127.0.0.1", "::1", "localhost")
        # Платёжка не настроена — это поломка на нашей стороне, а не ошибка
        # в запросе. Отвечаем 503 до разбора полей: человеку нужно письмо
        # в поддержку, а не «resume required».
        if not local_request and not pay_host:
            self.send_json(503, {"error": "payment_unavailable",
                                 "support": "support@rezumio.ru"})
            log(f"[docx] 503 payment_not_configured ip={ip}")
            return

        resume = data.get("resume")
        if not isinstance(resume, dict):
            self.send_json(400, {"error": "resume required"})
            return

        if not local_request:
            order_id = data.get("order_id")
            token = data.get("access_token")
            try:
                expires_at = int(data.get("expires_at") or 0)
            except (TypeError, ValueError):
                expires_at = 0
            if not (isinstance(order_id, str) and isinstance(token, str)
                    and verify_access_token(order_id, expires_at, token)):
                self.send_json(402, {"error": "payment_required"})
                log(f"[docx] 402 ip={ip}")
                return
            # Оплата подтверждена, но один заказ не должен выкачивать файл
            # потоком: не чаще одного скачивания в минуту на order_id.
            if DOCX_ORDER_LIMIT is not None:
                allowed, retry_after = DOCX_ORDER_LIMIT.allow("order:" + order_id)
                if not allowed:
                    self.send_json(
                        429,
                        {"error": "download_cooldown",
                         "message": "Файл уже скачан, повторно через минуту"},
                        {"Retry-After": str(retry_after)},
                    )
                    log(f"[docx] 429 cooldown order={order_id} ip={ip}")
                    return

        try:
            payload = docx_export.build_docx(resume, str(data.get("accent") or ""))
        except Exception:  # noqa: BLE001 — битый JSON не должен ронять сервер
            log("[docx] " + traceback.format_exc(limit=2).replace("\n", " | "))
            self.send_json(500, {"error": "export failed"})
            return

        filename = docx_export.safe_filename(str(resume.get("fio") or ""))
        self.send_file(
            200, payload,
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            filename,
        )
        log(f"[docx] ok ip={ip} bytes={len(payload)}")

    def send_file(self, code: int, payload: bytes, content_type: str, filename: str) -> None:
        self.send_response(code)
        self.send_security_headers()
        self.send_cors_headers()
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(payload)))
        self.send_header(
            "Content-Disposition",
            'attachment; filename="resume.docx"; filename*=UTF-8\'\''
            + quote(filename, safe=""),
        )
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(payload)

    # -- оплата: создание заказа ------------------------------------------
    def handle_pay_create(self) -> None:
        if ORDERS is None or PAY_LIMIT is None:
            self.send_json(500, {"error": "payments unavailable"})
            return
        ip = self.client_ip()
        allowed, retry_after = PAY_LIMIT.allow(ip)
        if not allowed:
            self.send_json(429, {"error": "too many requests"}, {"Retry-After": str(retry_after)})
            log(f"[pay] create 429 ip={ip}")
            return

        body = self.read_request_body(PAY_CREATE_BODY_LIMIT)
        if body is None:
            return

        email = ""
        if body.strip():
            try:
                data = json.loads(body.decode("utf-8"))
            except (ValueError, UnicodeDecodeError):
                self.send_json(400, {"error": "bad json"})
                return
            if not isinstance(data, dict):
                self.send_json(400, {"error": "bad json"})
                return
            raw_email = data.get("email")
            if raw_email is not None:
                if not isinstance(raw_email, str):
                    self.send_json(400, {"error": "bad email"})
                    return
                email = raw_email.strip()
                if email and (len(email) > 254 or not PAY_EMAIL_RE.match(email)):
                    self.send_json(400, {"error": "bad email"})
                    return

        # Оплата не настроена — фронтенд показывает тестовый режим.
        if not prodamus_credentials()[1]:
            log(f"[pay] create test-mode (prodamus не настроен) ip={ip}")
            self.send_json(200, {"mode": "test", "reason": "prodamus_not_configured"})
            return

        amount = max(1, int(CFG.pay_price))
        order_id = ""
        for _ in range(8):
            suffix = "".join(secrets.choice("abcdefghijklmnopqrstuvwxyz0123456789") for _ in range(6))
            candidate = f"resumio-{time.strftime('%Y%m%d')}-{suffix}"
            if ORDERS.get(candidate) is None:
                order_id = candidate
                break
        if not order_id:
            self.send_json(500, {"error": "cannot create order"})
            return

        try:
            ORDERS.create(order_id, amount, email)
            pay_url = build_pay_url(order_id, email, amount)
        except (OSError, ValueError, RuntimeError) as exc:
            log(f"[pay] create 500 order={order_id}: {type(exc).__name__}: {exc}")
            self.send_json(500, {"error": "cannot create order"})
            return

        self.send_json(200, {"mode": "live", "pay_url": pay_url, "order_id": order_id})
        log(f"[pay] create 200 order={order_id} amount={amount} ip={ip}")

    # -- оплата: статус ----------------------------------------------------
    def handle_pay_status(self, parsed) -> None:
        if ORDERS is None:
            self.send_json(500, {"error": "payments unavailable"})
            return
        order_id = (parse_qs(parsed.query).get("order") or [""])[0].strip()
        if not order_id or len(order_id) > 64 or not PAY_ORDER_RE.match(order_id):
            self.send_json(400, {"error": "bad order"})
            return

        order = ORDERS.get(order_id)
        if order is None:
            self.send_json(200, {"status": "unknown"})
            return
        if order.get("status") != "paid":
            self.send_json(200, {"status": "pending"})
            return

        # Окно доступа отсчитывается от момента оплаты, а не от каждого запроса,
        # иначе повторными опросами статуса можно продлевать доступ бесконечно.
        paid_at = _safe_int(order.get("paid_at")) or int(time.time())
        expires_at = paid_at + PAY_TOKEN_TTL
        token = make_access_token(order_id, expires_at)
        if not token:
            log("[pay] status: не задан секрет для access_token")
            self.send_json(500, {"error": "token secret not configured"})
            return
        self.send_json(
            200,
            {"status": "paid", "access_token": token, "expires_at": expires_at},
        )

    # -- оплата: вебхук Prodamus ------------------------------------------
    def handle_pay_webhook(self) -> None:
        if ORDERS is None:
            self.send_json(500, {"error": "payments unavailable"})
            return
        content_type = self.headers.get("Content-Type", "")
        if not content_type.lower().startswith("multipart/form-data"):
            self.close_connection = True
            self.send_json(400, {"error": "multipart required"})
            return

        body = self.read_request_body(PAY_WEBHOOK_BODY_LIMIT)
        if body is None:
            return

        _, secret, _ = prodamus_credentials()
        if not secret:
            self.send_json(500, {"error": "prodamus_not_configured"})
            return

        sign = (self.headers.get("Sign") or "").strip().lower()
        try:
            fields = parse_multipart_form(body, content_type)
            submit = json.loads(fields.get("submit", ""))
            if not isinstance(submit, dict):
                raise ValueError("submit is not an object")
            expected = prodamus_signature(submit, secret)
        except (ValueError, TypeError):
            log("[pay] webhook 403: не удалось разобрать submit")
            self.send_json(403, {"error": "bad signature"})
            return

        if not sign or not hmac.compare_digest(expected, sign):
            log("[pay] webhook 403: подпись не совпала")
            self.send_json(403, {"error": "bad signature"})
            return

        # Проверка подписи пройдена, дальше доверяем полям формы.
        order_num = (fields.get("order_num") or "").strip()
        payment_status = (fields.get("payment_status") or "").strip()
        if payment_status != "success":
            log(f"[pay] webhook order={order_num or '?'} status={payment_status or '?'} — без изменений")
            self.send_text(200, "success")
            return
        if not order_num:
            log("[pay] webhook success без order_num — пропуск")
            self.send_text(200, "success")
            return

        order, already_paid = ORDERS.mark_paid(
            order_num,
            fields.get("order_id", ""),
            fields.get("payment_type", ""),
            _safe_int(fields.get("attempt")),
        )
        if order is None:
            # Не создаём заказ по вебхуку: оплата неизвестного заказа
            # не должна превращаться в доступ. Отвечаем 200, чтобы
            # Prodamus не ретраил бесконечно.
            log(f"[pay] webhook success по неизвестному заказу {order_num[:64]} — пропуск")
            self.send_text(200, "success")
            return
        if already_paid:
            log(f"[pay] webhook повтор по заказу {order_num} — уже paid")
        else:
            log(
                f"[pay] заказ {order_num} оплачен sum={fields.get('sum', '?')} "
                f"type={(fields.get('payment_type') or '')[:32]}"
            )
        self.send_text(200, "success")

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
    global CACHE, IP_LIMIT, GLOBAL_LIMIT, ORDERS, PAY_LIMIT, DOCX_LIMIT, DOCX_ORDER_LIMIT
    parser = argparse.ArgumentParser(description="Резюмио: статика + прокси подсказок hh.ru")
    parser.add_argument("--dev", action="store_true",
                        help="разрешить бесплатный экспорт Word с 127.0.0.1 (только для разработки)")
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
    # --- оплата Prodamus --------------------------------------------------
    parser.add_argument("--orders-db", default=os.environ.get("RESUMIO_ORDERS_DB", CFG.orders_db), help="JSON-файл заказов")
    parser.add_argument("--prodamus-host", default=os.environ.get("PRODAMUS_HOST", CFG.prodamus_host), help="хост платёжной формы, например resumio.payform.ru")
    parser.add_argument("--prodamus-secret", default=os.environ.get("PRODAMUS_SECRET", CFG.prodamus_secret), help="секретный ключ Prodamus")
    parser.add_argument("--prodamus-sys", default=os.environ.get("PRODAMUS_SYS", CFG.prodamus_sys), help="код системы (sys) в Prodamus")
    parser.add_argument("--prodamus-notify-url", default=os.environ.get("PRODAMUS_NOTIFY_URL", CFG.prodamus_notify_url), help="urlNotification для вебхука")
    parser.add_argument("--prodamus-demo", action="store_true", help="demo.payform.ru + публичный демо-ключ")
    parser.add_argument("--pay-price", type=int, default=int(os.environ.get("PAY_PRICE_RUB", CFG.pay_price)), help="цена, ₽")
    parser.add_argument("--public-base-url", default=os.environ.get("PUBLIC_BASE_URL", CFG.public_base_url), help="базовый URL витрины для urlSuccess")
    parser.add_argument("--pay-token-secret", default=os.environ.get("PAY_TOKEN_SECRET", CFG.pay_token_secret), help="секрет access_token (по умолчанию PRODAMUS_SECRET)")
    parser.add_argument("--pay-rate-ip", type=int, default=int(os.environ.get("PAY_RATE_IP", CFG.pay_rate_ip)), help="лимит создания платежей с одного IP в минуту")

    args = parser.parse_args()
    CFG.dev = bool(args.dev) or os.environ.get("RESUME_DEV", "").strip().lower() in ("1", "true", "yes", "on")
    CFG.host, CFG.port, CFG.root = args.host, args.port, args.root
    CFG.db, CFG.ttl_days = args.db, args.ttl_days
    CFG.max_entries, CFG.contact = args.max_entries, args.contact.strip()
    CFG.offline, CFG.hh_base = args.offline, args.hh_base
    CFG.rate_ip, CFG.rate_global = args.rate_ip, args.rate_global
    CFG.trust_proxy = args.trust_proxy or os.environ.get("RESUMIO_TRUST_PROXY", "").strip().lower() in ("1", "true", "yes", "on")
    CFG.cors_origins = args.cors_origins
    CFG.orders_db = args.orders_db
    CFG.prodamus_host = args.prodamus_host.strip()
    CFG.prodamus_secret = args.prodamus_secret.strip()
    CFG.prodamus_sys = args.prodamus_sys.strip()
    CFG.prodamus_notify_url = args.prodamus_notify_url.strip()
    CFG.prodamus_demo = args.prodamus_demo or os.environ.get("PRODAMUS_DEMO", "").strip().lower() in ("1", "true", "yes", "on")
    CFG.pay_price = max(1, args.pay_price)
    CFG.public_base_url = args.public_base_url.strip().rstrip("/") or "https://rezumio.ru"
    CFG.pay_token_secret = args.pay_token_secret.strip()

    cleanup_old_logs(CFG.root, args.log_retention_days)

    CACHE = SuggestCache(CFG.db, int(CFG.ttl_days * 86400), CFG.max_entries)
    IP_LIMIT = RateLimiter(CFG.rate_ip)
    GLOBAL_LIMIT = RateLimiter(CFG.rate_global)
    ORDERS = OrderStore(CFG.orders_db)
    PAY_LIMIT = RateLimiter(args.pay_rate_ip)
    DOCX_LIMIT = RateLimiter(20, 60)
    DOCX_ORDER_LIMIT = RateLimiter(1, 60)

    server = ThreadingHTTPServer((CFG.host, CFG.port), Handler)
    server.daemon_threads = True
    pay_host, _, _ = prodamus_credentials()
    pay_state = "demo" if CFG.prodamus_demo else ("on" if pay_host else "off")
    log(
        f"Резюмио: http://{CFG.host}:{CFG.port}/  root={os.path.realpath(CFG.root)}  "
        f"ttl={CFG.ttl_days}d  max={CFG.max_entries}  hh={'off' if CFG.offline else 'on'}  "
        f"pay={pay_state}  UA={user_agent()!r}"
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        log("остановлен")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
