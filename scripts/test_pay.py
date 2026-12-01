#!/usr/bin/env python3
"""Сквозной тест оплаты Prodamus для server.py.

Поднимает сервер на свободном порту в демо-режиме (demo.payform.ru +
публичный демо-ключ из docs/payments-prodamus.md) и проверяет контракт:

  a) POST /api/pay/create -> mode=live, pay_url, order_id;
  b) вебхук с валидной подписью -> заказ paid;
  c) вебхук с неверной подписью -> 403, заказ остаётся pending;
  d) GET /api/pay/status -> paid + access_token + expires_at;
  e) повторный вебхук -> 200, состояние заказа не меняется;
  f) CORS preflight OPTIONS для https://rezumio.ru;
  g) без PRODAMUS_* -> mode=test, reason=prodamus_not_configured;
  h) после рестарта сервера оплаченный заказ остаётся paid (JSON-хранилище).

Запуск: python scripts/test_pay.py
Код возврата 0 — все проверки прошли.
"""
import hashlib
import hmac
import json
import os
import re
import secrets
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
# Публичный демо-ключ Prodamus из документации, не секрет.
DEMO_SECRET = "2y2aw4oknnke80bp1a8fniwuuq7tdkwmmuq7vwi4nzbr8z1182ftbn6p8mhw3bhz"
ORDER_RE = re.compile(r"^resumio-\d{8}-[a-z0-9]{6}$")
TOKEN_RE = re.compile(r"^[0-9a-f]{64}$")


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def http(method: str, url: str, data: bytes | None = None, headers: dict | None = None):
    req = urllib.request.Request(url, data=data, headers=headers or {}, method=method)
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, resp.read(), dict(resp.headers)
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read(), dict(exc.headers)


def get_json(url: str) -> tuple[int, dict]:
    code, raw, _ = http("GET", url)
    return code, json.loads(raw.decode("utf-8"))


def post_json(url: str, payload: dict) -> tuple[int, dict]:
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    code, raw, _ = http("POST", url, data, {"Content-Type": "application/json"})
    return code, json.loads(raw.decode("utf-8"))


# --- независимая реализация подписи Prodamus (по той же документации) ------
def sort_deep(value):
    if isinstance(value, dict):
        return {key: sort_deep(value[key]) for key in sorted(value)}
    if isinstance(value, list):
        return [sort_deep(item) for item in value]
    return str(value)


def signature(payload: dict, secret: str) -> str:
    body = json.dumps(sort_deep(payload), ensure_ascii=False, separators=(",", ":"))
    body = body.replace("/", r"\/")
    return hmac.new(secret.encode("utf-8"), body.encode("utf-8"), hashlib.sha256).hexdigest()


def multipart(fields: dict[str, str]) -> tuple[bytes, str]:
    boundary = "----resumio" + secrets.token_hex(8)
    chunks = []
    for name, value in fields.items():
        chunks.append(
            f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'
        )
    body = "".join(chunks).encode("utf-8") + f"--{boundary}--\r\n".encode("utf-8")
    return body, "multipart/form-data; boundary=" + boundary


def webhook_request(base: str, order_id: str, prodamus_id: str, sign_secret: str | None):
    """Собирает multipart-вебхук и шлёт его. sign_secret=None — подпись неверная."""
    submit = {
        "order_id": prodamus_id,
        "order_num": order_id,
        "sum": "99",
        "payment_status": "success",
        "payment_type": "Карта РФ",
        "products": [{"name": "Резюме PDF", "price": "99", "quantity": "1"}],
    }
    fields = {
        "order_id": prodamus_id,
        "order_num": order_id,
        "sum": "99",
        "payment_status": "success",
        "payment_type": "Карта РФ",
        "attempt": "1",
        "submit": json.dumps(submit, ensure_ascii=False),
    }
    body, content_type = multipart(fields)
    sign = signature(submit, sign_secret) if sign_secret else "f" * 64
    headers = {"Content-Type": content_type, "Sign": sign}
    code, raw, _ = http("POST", base + "/api/pay/prodamus/webhook", body, headers)
    return code, raw


def check(condition: bool, message: str) -> None:
    if not condition:
        raise AssertionError(message)


def wait_ready(base: str, proc: subprocess.Popen, timeout: float = 20.0) -> None:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if proc.poll() is not None:
            raise RuntimeError(f"сервер завершился с кодом {proc.returncode}")
        try:
            code, _ = get_json(base + "/api/health")
            if code == 200:
                return
        except (urllib.error.URLError, ConnectionError, OSError, ValueError):
            pass
        time.sleep(0.1)
    raise RuntimeError("сервер не поднялся за 20 с")


def read_orders(path: str) -> dict:
    with open(path, "r", encoding="utf-8") as fh:
        return json.load(fh)["orders"]


def start_server(port: int, orders_path: str, log_path: str, env: dict):
    log_fh = open(log_path, "a", encoding="utf-8")
    proc = subprocess.Popen(
        [
            sys.executable,
            os.path.join(ROOT, "server.py"),
            "--host",
            "127.0.0.1",
            "--port",
            str(port),
            "--offline",
            "--orders-db",
            orders_path,
        ],
        cwd=ROOT,
        env=env,
        stdout=log_fh,
        stderr=subprocess.STDOUT,
    )
    return proc, log_fh


def stop_server(proc: subprocess.Popen, log_fh) -> None:
    if proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)
    log_fh.close()


def main() -> int:
    tmp = tempfile.TemporaryDirectory(prefix="resumio-pay-")
    orders_path = os.path.join(tmp.name, "orders.json")
    log_path = os.path.join(tmp.name, "server.log")
    port = free_port()
    base = f"http://127.0.0.1:{port}"

    env = os.environ.copy()
    env.update(
        {
            "PRODAMUS_DEMO": "1",
            "PRODAMUS_SYS": "resumio",
            "PRODAMUS_SECRET": "test-secret-not-used-in-demo",
            "PAY_PRICE_RUB": "99",
            "PUBLIC_BASE_URL": "https://rezumio.ru",
        }
    )
    # Проверяем именно дефолтный список CORS, а не унаследованный из окружения.
    env.pop("RESUMIO_CORS_ORIGINS", None)

    log_fh = open(log_path, "w", encoding="utf-8")
    log_fh.close()
    proc, log_fh = start_server(port, orders_path, log_path, env)
    exit_code = 0
    try:
        wait_ready(base, proc)

        # (a) создание платежа ------------------------------------------------
        code, created = post_json(base + "/api/pay/create", {"email": "client@example.com"})
        check(code == 200, f"create: HTTP {code}, ожидали 200: {created}")
        check(created.get("mode") == "live", f"create: mode={created.get('mode')!r}, ожидали live")
        order_id = str(created.get("order_id", ""))
        pay_url = str(created.get("pay_url", ""))
        check(bool(ORDER_RE.match(order_id)), f"create: неверный order_id {order_id!r}")
        check(pay_url.startswith("https://demo.payform.ru/?"), f"create: неверный pay_url {pay_url[:80]}")
        check("signature=" in pay_url and "products%5B0%5D%5Bname%5D" in pay_url,
              "create: в pay_url нет подписи или товара")
        print(f"PASS a: /api/pay/create -> mode=live, order_id={order_id}")

        code, status = get_json(base + "/api/pay/status?order=" + order_id)
        check(code == 200 and status.get("status") == "pending",
              f"create: статус после создания {status}, ожидали pending")

        # (c) неверная подпись ------------------------------------------------
        code, created2 = post_json(base + "/api/pay/create", {})
        check(code == 200, f"create #2: HTTP {code}")
        order_id2 = str(created2.get("order_id", ""))
        check(bool(ORDER_RE.match(order_id2)), f"create #2: неверный order_id {order_id2!r}")

        code, raw = webhook_request(base, order_id2, "PROD-2", sign_secret=None)
        check(code == 403, f"webhook bad sign: HTTP {code}, ожидали 403 ({raw[:120]!r})")
        code, status = get_json(base + "/api/pay/status?order=" + order_id2)
        check(code == 200 and status.get("status") == "pending",
              f"webhook bad sign: статус {status}, ожидали pending")
        print("PASS c: вебхук с неверной подписью -> 403, заказ остался pending")

        # (b) валидный вебхук -------------------------------------------------
        code, raw = webhook_request(base, order_id, "PROD-1", DEMO_SECRET)
        check(code == 200, f"webhook ok: HTTP {code}, ожидали 200 ({raw[:120]!r})")
        check(raw == b"success", f"webhook ok: тело {raw!r}, ожидали b'success'")
        code, status = get_json(base + "/api/pay/status?order=" + order_id)
        check(code == 200 and status.get("status") == "paid",
              f"webhook ok: статус {status}, ожидали paid")
        print("PASS b: вебхук с валидной подписью -> 200 success, заказ paid")

        # (d) статус и access_token ------------------------------------------
        token = str(status.get("access_token", ""))
        expires_at = status.get("expires_at")
        check(bool(TOKEN_RE.match(token)), f"status: access_token {token[:16]!r}... не hex64")
        check(isinstance(expires_at, int), f"status: expires_at={expires_at!r} не int")
        assert isinstance(expires_at, int)
        ttl = expires_at - int(time.time())
        check(86000 <= ttl <= 86500, f"status: TTL {ttl} с, ожидали ~24 ч")
        print(f"PASS d: /api/pay/status -> paid, access_token={token[:12]}..., expires_at={expires_at} (TTL {ttl} с)")

        # (i) Word: без токена 402, с токеном файл, повтор — 429 на минуту ---
        hdrs = {"Content-Type": "application/json"}
        no_token = json.dumps({"resume": {"fio": "Тест Тестов"}}, ensure_ascii=False).encode("utf-8")
        code, raw, _ = http("POST", base + "/api/export/docx", no_token, hdrs)
        check(code == 402, f"docx без токена: HTTP {code}, ожидали 402 ({raw[:120]!r})")
        print("PASS i1: /api/export/docx без токена -> 402 payment_required")

        docx_body = json.dumps(
            {
                "resume": {"fio": "Тест Тестов", "position": "Инженер"},
                "accent": "#0B3D2E",
                "order_id": order_id,
                "access_token": token,
                "expires_at": expires_at,
            },
            ensure_ascii=False,
        ).encode("utf-8")
        code, raw, headers = http("POST", base + "/api/export/docx", docx_body, hdrs)
        check(code == 200 and raw[:2] == b"PK",
              f"docx #1: HTTP {code}, ожидали 200 с ZIP ({raw[:80]!r})")
        print(f"PASS i2: /api/export/docx по оплаченному заказу -> 200, {len(raw)} байт")

        code, raw, headers = http("POST", base + "/api/export/docx", docx_body, hdrs)
        try:
            second = json.loads(raw.decode("utf-8"))
        except ValueError:
            second = {}
        check(code == 429, f"docx #2: HTTP {code}, ожидали 429 ({raw[:120]!r})")
        check(second.get("error") == "download_cooldown", f"docx #2: ответ {second}")
        retry_after = int(headers.get("Retry-After", "0") or 0)
        check(0 < retry_after <= 61, f"docx #2: Retry-After={retry_after!r}")
        print(f"PASS i3: повторное скачивание того же заказа -> 429 download_cooldown "
              f"(Retry-After {retry_after} с)")

        # (e) идемпотентность -------------------------------------------------
        before = read_orders(orders_path)[order_id]
        code, raw = webhook_request(base, order_id, "PROD-1", DEMO_SECRET)
        check(code == 200 and raw == b"success", f"повторный вебхук: HTTP {code}, тело {raw!r}")
        after = read_orders(orders_path)[order_id]
        check(after.get("status") == "paid", f"повторный вебхук: статус {after.get('status')!r}")
        check(after.get("paid_at") == before.get("paid_at"),
              f"повторный вебхук изменил paid_at: {before.get('paid_at')} -> {after.get('paid_at')}")
        check(after.get("prodamus_order_id") == before.get("prodamus_order_id"),
              "повторный вебхук изменил prodamus_order_id")
        check(after.get("attempts") == before.get("attempts"),
              "повторный вебхук изменил attempts")
        print("PASS e: повторный вебхук -> 200 success, paid_at/статус не изменились")

        # (f) CORS preflight --------------------------------------------------
        code, _, headers = http(
            "OPTIONS",
            base + "/api/pay/create",
            headers={
                "Origin": "https://rezumio.ru",
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "content-type",
            },
        )
        check(code == 204, f"preflight: HTTP {code}, ожидали 204")
        check(headers.get("Access-Control-Allow-Origin") == "https://rezumio.ru",
              f"preflight: ACAO={headers.get('Access-Control-Allow-Origin')!r}")
        check("POST" in (headers.get("Access-Control-Allow-Methods") or ""),
              "preflight: нет POST в Allow-Methods")
        print("PASS f: OPTIONS /api/pay/create -> 204, CORS разрешает https://rezumio.ru")

        # (g) тестовый режим без настроек Prodamus ---------------------------
        stop_server(proc, log_fh)
        proc = log_fh = None
        env_test = env.copy()
        for key in ("PRODAMUS_DEMO", "PRODAMUS_SYS", "PRODAMUS_SECRET", "PRODAMUS_HOST"):
            env_test.pop(key, None)
        port_test = free_port()
        base_test = f"http://127.0.0.1:{port_test}"
        proc, log_fh = start_server(
            port_test,
            os.path.join(tmp.name, "orders_test_mode.json"),
            os.path.join(tmp.name, "server_test_mode.log"),
            env_test,
        )
        wait_ready(base_test, proc)
        code, test_mode = post_json(base_test + "/api/pay/create", {})
        check(code == 200, f"test mode: HTTP {code}, ожидали 200")
        check(
            test_mode.get("mode") == "test"
            and test_mode.get("reason") == "prodamus_not_configured",
            f"test mode: ответ {test_mode}",
        )
        print("PASS g: без PRODAMUS_* -> mode=test, reason=prodamus_not_configured")

        # (h) заказ переживает рестарт ---------------------------------------
        stop_server(proc, log_fh)
        proc = log_fh = None
        proc, log_fh = start_server(port, orders_path, log_path, env)
        wait_ready(base, proc)
        code, status = get_json(base + "/api/pay/status?order=" + order_id)
        check(code == 200 and status.get("status") == "paid",
              f"restart: статус {status}, ожидали paid")
        print("PASS h: после рестарта сервера заказ остался paid")

        print("ALL PASS (a-i)")
        return 0
    except Exception as exc:  # noqa: BLE001 — тест должен показать причину
        exit_code = 1
        print(f"FAIL: {exc}", file=sys.stderr)
        return exit_code
    finally:
        if proc is not None and proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)
        if log_fh is not None:
            log_fh.close()
        if exit_code:
            for path in (log_path, os.path.join(tmp.name, "server_test_mode.log")):
                if os.path.exists(path):
                    with open(path, "r", encoding="utf-8", errors="replace") as fh:
                        tail = fh.read()[-4000:].strip()
                    if tail:
                        print(f"--- {os.path.basename(path)} (tail) ---", file=sys.stderr)
                        print(tail, file=sys.stderr)
        tmp.cleanup()


if __name__ == "__main__":
    sys.exit(main())
