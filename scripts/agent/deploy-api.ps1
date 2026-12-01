# Деплой бэкенда Резюмио на Render по Deploy Hook (без браузера).
# Использование:  powershell -File deploy-api.ps1
#
# ВАЖНО: у Render сборка идёт поверх живой версии — старый контейнер продолжает
# отвечать на /api/health кодом 200, пока новый собирается. Ответ 200 здесь
# НЕ доказывает, что новый коммит уже в проде. Коммит подтверждается в панели
# (Settings -> Last successfully deployed commit) или в Logs: "Your service is live".
param(
  [string]$HookFile = "C:\Users\maxis\tools\resumio-deploy-hook.txt",
  [string]$Proxy = "http://127.0.0.1:10809",
  [int]$WaitSeconds = 180
)

$hook = (Get-Content $HookFile -Raw).Trim()
if (-not $hook) { Write-Error "пустой deploy hook: $HookFile"; exit 1 }

$env:HTTPS_PROXY = $Proxy
$env:HTTP_PROXY = $Proxy

Write-Host "POST hook..."
try {
  $r = Invoke-RestMethod -Method Post -Uri $hook -TimeoutSec 60
  Write-Host ("deploy id: " + $r.deploy.id)
} catch {
  Write-Error ("hook failed: " + $_.Exception.Message); exit 1
}

$health = "https://resumio-api-q695.onrender.com/api/health"
$deadline = (Get-Date).AddSeconds($WaitSeconds)
$lastOk = $false
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Seconds 10
  try {
    $h = Invoke-RestMethod -Uri $health -TimeoutSec 25
    $lastOk = ($h.ok -eq $true)
    Write-Host ("health ok=" + $h.ok)
  } catch {
    Write-Host ("health error: " + $_.Exception.Message)
    $lastOk = $false
  }
}
if ($lastOk) {
  Write-Host "сервис отвечает. Коммит проверьте в панели (Settings -> Last successfully deployed commit) или в Logs: 'Your service is live'."
  exit 0
}
Write-Warning "сервис не ответил за $WaitSeconds с — проверьте Logs в панели Render"
exit 2
