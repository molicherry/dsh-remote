<#
  install-dsh-remote.ps1 — 把 dsh-remote 装进某个 DSH profile（默认 desktop）。

  用法：
    pwsh -File scripts\install-dsh-remote.ps1 -DryRun     # 只打印计划
    pwsh -File scripts\install-dsh-remote.ps1             # 装进 desktop
    pwsh -File scripts\install-dsh-remote.ps1 -Profile web
    pwsh -File scripts\install-dsh-remote.ps1 -Uninstall  # 卸掉（还原清单备份）

  做的事（desktop profile 由应用独占，dsh CLI 管不了它，所以走手工模式）：
    1. junction: <profile>\node_modules\dsh-remote  ->  <本仓库根>
    2. 在 profile 的 package.json 里加/更新 dependencies 与 dsh.profile.bundles
    3. 改之前先把 package.json 备份成 package.json.bak-<时间戳>
#>
[CmdletBinding()]
param(
  [string]$Profile = 'desktop',
  [string]$DshHome = (Join-Path $env:USERPROFILE '.dsh'),
  # 本仓库根就是插件包本身（package.json / lib / locale 都在根上）。
  [string]$PackageDir = (Split-Path -Parent $PSScriptRoot),
  [switch]$Uninstall,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

function Say([string]$text) { Write-Host $text }
function Step([string]$text) { Write-Host ("  · " + $text) }

# 无 BOM 的 UTF-8：Windows PowerShell 5.1 的 Set-Content -Encoding UTF8 会写 BOM，
# 而 Node 读这份 package.json 时 BOM 会让 JSON.parse 直接抛错。
function Write-Manifest([string]$path, $object) {
  $json = ($object | ConvertTo-Json -Depth 12) + "`n"
  [System.IO.File]::WriteAllText($path, $json, (New-Object System.Text.UTF8Encoding($false)))
}

if (-not (Test-Path -LiteralPath $PackageDir)) { throw "找不到包目录：$PackageDir" }
$packageDir = (Resolve-Path -LiteralPath $PackageDir).Path
$profileDir = Join-Path (Join-Path $DshHome 'profiles') $Profile
$manifestPath = Join-Path $profileDir 'package.json'
if (-not (Test-Path -LiteralPath $manifestPath)) { throw "找不到 profile 清单：$manifestPath" }

$name = 'dsh-remote'
$nodeModules = Join-Path $profileDir 'node_modules'
$linkPath = Join-Path $nodeModules $name

Say ("包        : " + $packageDir)
Say ("profile   : " + $Profile + "  (" + $profileDir + ")")
Say ("模式      : " + $(if ($Uninstall) { '卸载' } else { '安装' }) + $(if ($DryRun) { '（DryRun，不落改动）' } else { '' }))
Say ''

$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json

# ---------------------------------------------------------------- 卸载
if ($Uninstall) {
  if ($DryRun) {
    Step "会删掉 junction: $linkPath"
    Step "会从 dependencies / dsh.profile.bundles 里移除 $name"
    exit 0
  }
  $backup = "$manifestPath.bak-" + (Get-Date -Format 'yyyyMMdd-HHmmss')
  Copy-Item -LiteralPath $manifestPath -Destination $backup
  Step "已备份清单: $backup"
  if (Test-Path -LiteralPath $linkPath) {
    (Get-Item -LiteralPath $linkPath -Force).Delete()
    Step "已删 junction"
  }
  if ($manifest.dependencies.PSObject.Properties.Name -contains $name) { $manifest.dependencies.PSObject.Properties.Remove($name) }
  if ($manifest.dsh.profile.bundles -contains $name) {
    $manifest.dsh.profile.bundles = @($manifest.dsh.profile.bundles | Where-Object { $_ -ne $name })
  }
  Write-Manifest -path $manifestPath -object $manifest
  Step "已更新清单；完全退出桌面应用再打开生效"
  exit 0
}

# ---------------------------------------------------------------- 安装
if (-not $DryRun) {
  $backup = "$manifestPath.bak-" + (Get-Date -Format 'yyyyMMdd-HHmmss')
  Copy-Item -LiteralPath $manifestPath -Destination $backup
  Step "已备份清单: $backup"
}

# 1) junction
if (Test-Path -LiteralPath $linkPath) {
  $item = Get-Item -LiteralPath $linkPath -Force
  if ($item.LinkType -eq 'Junction' -and $item.Target -contains $packageDir) {
    Step "junction 已存在且指向正确，跳过"
  } else {
    if ($DryRun) { Step "会重建 junction: $linkPath" }
    else {
      $item.Delete()
      New-Item -ItemType Junction -Path $linkPath -Target $packageDir | Out-Null
      Step "已重建 junction"
    }
  }
} else {
  if ($DryRun) { Step "会建 junction: $linkPath -> $packageDir" }
  else {
    New-Item -ItemType Directory -Path $nodeModules -Force | Out-Null
    New-Item -ItemType Junction -Path $linkPath -Target $packageDir | Out-Null
    Step "已建 junction"
  }
}

# 2) 清单：依赖 + bundles
$spec = 'link:' + ($packageDir -replace '\\', '/')
$needSpec = $manifest.dependencies.$name -ne $spec
$needBundle = -not ($manifest.dsh.profile.bundles -contains $name)
if (-not $needSpec) { Step "依赖已是最新，跳过" }
if (-not $needBundle) { Step "bundles 里已有 $name，跳过" }
if ($DryRun) {
  if ($needSpec) { Step "会把 dependencies.$name 设成 $spec" }
  if ($needBundle) { Step "会把 $name 加进 dsh.profile.bundles" }
} else {
  if ($needSpec) { $manifest.dependencies | Add-Member -NotePropertyName $name -NotePropertyValue $spec -Force }
  if ($needBundle) { $manifest.dsh.profile.bundles = @($manifest.dsh.profile.bundles) + $name }
  Write-Manifest -path $manifestPath -object $manifest
  Step "已更新清单"
}

# 3) 装完自检：junction 指向对不对、清单登记没有、清单还能不能解析（DryRun 跳过）
if (-not $DryRun) {
$check = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
$linked = (Test-Path -LiteralPath $linkPath) -and ((Get-Item -LiteralPath $linkPath -Force).Target -contains $packageDir)
$listed = ($check.dsh.profile.bundles -contains $name) -and ($check.dependencies.PSObject.Properties.Name -contains $name)
Say ''
Say ($(if ($linked -and $listed) { '自检：junction 与清单都就位 ✓' } else { '自检：还有一项没落 —— 把上面的输出发我' }))
}

Say ''
Say '下一步：完全退出 DSH 桌面应用再打开，然后 设置 → 插件 → 组合包 dsh-remote → 那一行的「配置」。'
Say '         想确认插件有没有加载，重启后在别的窗口跑：'
Say '           curl.exe -i http://127.0.0.1:19387/dsh-remote/status'
Say '         401（要本机浏览器会话）= 已加载；404 = 还没加载。'
