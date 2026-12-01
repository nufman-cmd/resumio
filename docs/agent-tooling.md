# Обслуживание прода без ручных кликов (для агента)

Заметка для второго Гермеса и для себя: как из агента управлять Render, GitHub и деплоем
проекта, не спрашивая владельца «нажми кнопку». Всё ниже проверено на рабочей машине
1 декабря 2026, а не переписано из документации.

Секретов в файле нет и быть не должно: репозиторий публичный.

---

## 1. GitHub — только CLI, браузер не нужен

`gh` полностью закрывает работу с репозиторием: пуш, ветки, PR, issues, API.

Установка (Windows, без прав администратора):

```bash
# прямой zip с github.com может не скачиваться из РФ (objects.githubusercontent.com режется по SNI)
curl -sL -o gh.zip "https://ghfast.top/https://github.com/cli/cli/releases/download/v2.106.0/gh_2.106.0_windows_amd64.zip"
# ОБЯЗАТЕЛЬНО проверить подпись — зеркало подделывает что угодно
powershell -NoProfile -Command "(Get-AuthenticodeSignature 'gh.exe').Status; (Get-AuthenticodeSignature 'gh.exe').SignerCertificate.Subject"
```

Ожидаемо: `Valid` и `CN="GitHub, Inc."`. Если подпись не Valid — файл выбросить.

Распаковать в `%LOCALAPPDATA%\gh` и добавить `%LOCALAPPDATA%\gh\bin` в пользовательский PATH.

Авторизация:

```bash
gh auth login --hostname github.com --git-protocol https --web --scopes repo,workflow
gh auth setup-git
```

Device-код живёт ~15 минут — если владелец не успел, процесс падает с
`context deadline exceeded`, это нормально, просто выпустить новый.

**Ловушка с аккаунтами:** если в браузере залогинен не тот аккаунт, `gh` молча получит
токен от него. Проверять права, а не факт входа:

```bash
gh auth status
gh api repos/OWNER/REPO --jq '.permissions'   # нужен push: true
```

Пуш в `master` при отказе `Permission to ... denied` — это не токен, это чужой аккаунт.
Выход — разлогиниться в браузере (`github.com/logout`) и повторить device-flow.

---

## 2. Render — деплой через Deploy Hook, без браузера

Панель Render с российской сети недоступна напрямую (`dashboard.render.com` — CNAME на
`*.onrender.com`, режется по SNI). Нужен прокси/VPN, а вот **хук работает по обычному POST**.

Взять один раз в панели: **сервис → Settings → Deploy Hook → копировать**.
Вид: `https://api.render.com/deploy/srv-XXXX?key=YYYY`.

Положить вне репозитория, например `%LOCALAPPDATA%\..\tools\deploy-hook.txt` (в `.gitignore` его
не класть — просто держать вне рабочей копии).

Деплой:

```bash
curl -s -X POST "$(cat deploy-hook.txt)"     # → {"deploy":{"id":"dep-..."}}
```

Ответ `200` + `deploy.id` = сборка запущена.

**Чего 200 не доказывает.** У Render сборка идёт поверх живой версии: старый контейнер
всё это время отвечает `/api/health` кодом `200`. Поэтому `health ok` не означает
«новый коммит в проде».

Проверять идентичность сборки — она теперь есть в ответе health (`server.py`):

```json
{"ok": true, "build": {"commit": "deadbeef...", "branch": "master", "started_at": 1796123972}}
```

`commit` берётся из `RENDER_GIT_COMMIT` (Render подставляет сам), запасной вариант —
`GIT_COMMIT`. Нет переменной → `null`, а не выдуманное значение: «идентичность сборки
неизвестна» честнее ложного «всё хорошо». `started_at` — второй признак: видно, что
процесс перезапущен, даже если хостинг не сообщает хеш.

`deploy-api.ps1` делает оба слоя сразу и сверяет с локальным репозиторием:

```bash
powershell -File deploy-api.ps1 -Repo C:\Users\Aleks\resume-builder
# ожидаем коммит: 4a62db0...
# сейчас в проде: 4a62db0...
# POST hook... deploy id: dep-...
# ГОТОВО: в проде 4a62db0... (ветка master, процесс поднят 1796123972)
```

Без `-Repo` ждёт смены коммита относительно стартового — этого достаточно, чтобы не
перепутать старый контейнер с новым. Подтверждение вручную: панель
(`Settings → Last successfully deployed commit`) или Logs: `Your service is live`.

Ограничение: **переменные окружения хуком не задаются**. Их меняют только через
панель или через API-ключ (`Account menu → Account Settings → API Keys`, префикс `rnd_`).
Если предстоит менять env — просить ключ, а не кликать форму: ошибка в форме ломает прод.

---

## 3. GUI-браузер: какой браузер отдаёт дерево доступности

Замер на одной и той же странице, один и тот же инструмент (`computer_use`, cua-driver 0.21):

| Браузер | `capture(mode="ax")` | Клик по индексу |
|---|---|---|
| **Microsoft Edge** | **119 элементов** — ссылки, поля, кнопки, с координатами | да, попадает |
| Яндекс Браузер | **0 элементов** | нет, только пиксели |

Флаги `--force-renderer-accessibility` и `--enable-features=UiaProvider` **не помогают**
Яндекс Браузеру (26.11.1.1152) — проверено на изолированном профиле: окно в фокусе,
страница загружена, дерево пустое. Не тратить на это время: сразу пиксели либо Edge.

Контроль, что драйвер жив и дело не в нём: `capture(app="explorer.exe")` отдаёт 32 элемента.

Вывод: **всё, что требует логина, ведём в Edge.** Логинится владелец один раз, дальше агент
работает по индексам элементов.

Открыть нужное в Edge из терминала:

```bash
E="/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"
"$E" --new-window "https://dashboard.render.com/web/srv-XXXX/settings"
```

**Ловушка с профилями:** `--new-window` открывает окно в последнем активном профиле. После
чистки данных или создания нового профиля сессия «теряется» — панель показывает форму входа,
хотя владелец «только что вошёл» в другом профиле. Проверять заголовок окна в `list_windows`:
если там `Render Dashboard` и профиль называется иначе — это другой профиль.

---

## 4. Ловушки ввода в Chromium (Edge)

| Что | Поведение | Решение |
|---|---|---|
| `scroll` в фоне | `background_unavailable` на всех Chromium | `delivery_mode="foreground"` + `coordinate=[x,y]`; `element=N` для scroll не принимается |
| `ctrl+f`, `ctrl+tab` в фоне | тоже `background_unavailable` | `delivery_mode="foreground"` |
| `click(element=N)` | обычно работает в фоне | верить `effect`; при `suspicious_noop` — координаты |
| Пиксельный клик «в пустоту» | окно не получило фокус — PowerShell его перехватил | `AttachThreadInput` + `SetForegroundWindow` + проверка `GetForegroundWindow() -eq hwnd` |
| Координаты мимо | экран 125 %: `GetWindowRect` в логических px, скриншот в физических | `SetProcessDpiAwarenessContext(-4)` **до** любых вызовов |

Для длинных страниц удобнее клавиатура, чем колесо: `pageup`/`pagedown` в фоне проходят.

Скрытые значения (ключи, хуки) читаются так: `Tab` до кнопки «глаз», `Space` — значение
раскрывается, дальше клик по кнопке `Copy` и `Get-Clipboard -Raw`.

**Чтение состояния без кражи фокуса:** `ShowWindow(h, SW_SHOWNOACTIVATE=4)` на свёрнутом окне,
`PrintWindow(h, hdc, 2)` (PW_RENDERFULLCONTENT обязателен для Chromium) в `Bitmap`, сохранить PNG,
затем `ShowWindow(h, 6)`. Фокус остаётся у пользователя.

`MainWindowHandle` у свёрнутого окна ненадёжен (может указывать на helper 199×34 при x=−32000) —
искать окно через `EnumWindows` и брать наибольшее по площади с нужным заголовком.

---

## 5. Скрипты

Лежат вне репозитория, в `%USERPROFILE%\tools\` (Windows-машина). Содержимое переносится
копированием — файлы небольшие.

| Файл | Назначение |
|---|---|
| `click-edge.ps1 -Hwnd -X -Y` | клик с принудительным фокусом, DPI-aware, курсор возвращается на место |
| `focus-window.ps1 -Hwnd` | только фокус (AttachThreadInput + SetForegroundWindow) |
| `window-rect.ps1 -Hwnd` | окно и клиентская область в физических px |
| `capture-window.ps1 -Hwnd` | снимок окна через PrintWindow без вывода на передний план (свёрнутое окно показывает `SW_SHOWNOACTIVATE`, снимает, сворачивает обратно) |
| `click-at.ps1` | то же для окна Яндекс Браузера (поиск по `MainWindowHandle`) |
| `deploy-api.ps1` | POST deploy hook + сверка `build.commit` с git HEAD (`-Repo`) |
| `deploy-hook.txt` | сам хук — **секрет, в git не кладём** |

Скрипты лежат в репозитории: `scripts/agent/`. Они сохранены как **UTF-8 с BOM** — иначе
PowerShell 5.1 читает .ps1 как ANSI и на кириллице в комментариях падает с `UnexpectedToken`.
Если правите их на другой машине, сохраняйте так же.

Хук в репозиторий не входит: положить рядом (например `%USERPROFILE%\tools\deploy-hook.txt`)
и проверять `git status`, что файл не всплыл.

---

## 6. Что стоит помнить про сам Render (free)

- засыпает через ~15 минут простоя, первый запрос 30–60 с;
- диск эфемерный: `data/orders.json` и SQLite-кэш теряются при рестарте. Факт оплаты
  всегда перепроверяется через Prodamus по `order_id`, а не по локальному файлу;
- автодеплоя нет (у репозитория нет вебхука Render) — только Deploy Hook или Manual Deploy;
- `*.onrender.com` из РФ режется по SNI — проверять API через прокси, а сайт `rezumio.ru`
  (GitHub Pages) открывается напрямую.

---

## 7. Порядок действий для нового агента

1. `gh auth status` → `gh api repos/OWNER/REPO --jq '.permissions'` → нужен `push: true`.
2. Deploy Hook: у владельца или в `tools\deploy-hook.txt`. Проверить `POST` → `deploy.id`.
3. GUI-задачи требующие логина — только в Edge; проверить `capture(mode="ax")` даёт элементы.
4. Если элементы пусты — не гонять `capture` по кругу, а смотреть `list_windows` и профиль браузера.
5. Env-переменные Render — просить API-ключ `rnd_`, а не кликать форму.

---

## 8. Проверено (1 декабря 2026, рабочая машина)

- `gh` 2.106 в `%LOCALAPPDATA%\gh\bin`, вход как `nufman-cmd`, `permissions.push = true`;
  push `cb9f636` ушёл в `master` и `master:main`, refs совпали.
- Deploy Hook: `POST` → `{"deploy":{"id":"dep-dc7actm8bjmc73fivod0"}}`, `200`.
- Render Logs читаются деревом доступности целиком, кириллица в строках сервера не ломается:
  `01:02:29 PM ==> Your service is live`.
- `scripts/agent/window-rect.ps1` на живом окне Edge:
  `window=279,95..1365,911`, `client=1070x808`.
- Яндекс Браузер 26.11.1.1152 с `--force-renderer-accessibility` и
  `--enable-features=UiaProvider` на изолированном профиле: `0 interactable element(s)`
  при загруженной странице в фокусе. Контроль в той же сессии: `explorer.exe` — 32 элемента.

### Проверено на живом (1 декабря 2026)

Деплой `08c38ba` шёл 40 секунд. Пока собирался, `/api/health` **не содержал** поля `build`
вообще (старый контейнер), затем вернул:

```json
{"ok": true, "offline": false, ..., "build": {"commit": "08c38bade72b73b6f493300fbc195c5adef2600a", "branch": "master", "started_at": 1796124194}}
```

То есть проверка действительно различает старое и новое, а не просто «200 = ок».
Контракт после деплоя не поехал: `POST /api/pay/create` → `{"mode":"test",...}`,
`POST /api/export/docx` без токена → `503 payment_unavailable`, сайт `200`.
