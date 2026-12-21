# 一键启动 Cutroom Studio（强制所有缓存与临时目录落到 E:\Cutroom，不占 C 盘）
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot "dev-env.ps1")

$port = if ($env:CUTROOM_PORT) { [int]$env:CUTROOM_PORT } else { 4318 }
$url = "http://127.0.0.1:$port"

# 若服务已在运行则直接打开浏览器
$listening = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
if (-not $listening) {
  $serverJs = Join-Path $root "apps\server\dist\index.js"
  if (-not (Test-Path $serverJs)) {
    Write-Host "未找到构建产物，正在执行 npm run build ..." -ForegroundColor Yellow
    Push-Location $root
    npm run build
    Pop-Location
  }
  Start-Process -FilePath "node" -ArgumentList $serverJs -WorkingDirectory $root -WindowStyle Minimized | Out-Null
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Milliseconds 300
    try {
      $r = Invoke-WebRequest -Uri "$url/api/state" -UseBasicParsing -TimeoutSec 2
      if ($r.StatusCode -eq 200) { break }
    } catch {}
  }
}

Start-Process $url | Out-Null
Write-Host "Cutroom Studio 已就绪: $url" -ForegroundColor Green
