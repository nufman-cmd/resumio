#!/usr/bin/env python3
"""Тест /api/health: сборка отдаётся честно.

Проверяет, что health сообщает идентичность сборки и не выдумывает её:

  a) без RENDER_GIT_COMMIT -> build.commit = null (а не пустая строка и не "unknown");
  b) с RENDER_GIT_COMMIT   -> build.commit равен заданному, branch подхвачен;
  c) started_at — целое, близкое к текущему времени;
  d) остальные поля health не изменились (ok/offline/cache/user_agent).

Запуск: python scripts/test_health.py
"""
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def health(base: str, timeout: float = 20.0) -> dict:
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(base + "/api/health", timeout=5) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except (urllib.error.URLError, ConnectionError, OSError, ValueError) as exc:
            last = exc
            time.sleep(0.1)
    raise RuntimeError(f"сервер не ответил на /api/health: {last}")


def start(port: int, env: dict):
    log_fh = open(os.path.join(tempfile.gettempdir(), f"resumio-health-{port}.log"), "a", encoding="utf-8")
    proc = subprocess.Popen(
        [sys.executable, os.path.join(ROOT, "server.py"),
         "--host", "127.0.0.1", "--port", str(port), "--offline"],
        cwd=ROOT, env=env, stdout=log_fh, stderr=subprocess.STDOUT,
    )
    return proc, log_fh


def stop(proc, log_fh) -> None:
    if proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)
    log_fh.close()


def check(condition: bool, message: str) -> None:
    if not condition:
        raise AssertionError(message)


def main() -> int:
    base_env = os.environ.copy()
    for key in ("RENDER_GIT_COMMIT", "RENDER_GIT_BRANCH", "GIT_COMMIT"):
        base_env.pop(key, None)

    try:
        # (a) без переменных окружения — commit должен быть null
        port = free_port()
        proc, log_fh = start(port, base_env)
        try:
            data = health(f"http://127.0.0.1:{port}")
        finally:
            stop(proc, log_fh)
        build = data.get("build")
        check(isinstance(build, dict), f"a: нет объекта build в ответе: {data}")
        check(build.get("commit") is None,
              f"a: без RENDER_GIT_COMMIT commit={build.get('commit')!r}, ожидали null")
        check(build.get("branch") is None, f"a: branch={build.get('branch')!r}, ожидали null")
        check(isinstance(build.get("started_at"), int), f"a: started_at={build.get('started_at')!r} не int")
        check(0 <= int(time.time()) - build["started_at"] <= 120,
              f"a: started_at не похож на момент старта: {build['started_at']}")
        for key in ("ok", "offline", "cache", "user_agent"):
            check(key in data, f"a: пропало поле {key!r} из health")
        check(data.get("ok") is True, f"a: ok={data.get('ok')!r}")
        print("PASS a: без RENDER_GIT_COMMIT -> build.commit=null (идентичность честно неизвестна)")

        # (b) с переменными — commit и branch подхватываются
        env = base_env.copy()
        fake = "deadbeefcafe1234567890abcdef1234567890ab"
        env["RENDER_GIT_COMMIT"] = fake
        env["RENDER_GIT_BRANCH"] = "master"
        port = free_port()
        proc, log_fh = start(port, env)
        try:
            data = health(f"http://127.0.0.1:{port}")
        finally:
            stop(proc, log_fh)
        build = data["build"]
        check(build.get("commit") == fake, f"b: commit={build.get('commit')!r}, ожидали {fake}")
        check(build.get("branch") == "master", f"b: branch={build.get('branch')!r}")
        print(f"PASS b: с RENDER_GIT_COMMIT -> build.commit={fake[:7]}..., branch=master")

        print("ALL PASS (a-b)")
        return 0
    except Exception as exc:  # noqa: BLE001 — тест должен показать причину
        print(f"FAIL: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
