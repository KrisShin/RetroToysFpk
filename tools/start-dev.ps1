#requires -Version 5.1
<#
.SYNOPSIS
  RetroToys 本地一键启动脚本（Windows / PowerShell）。

.DESCRIPTION
  直接以开发模式运行 app/server/server.js：
    - ROM 默认读取仓库根目录的 GBA_Roms（不存在时回退 devdata\roms）；
    - 存档与用户配置写到 devdata\data\saves（与 fpk 运行时同一套逻辑）；
    - 监听 0.0.0.0，打印局域网地址，手机同一 Wi-Fi 下可直接打开测试；
    - Ctrl+C 结束服务。

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File tools\start-dev.ps1

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File tools\start-dev.ps1 -Port 8080 -RomDir D:\Roms
#>
[CmdletBinding()]
param(
  [int]$Port = 3000,
  [string]$RomDir = "",
  [string]$SaveDir = "",
  [string]$DataDir = "",
  [switch]$NoOpen
)

$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $PSScriptRoot
if (-not $Root) { $Root = (Get-Location).Path }

function Resolve-FullPath([string]$p) {
  if (-not $p) { return "" }
  if ([System.IO.Path]::IsPathRooted($p)) { return [System.IO.Path]::GetFullPath($p) }
  return [System.IO.Path]::GetFullPath((Join-Path (Get-Location).Path $p))
}

function Fail([string]$msg) {
  Write-Host ""
  Write-Host "[错误] $msg" -ForegroundColor Red
  exit 1
}

# ---------------------------------------------------------------- 环境检查
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Fail "未找到 Node.js。请先安装 Node.js 18 或更高版本，并确保 node 在 PATH 中。"
}

if (-not $RomDir) {
  foreach ($candidate in @((Join-Path $Root "GBA_Roms"), (Join-Path $Root "devdata\roms"))) {
    if (Test-Path -LiteralPath $candidate) { $RomDir = $candidate; break }
  }
}
$RomDir = Resolve-FullPath $RomDir
if (-not $RomDir) { Fail "未找到 ROM 目录，请用 -RomDir 指定。" }
if (-not (Test-Path -LiteralPath $RomDir)) { Fail "ROM 目录不存在：$RomDir" }

if (-not $SaveDir) { $SaveDir = Join-Path $Root "devdata\data\saves" }
if (-not $DataDir) { $DataDir = Join-Path $Root "devdata\data" }
$SaveDir = Resolve-FullPath $SaveDir
$DataDir = Resolve-FullPath $DataDir
New-Item -ItemType Directory -Force -Path $SaveDir, $DataDir | Out-Null

$WwwDir = Join-Path $Root "app\www"
$ServerJs = Join-Path $Root "app\server\server.js"
if (-not (Test-Path -LiteralPath $ServerJs)) { Fail "缺少服务文件：$ServerJs" }
if (-not (Test-Path -LiteralPath (Join-Path $WwwDir "index.html"))) { Fail "缺少前端文件：$WwwDir\index.html" }

$coreCount = @(Get-ChildItem -LiteralPath (Join-Path $WwwDir "emulatorjs\cores") -Filter "*-wasm.data" -ErrorAction SilentlyContinue).Count
if ($coreCount -eq 0) {
  Write-Host "[警告] 未找到模拟器 wasm 核心（app\www\emulatorjs\cores\*-wasm.data）。" -ForegroundColor Yellow
  Write-Host "       首次克隆仓库后请先执行：bash tools/build-www.sh <EmulatorJS/data 路径>" -ForegroundColor Yellow
}

$inUse = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue
if ($inUse) {
  Fail "端口 $Port 已被占用。请先关闭旧进程，或用 -Port 换一个端口。"
}

# ---------------------------------------------------------------- 运行环境
$env:NODE_ENV        = "production"
$env:PORT            = [string]$Port
$env:GATEWAY_PREFIX  = "/app/com-kris-retrotoys"
$env:RETRO_ROM_DIRS  = $RomDir
$env:RETRO_SAVE_DIR  = $SaveDir
$env:RETRO_DATA_DIR  = $DataDir
$env:RETRO_WWW_DIR   = $WwwDir
# 开发模式走 TCP 端口而不是飞牛网关的 Unix Socket
Remove-Item Env:SOCKET_PATH -ErrorAction SilentlyContinue

# ---------------------------------------------------------------- 局域网地址
$ips = @()
try {
  $route = Get-NetRoute -DestinationPrefix "0.0.0.0/0" -ErrorAction SilentlyContinue |
    Sort-Object RouteMetric | Select-Object -First 1
  if ($route) {
    $ips += Get-NetIPAddress -InterfaceIndex $route.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue |
      Select-Object -ExpandProperty IPAddress
  }
} catch {}
$ips += Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
  Where-Object { $_.IPAddress -notlike "127.*" -and $_.IPAddress -notlike "169.254.*" } |
  Select-Object -ExpandProperty IPAddress
$ips = $ips | Where-Object { $_ } | Select-Object -Unique

Write-Host ""
Write-Host "================ RetroToys 开发服务 ================" -ForegroundColor Cyan
Write-Host " Node    : $($nodeCmd.Source)"
Write-Host " ROM     : $RomDir"
Write-Host " 存档    : $SaveDir"
Write-Host " 数据    : $DataDir"
Write-Host " 本机    : http://localhost:$Port/" -ForegroundColor Green
foreach ($ip in $ips) {
  Write-Host " 手机    : http://${ip}:$Port/" -ForegroundColor Green
}
Write-Host "---------------------------------------------------"
Write-Host " 手机需与电脑处于同一局域网；首次运行如果打不开，"
Write-Host " 请在 Windows 防火墙弹窗中允许 Node.js 的入站访问。"
Write-Host " 按 Ctrl+C 停止服务。" -ForegroundColor DarkGray
Write-Host "==================================================="
Write-Host ""

if (-not $NoOpen) {
  try { Start-Process "http://localhost:$Port/" | Out-Null } catch {}
}

Push-Location (Join-Path $Root "app\server")
try {
  & $nodeCmd.Source $ServerJs
  $code = $LASTEXITCODE
} finally {
  Pop-Location
}
exit $code
