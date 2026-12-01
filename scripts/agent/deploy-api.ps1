# Деплой бэкенда Резюмио на Render по Deploy Hook (без браузера) + проверка коммита.
#
#   powershell -File deploy-api.ps1
#   powershell -File deploy-api.ps1 -Repo C:\Users\Aleks\resume-builder   # сверить с git HEAD
#
# Почему не «health 200 = готово»: у Render сборка идёт поверх живой версии, старый
# контейнер продолжает отвечать 200, пока собирается новый. Единственное честное
# доказательство — commit в ответе /api/health (сервер отдаёт RENDER_GIT_COMMIT).
param(
  [string]$HookFile = "C:\Users\maxis\tools\resumio-deploy-hook.txt",
  [string]$Proxy    = "http://127.0.0.1:10809",
  [string]$Repo     = "",
  [int]$WaitSeconds = 300
)

$health = "https://resumio-api-q695.onrender.com/api/health"

$hook = (Get-Content $HookFile -Raw).Trim()
if (-not $hook) { Write-Error "пустой deploy hook: $HookFile"; exit 1 }
$env:HTTPS_PROXY = $Proxy
$env:HTTP_PROXY  = $Proxy

# Ожидаемый коммит: из локального репозитория, если он указан.
$expected = $null
if ($Repo) {
  if (-not (Test-Path $Repo)) { Write-Error "нет каталога репозитория: $Repo"; exit 1 }
  $expected = (& git -C $Repo rev-parse HEAD).Trim()
  Write-Host ("ожидаем коммит: " + $expected)
}

# Стартовое состояние — чтобы отличить «новый контейнер» от «старый всё ещё живёт».
$before = $null
try { $before = (Invoke-RestMethod -Uri $health -TimeoutSec 25).build.commit } catch { }
Write-Host ("сейчас в проде: " + ($(if ($before) { $before } else { "неизвестно (health без build.commit)" })))

Write-Host "POST hook..."
try {
  $r = Invoke-RestMethod -Method Post -Uri $hook -TimeoutSec 60
  Write-Host ("deploy id: " + $r.deploy.id)
} catch {
  Write-Error ("hook failed: " + $_.Exception.Message); exit 1
}

$deadline = (Get-Date).AddSeconds($WaitSeconds)
$live = $null
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Seconds 10
  try {
    $b = (Invoke-RestMethod -Uri $health -TimeoutSec 25).build
  } catch {
    Write-Host ("health error: " + $_.Exception.Message)
    continue
  }
  if (-not $b -or -not $b.commit) {
    Write-Host "health ok, но build.commit пуст — сервис не сообщает сборку (старая версия кода?)"
    continue
  }
  if ($expected) {
    if ($b.commit -eq $expected) { $live = $b; break }
    Write-Host ("в проде " + $b.commit.Substring(0,7) + ", ждём " + $expected.Substring(0,7))
  } elseif ($b.commit -ne $before) {
    $live = $b; break          # без -Repo довольствуемся сменой коммита
  } else {
    Write-Host ("в проде по-прежнему " + $b.commit.Substring(0,7))
  }
}

if ($live) {
  Write-Host ("ГОТОВО: в проде " + $live.commit + " (ветка " + $live.branch + ", процесс поднят " + $live.started_at + ")")
  exit 0
}
if ($expected) {
  Write-Warning "за $WaitSeconds с коммит $expected не появился в проде — смотрите Logs в панели Render"
} else {
  Write-Warning "за $WaitSeconds с коммит не сменился — смотрите Logs в панели Render"
}
exit 2
