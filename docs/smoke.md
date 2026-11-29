# Smoke Test Report — Резюмио

**Date:** 2026-11-29
**Base URL:** http://127.0.0.1:8124

---

## 1. URL Checks (HTTP code, Content-Type, Size)

| Проверка | Результат | OK/FAIL |
|----------|-----------|---------|
| / | 200, text/html; charset=utf-8, 29909 bytes | ✅ OK |
| /privacy.html | 200, text/html; charset=utf-8, 15825 bytes | ✅ OK |
| /consent.html | 200, text/html; charset=utf-8, 6862 bytes | ✅ OK |
| /app.html | 200, text/html; charset=utf-8, 15268 bytes | ✅ OK |
| /robots.txt | 200, text/plain; charset=utf-8, 1263 bytes | ✅ OK |
| /sitemap.xml | 200, application/xml; charset=utf-8, 561 bytes | ✅ OK |
| /llms.txt | 200, text/plain; charset=utf-8, 4901 bytes | ✅ OK |
| /assets/apple-touch-icon.png | 200, image/png, 1651 bytes | ✅ OK |

---

## 2. SSR Content Checks (Main Page)

| Проверка | Результат | OK/FAIL |
|----------|-----------|---------|
| Заголовок «Как составить резюме» в HTML | Найдено 2 раза | ✅ OK |
| Количество `<details>` в FAQ | 7 | ✅ OK |
| Текст «FAQPage» в JSON-LD | Найдено 1 раз | ✅ OK |

---

## 3. Security Headers on /

| Заголовок | Значение | OK/FAIL |
|-----------|----------|---------|
| X-Content-Type-Options | nosniff | ✅ OK |
| X-Frame-Options | SAMEORIGIN | ✅ OK |
| Referrer-Policy | strict-origin-when-cross-origin | ✅ OK |
| Cache-Control | no-cache | ✅ OK |

---

## 4. API & Robots Checks

| Проверка | Результат | OK/FAIL |
|----------|-----------|---------|
| /api/suggest без параметров → не 500 | HTTP 400 (валидный 4xx) | ✅ OK |
| /api/ закрыт в robots.txt (Disallow) | `Disallow: /api/` присутствует | ✅ OK |

---

## 5. External CDN Links in HTML

**All https:// links found:**
- https://resumio.ru/ (self)
- https://resumio.ru/#faq (self)
- https://resumio.ru/#product (self)
- https://resumio.ru/#webpage (self)
- https://resumio.ru/#website (self)
- https://resumio.ru/assets/og.png (self)
- https://schema.org (external)
- https://schema.org/InStock (external)

**External domains (excluding resumio.ru):**
- schema.org

| Проверка | Результат | OK/FAIL |
|----------|-----------|---------|
| Нет ссылок на внешние CDN, кроме schema.org | schema.org (стандарт разметки) | ✅ OK |

---

## Summary

- **OK:** 20
- **FAIL:** 0
- **Fail list:** (none)