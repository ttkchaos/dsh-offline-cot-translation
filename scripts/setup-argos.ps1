# 回退路径：手动安装 argos-translate 离线整句翻译环境（自带 embed 运行时 + 依赖 + en→zh 模型 + 冒烟自检）。
# 插件按钮的主路径是纯 Node（lib/model-install.js 的 ensureEmbedRuntime），与本页逻辑一致；
# 本脚本供手动排障 / CI 使用（2026-12-23 起 Windows 主路径不再依赖系统 python，改用 embeddable 运行时）。
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File scripts\setup-argos.ps1
#   可选：-ModelUrl <url> -EmbedDir <dir> -SkipSmoke
#
# 装完后插件配置 argosPython 留空即可自动发现（默认运行时在 <插件目录>\runtime\python-embed，
# 模型缓存在 <插件目录>\.cache —— 全部落在插件包内，卸载即随包删除）。
param(
  [string]$ModelUrl = 'https://modelscope.cn/models/wer277/translate/resolve/master/translate-en_zh-1_9.argosmodel',
  [string]$EmbedDir = '',
  [switch]$SkipSmoke
)
# 重定向输出时 PowerShell 默认按 OEM 代码页（中文 Windows 为 GBK）编码，Node 侧按 UTF-8 解码会乱码；统一 UTF-8。
# 注意：必须用无 BOM 的 UTF8Encoding——[Text.Encoding]::UTF8 带前导 BOM，PS 5.1 会把 BOM
# 写进原生子命令的 stdin，子进程按 JSON 解析时会报 "Unexpected UTF-8 BOM"。
try { $u8 = New-Object System.Text.UTF8Encoding($false); [Console]::OutputEncoding = $u8; $OutputEncoding = $u8 } catch {}

$ErrorActionPreference = 'Stop'
$PluginDir = Split-Path $PSScriptRoot -Parent
if (-not $EmbedDir) { $EmbedDir = Join-Path $PluginDir 'runtime\python-embed' }
$py = Join-Path $EmbedDir 'python.exe'
$WorkerScript = Join-Path $PluginDir 'python\worker.py'
if (-not (Test-Path $WorkerScript)) { throw "worker.py not found at $WorkerScript" }
$CacheDir = Join-Path $PluginDir '.cache'
New-Item -ItemType Directory -Force -Path $CacheDir | Out-Null

# 1) 自带 embeddable 运行时：下载 zip（缓存）→ 解包 → 补 ._pth → 引导 pip → 装最小依赖。
#    zip 与 get-pip.py 都缓存在 .cache；重跑只补缺失步骤（Test-Path 幂等）。
$EmbedZipUrl = 'https://www.python.org/ftp/python/3.12.10/python-3.12.10-embed-amd64.zip'
$EmbedZip = Join-Path $CacheDir 'python-3.12.10-embed-amd64.zip'
if (-not (Test-Path $py)) {
  if (-not (Test-Path $EmbedZip)) {
    "downloading runtime from $EmbedZipUrl ..."
    Invoke-WebRequest -Uri $EmbedZipUrl -OutFile $EmbedZip -UseBasicParsing
  }
  "extracting runtime to $EmbedDir ..."
  New-Item -ItemType Directory -Force -Path $EmbedDir | Out-Null
  Expand-Archive -Path $EmbedZip -DestinationPath $EmbedDir -Force
  # embed 的 ._pth 默认不含 site；补 import site + Lib\site-packages 才能用 site-packages。
  $pth = Join-Path $EmbedDir 'python312._pth'
  $lines = @(Get-Content $pth)
  if ($lines -notcontains 'import site') { $lines += 'import site' }
  if ($lines -notcontains 'Lib\site-packages') { $lines += 'Lib\site-packages' }
  Set-Content -Path $pth -Value $lines -Encoding ascii
  $getPip = Join-Path $CacheDir 'get-pip.py'
  if (-not (Test-Path $getPip)) { Invoke-WebRequest -Uri 'https://bootstrap.pypa.io/get-pip.py' -OutFile $getPip -UseBasicParsing }
  "bootstrapping pip ..."
  & $py $getPip --no-warn-script-location
  if ($LASTEXITCODE -ne 0) { throw 'get-pip failed' }
} else {
  "runtime already present: $py"
}

# 2) 精确依赖（--no-deps 避开 stanza/spacy/torch；worker.py 注入 stanza/minisbd 空 stub 绕开硬导入）。
#    sacremoses 钉 0.1.1：argostranslate 1.11 元数据要求 sacremoses<0.2,>=0.0.53。
$deps = @(
  'argostranslate==1.11.0', 'ctranslate2', 'sentencepiece', 'sacremoses==0.1.1', 'packaging'
)
"installing deps ..."
& $py -m pip install --disable-pip-version-check --no-deps -q @deps -i https://mirrors.aliyun.com/pypi/simple
if ($LASTEXITCODE -ne 0) { throw 'pip install failed' }
"deps installed into $EmbedDir"

# 3) 模型：已装则跳过；否则下载（modelscope 国内直连实测 ~5s/67.5MB）并安装。
# 注意：PS 5.1 传含双引号的参数给原生 exe 会破坏引号（已知 bug），python -c 代码里不能出现双引号。
$hasModel = & $py -c @"
import sys, types
sys.modules.setdefault('stanza', types.ModuleType('stanza'))
import argostranslate.package as p
print(any(k.type == 'translate' and k.from_code == 'en' and k.to_code == 'zh' for k in p.get_installed_packages()))
"@
if ($hasModel.Trim() -ne 'True') {
  $tmp = Join-Path $CacheDir 'translate-en_zh-1_9.argosmodel'
  if (-not (Test-Path $tmp)) {
    "downloading model from $ModelUrl ..."
    # 流式下载并按 ~1% 粒度打印 PROGRESS 行（Host 的 parseSetupProgress 解析，设置页进度条用）。
    $req = [System.Net.HttpWebRequest]::Create($ModelUrl)
    $req.Timeout = 300000
    # modelscope 对 .NET 默认 UA 返回 403（2026-12-22 实测），浏览器 UA 才放行（200/67.5MB）。
    $req.UserAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'
    try { $resp = $req.GetResponse() } catch { throw "model download failed (network/HTTP): $($_.Exception.Message) | manual fallback: download $ModelUrl and save it as $tmp, then click install again" }
    try {
      $total = $resp.ContentLength
      $in = $resp.GetResponseStream()
      $out = [System.IO.File]::Create($tmp)
      try {
        $buf = New-Object byte[] 262144
        $done = 0
        $lastPct = -1.0
        while (($n = $in.Read($buf, 0, $buf.Length)) -gt 0) {
          $out.Write($buf, 0, $n)
          $done += $n
          if ($total -gt 0) {
            $pct = [math]::Round($done * 100.0 / $total, 1)
            if ($pct -ge ($lastPct + 1.0) -or $pct -ge 99.9) {
              Write-Host ("PROGRESS {0:0.0} {1:N1}/{2:N1}MB" -f $pct, ($done / 1MB), ($total / 1MB))
              $lastPct = $pct
            }
          }
        }
      } finally {
        $out.Close()
        $in.Close()
      }
    } finally {
      $resp.Close()
    }
    "downloaded $([math]::Round((Get-Item $tmp).Length / 1MB, 1)) MB"
  }
  # 经 worker.py --install 安装（内部注入 stanza stub，绕开 argostranslate 的模块级硬导入）。
  & $py $WorkerScript --install "$tmp"
  if ($LASTEXITCODE -ne 0) { throw 'model install failed' }
  "model installed"
} else {
  'model already installed'
}

# 4) 冒烟自检：直接跑 worker.py，验证协议与整句翻译。
if (-not $SkipSmoke) {
  $req = '{"id":1,"lines":["I want to go home because it is raining outside."]' + '}'
  $out = $req | & $py $WorkerScript 2>&1
  $res = ($out | Where-Object { $_ -match '"id":\s*1' } | Select-Object -Last 1)
  if (-not $res) { throw "smoke failed; worker output:`n$out" }
  "smoke response: $res"
}

""
"Setup complete. Plugin config: argosPython = $py (or leave empty for auto-discovery)."
"Toggle bilingual output with showEnglish (default true)."
