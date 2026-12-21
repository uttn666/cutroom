# Cutroom 开发环境脚本：把所有临时目录与下载缓存定向到 E:\Cutroom，不占 C 盘
# 用法：. E:\Cutroom\scripts\dev-env.ps1

$root = Split-Path -Parent $PSScriptRoot
$cache = Join-Path $root ".cache"
$modelsCache = Join-Path $root "models\.cache"

$env:TEMP = Join-Path $cache "tmp"
$env:TMP = Join-Path $cache "tmp"
$env:TMPDIR = Join-Path $cache "tmp"
$env:NPM_CONFIG_CACHE = Join-Path $cache "npm"
$env:PIP_CACHE_DIR = Join-Path $cache "pip"
$env:UV_CACHE_DIR = Join-Path $cache "uv"
$env:XDG_CACHE_HOME = Join-Path $cache "xdg"
$env:PLAYWRIGHT_BROWSERS_PATH = Join-Path $cache "playwright"
$env:HF_HOME = Join-Path $modelsCache "hf"
$env:TORCH_HOME = Join-Path $modelsCache "torch"
$env:MODELSCOPE_CACHE = Join-Path $modelsCache "modelscope"
$env:U2NET_HOME = Join-Path $modelsCache "u2net"
$env:CUTROOM_MODELS_DIR = Join-Path $root "models"

$dirs = @(
  $env:TEMP, $env:NPM_CONFIG_CACHE, $env:PIP_CACHE_DIR, $env:UV_CACHE_DIR,
  $env:XDG_CACHE_HOME, $env:PLAYWRIGHT_BROWSERS_PATH,
  $env:HF_HOME, $env:TORCH_HOME, $env:MODELSCOPE_CACHE, $env:U2NET_HOME,
  $env:CUTROOM_MODELS_DIR
)
foreach ($d in $dirs) {
  New-Item -ItemType Directory -Force -Path $d | Out-Null
}

Write-Host "Cutroom caches redirected to $root (.cache / models\.cache)" -ForegroundColor Cyan
