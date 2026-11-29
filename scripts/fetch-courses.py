#!/usr/bin/env python3
"""Обновление реестра курсов js/data-courses.js из публичного API Stepik.

Без ключей и токенов: используются открытые эндпоинты search-results / courses / users.
Запуск:  python scripts/fetch-courses.py
"""
import html
import json
import os
import re
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor

TOPICS = [
    "python", "javascript", "java", "sql", "excel", "1с", "бухгалтер", "маркетинг", "seo",
    "дизайн", "ux", "photoshop", "figma", "управление проектами", "аналитика данных",
    "машинное обучение", "тестирование", "hr", "продажи", "английский", "финансы", "право",
    "охрана труда", "пожарная безопасность", "электробезопасность", "педагогика",
    "психология", "копирайтинг", "telegram", "autocad", "revit", "смета", "госзакупки",
    "кадровое дело", "делопроизводство", "логистика", "склад", "бережливое производство",
    "бизнес-анализ", "agile", "scrum", "c++", "c#", "go", "kotlin", "swift", "php", "linux",
    "docker", "kubernetes", "git", "алгоритмы", "статистика", "математика", "физика", "химия",
    "биология", "история", "обществознание", "русский язык", "егэ", "нутрициолог", "фитнес", "йога",
]
MIN_LEARNERS = 500
UA = {"User-Agent": "Resumio/1.0 (resume builder)", "Accept": "application/json"}
OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "js", "data-courses.js")


def get(url: str, timeout: int = 20) -> dict:
    try:
        req = urllib.request.Request(url, headers=UA)
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode("utf-8"))
    except Exception as exc:  # сеть может моргнуть — не роняем весь прогон
        return {"_err": f"{type(exc).__name__}: {exc}"}


def by_ids(kind: str, chunk: list) -> dict:
    q = "&".join(f"ids[]={i}" for i in chunk)
    return get(f"https://stepik.org/api/{kind}?{q}")


def clean(text: str) -> str:
    text = re.sub(r"<[^>]+>", "", text or "")
    text = html.unescape(text).replace("\u00a0", " ")
    text = re.sub(r'"([^"]{1,80})"', r"«\1»", text)
    return re.sub(r"\s+", " ", text.replace('"', "")).strip()


def main():
    jobs = [(t, p) for t in TOPICS for p in (1, 2)]

    def search(job):
        topic, page = job
        url = "https://stepik.org/api/search-results?" + urllib.parse.urlencode({"query": topic, "page": page})
        return get(url)

    found: dict = {}
    with ThreadPoolExecutor(max_workers=12) as pool:
        for data in pool.map(search, jobs):
            for item in data.get("search-results", []):
                if item.get("target_type") == "course" and item.get("course_title"):
                    found.setdefault(item["course"], clean(item["course_title"]))
    print(f"найдено уникальных курсов: {len(found)}")

    ids = list(found)
    chunks = [ids[i:i + 20] for i in range(0, len(ids), 20)]
    details: dict = {}
    with ThreadPoolExecutor(max_workers=10) as pool:
        for data in pool.map(lambda c: by_ids("courses", c), chunks):
            for c in data.get("courses", []):
                details[c["id"]] = c
    print(f"получены карточки: {len(details)}")

    owners = sorted({c.get("owner") for c in details.values() if c.get("owner")})
    ochunks = [owners[i:i + 20] for i in range(0, len(owners), 20)]
    names: dict = {}
    with ThreadPoolExecutor(max_workers=10) as pool:
        for data in pool.map(lambda c: by_ids("users", c), ochunks):
            for u in data.get("users", []):
                names[u["id"]] = clean(u.get("full_name") or u.get("short_name") or "")
    print(f"провайдеров: {len(names)}")

    rows, seen = [], set()
    for cid, c in details.items():
        if c.get("language") != "ru" or (c.get("learners_count") or 0) < MIN_LEARNERS:
            continue
        title = clean(c.get("title") or "")
        if len(title) < 4 or title.lower() in seen:
            continue
        seen.add(title.lower())
        rows.append({
            "t": title,
            "p": names.get(c.get("owner")) or "Stepik",
            "u": c.get("canonical_url") or "",
            "n": c.get("learners_count") or 0,
        })
    rows.sort(key=lambda r: -r["n"])

    js = ("// Реестр курсов: публичный API Stepik (search-results + courses + users), срез 2026-11-30.\n"
          "// Только реальные русскоязычные курсы, отсортированы по числу слушателей.\n"
          "// Обновление: python scripts/fetch-courses.py\n"
          "window.COURSE_LIST = " + json.dumps(rows, ensure_ascii=False, separators=(",", ":")) + ";\n")
    with open(OUT, "w", encoding="utf-8") as fh:
        fh.write(js)
    print(f"записано курсов: {len(rows)} → {OUT}")


if __name__ == "__main__":
    main()
