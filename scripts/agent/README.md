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

`deploy-api.ps1` читает хук из `%USERPROFILE%\tools\resumio-deploy-hook.txt`.
**Хук — секрет**: в репозитории его нет и быть не должно.
