# scripts/agent — помощники для агента (Windows)

Скрипты, которые позволяют агенту управлять браузером и деплоем без ручных кликов.
Полное описание, замеры и ловушки — в `docs/agent-tooling.md`.

Все файлы сохранены как **UTF-8 с BOM**: PowerShell 5.1 читает .ps1 без BOM как ANSI и
падает на кириллице в комментариях (`UnexpectedToken`). Не пересохраняйте их «как UTF-8»
без BOM.

| Файл | Вызов | Что делает |
|---|---|---|
| `focus-window.ps1` | `-Hwnd <id>` | вывести окно вперёд (AttachThreadInput + SetForegroundWindow), проверить результат |
| `window-rect.ps1` | `-Hwnd <id>` | координаты окна и клиентской области в физических пикселях |
| `click-edge.ps1` | `-Hwnd <id> -X <px> -Y <px>` | клик по координатам с принудительным фокусом, DPI-aware, курсор возвращается на место |
| `click-at.ps1` | `-X <px> -Y <px>` | то же, но окно ищется по `MainWindowHandle` процесса `browser` (Яндекс Браузер) |
| `capture-window.ps1` | `-Hwnd <id> [-Out path]` | снимок окна через PrintWindow (PW_RENDERFULLCONTENT) без кражи фокуса |
| `deploy-api.ps1` | `[-HookFile path] [-Proxy url] [-Repo path]` | POST Deploy Hook + ждёт, пока `build.commit` в `/api/health` совпадёт с `git HEAD` |
| `wstat.ps1` | `-Url <url> -Out <file> [-Wait 10] [-Down N] [-NoNav]` | снимает **текст страницы** из окна Edge в файл через UIA `TextPattern` — для Вордстата и выдачи Яндекса |

### `wstat.ps1` — зачем и три ловушки

Вордстат и SERP нельзя получить `curl`'ом (нужна сессия владельца), а гонять `computer_use`
на каждую страницу дорого по контексту. Скрипт берёт текст через `TextPattern` и пишет в UTF-8.

- Адресную строку заполнять **только через UIA `ValuePattern`**. `SendKeys` считает `% + ^ ~ ( )`
  спецсимволами: `%D0` в URL уходит как `Alt+D`, и навигация молча не происходит.
- Текст брать через `TextPattern`, **не через `Ctrl+A`/`Ctrl+C`**: после `Ctrl+L` выделение и
  копирование попадают в адресную строку, и в буфере оказывается URL.
- `-Down N` прокручивает страницу перед снятием — нужно, чтобы добраться до органики под рекламой.

`deploy-api.ps1` читает хук из `%USERPROFILE%\tools\resumio-deploy-hook.txt`.
**Хук — секрет**: в репозитории его нет и быть не должно.
