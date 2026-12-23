# 卸载后清理：删除本插件下载/生成的全部文件。
# 先停掉仍在运行的 llama-server（Windows 下运行中的二进制被进程占用，不先停会删不动）。
#
# 覆盖五类位置：
#   1. <插件目录>\runtime       —— 自带 embed 运行时 + runtime\llama（llama.cpp 二进制与全部 GGUF 模型）；
#   2. <插件目录>\.venv-argos   —— 旧版 venv（历史遗留，手动跑一次即可）；
#   3. <插件目录>\.cache        —— embed zip / llama.cpp 压缩包 / en→zh 模型安装包缓存；
#   4. %LOCALAPPDATA%\dsh-argos —— 更旧版默认 venv 位置（历史遗留）；
#   5. %USERPROFILE%\.local\share\argos-translate —— argostranslate 1.11 的模型真身
#      （settings.package_dirs 的 XDG 路径，不在运行时内；漏删它会让「删除」假成功、
#      重装检测到已装而跳过下载）。
#
# 用法：powershell -ExecutionPolicy Bypass -File scripts\uninstall-cleanup.ps1
# 重定向输出时 PowerShell 默认按 OEM 代码页（中文 Windows 为 GBK）编码，Node 侧按 UTF-8 解码会乱码；统一 UTF-8。
# 注意：必须用无 BOM 的 UTF8Encoding——[Text.Encoding]::UTF8 带前导 BOM，PS 5.1 会把 BOM
# 写进原生子命令的 stdin，子进程按 JSON 解析时会报 "Unexpected UTF-8 BOM"。
try { $u8 = New-Object System.Text.UTF8Encoding($false); [Console]::OutputEncoding = $u8; $OutputEncoding = $u8 } catch {}
$ErrorActionPreference = 'Stop'
$PluginDir = Split-Path $PSScriptRoot -Parent
# 运行中的 llama-server 会锁住 runtime\llama\bin\llama-server.exe：先停进程再删文件。
Get-Process llama-server -ErrorAction SilentlyContinue | Stop-Process -Force
$targets = @(
  (Join-Path $PluginDir 'runtime'),
  (Join-Path $PluginDir '.venv-argos'),
  (Join-Path $PluginDir '.cache'),
  (Join-Path $env:LOCALAPPDATA 'dsh-argos'),
  (Join-Path $env:USERPROFILE '.local\share\argos-translate')
)
foreach ($t in $targets) {
  if ($t -and (Test-Path $t)) {
    Remove-Item $t -Recurse -Force
    "removed $t"
  } else {
    "absent  $t"
  }
}
