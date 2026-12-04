# Antigravity Hakimi - Windows 更新接管 runner
#
# 由 dist/updater.js 里的接管块以 detached 方式拉起（用户点了「重启以更新」之后）。
# 职责：等主进程退出 → 跑官方 NSIS 安装器 → 等新版本落地 → 用新版 exe 的
# ELECTRON_RUN_AS_NODE 模式重打补丁 → 拉起应用。
#
# 独立运行方式（调试）：
#   powershell -NoProfile -ExecutionPolicy Bypass -File update-runner.ps1 -DryRun
#
# 日志：%LOCALAPPDATA%\AntigravityContextMeter\logs\update-runner.log

param(
    [switch]$DryRun,
    [int]$ExitWaitSeconds = 60,
    [int]$InstallWaitSeconds = 300
)

$ErrorActionPreference = 'Continue'

$Base      = Join-Path $env:LOCALAPPDATA 'AntigravityContextMeter'
$LogDir    = Join-Path $Base 'logs'
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$Log       = Join-Path $LogDir 'update-runner.log'
$ConfigPath = Join-Path $Base 'repatch\config.json'
$RepatchJs = Join-Path $Base 'repatch\windows\repatch.js'
$AckPath   = Join-Path $Base 'runner-start.ack'

# 尽早写 ack：主进程会同步等这个文件，确认执行器真的起来了才退出应用。
# 如果这里没写成功，主进程会取消退出并提示用户，而不是留下「应用关了却没更新」的死状态。
try {
    Set-Content -Path $AckPath -Value (Get-Date -Format 'o') -Encoding UTF8 -Force
} catch {}

function Write-Log([string]$Message) {
    $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
    Add-Content -Path $Log -Value $line -Encoding UTF8
}

function Invoke-HakimiNode {
    # 用 Antigravity.exe 的 ELECTRON_RUN_AS_NODE 模式执行重打脚本。
    # 注意：& $exe 的 stdout 在 PowerShell 里会与 Electron 的 crashpad 错误交错、甚至丢失，
    # 所以统一走 Start-Process 重定向到临时文件。
    param(
        [string]$Exe,
        [string]$Script,
        [string[]]$ScriptArgs = @()
    )
    $outFile = [System.IO.Path]::GetTempFileName()
    $errFile = [System.IO.Path]::GetTempFileName()
    $prev = $env:ELECTRON_RUN_AS_NODE
    $env:ELECTRON_RUN_AS_NODE = '1'
    try {
        $argList = @($Script) + $ScriptArgs
        $p = Start-Process -FilePath $Exe -ArgumentList $argList -NoNewWindow -Wait -PassThru `
            -RedirectStandardOutput $outFile -RedirectStandardError $errFile
        $stdout = if (Test-Path $outFile) { [System.IO.File]::ReadAllText($outFile, [System.Text.Encoding]::UTF8) } else { '' }
        $stderr = if (Test-Path $errFile) { [System.IO.File]::ReadAllText($errFile, [System.Text.Encoding]::UTF8) } else { '' }
        return [pscustomobject]@{ ExitCode = $p.ExitCode; StdOut = $stdout; StdErr = $stderr }
    } finally {
        if ($null -ne $prev) { $env:ELECTRON_RUN_AS_NODE = $prev }
        else { Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue }
        Remove-Item $outFile, $errFile -Force -ErrorAction SilentlyContinue
    }
}

function Get-AsarVersion([string]$Exe, [string]$RepatchJs) {
    try {
        $r = Invoke-HakimiNode -Exe $Exe -Script $RepatchJs -ScriptArgs @('--version')
        $line = ($r.StdOut -split "`r?`n" | Where-Object { $_.Trim() } | Select-Object -First 1)
        if ($line) { return $line.Trim() }
        return $null
    } catch {
        return $null
    }
}

Write-Log "runner start (DryRun=$DryRun)"

if (-not (Test-Path $ConfigPath)) {
    Write-Log "[x] 缺少 $ConfigPath，放弃接管"
    exit 2
}
$cfg        = Get-Content $ConfigPath -Raw | ConvertFrom-Json
$InstallDir = $cfg.installDir

# 独立副本与官方安装共用这一个重打器目录：优先用接管时写下的「实际安装目录」，
# 否则副本里点更新会去重打官方目录。
$PendingFile = Join-Path $Base 'pending-update.json'
if (Test-Path $PendingFile) {
    try {
        $pd = Get-Content $PendingFile -Raw | ConvertFrom-Json
        if ($pd.installDir -and (Test-Path (Join-Path $pd.installDir 'Antigravity.exe'))) {
            $InstallDir = $pd.installDir
            Write-Log "使用 pending 里的安装目录: $InstallDir (fromVersion=$($pd.fromVersion))"
        }
    } catch {
        Write-Log "[!] 读取 pending-update.json 失败: $($_.Exception.Message)"
    }
}

$Exe        = Join-Path $InstallDir 'Antigravity.exe'

if (-not (Test-Path $Exe)) {
    Write-Log "[x] 找不到 $Exe，放弃接管"
    exit 2
}

# 1) 等所有 Antigravity 主进程退出（我们自己的 ELECTRON_RUN_AS_NODE 进程也会叫这个名字，
#    所以这一步必须在调用重打器之前完成）。
$deadline = (Get-Date).AddSeconds($ExitWaitSeconds)
while ((Get-Date) -lt $deadline) {
    $alive = @(Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -eq $Exe })
    if ($alive.Count -eq 0) { break }
    Start-Sleep -Milliseconds 500
}
$stillAlive = @(Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -eq $Exe }).Count
if ($stillAlive -gt 0) {
    Write-Log "[!] 等待退出超时，仍有 $stillAlive 个进程；继续尝试安装"
} else {
    Write-Log '应用已退出'
}

# 2) 找下载好的安装器
$PendingDir = Join-Path $env:LOCALAPPDATA 'antigravity-updater\pending'
$Installer  = $null
if (Test-Path $PendingDir) {
    $Installer = Get-ChildItem -Path $PendingDir -Filter '*.exe' -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
}

$beforeVersion = Get-AsarVersion $Exe $RepatchJs
$AsarPath = Join-Path $InstallDir 'resources\app.asar'
$beforeStamp = if (Test-Path $AsarPath) {
    $fi = Get-Item $AsarPath
    "{0}:{1}" -f $fi.Length, $fi.LastWriteTimeUtc.Ticks
} else { 'none' }
Write-Log "当前版本: $beforeVersion (asar=$beforeStamp)"

if ($null -eq $Installer) {
    Write-Log '[!] pending 目录没有安装器，跳过安装（只做重打）'
} elseif ($DryRun) {
    Write-Log "[DryRun] 将执行: $($Installer.FullName) --updated"
} else {
    Write-Log "开始安装: $($Installer.FullName)"
    try {
        $proc = Start-Process -FilePath $Installer.FullName -ArgumentList '--updated' -PassThru -ErrorAction Stop
        $proc.WaitForExit($InstallWaitSeconds * 1000) | Out-Null
        Write-Log "安装器退出码: $($proc.ExitCode)"
    } catch {
        Write-Log "[x] 安装器启动失败: $($_.Exception.Message)"
    }

    # NSIS 常见「启动器退出但真实安装在另一个进程」：轮询 asar 变化 + 版本变化
    $deadline = (Get-Date).AddSeconds($InstallWaitSeconds)
    $afterVersion = $beforeVersion
    $changed = $false
    while ((Get-Date) -lt $deadline) {
        if (Test-Path $AsarPath) {
            $fi = Get-Item $AsarPath
            $stamp = "{0}:{1}" -f $fi.Length, $fi.LastWriteTimeUtc.Ticks
            if ($stamp -ne $beforeStamp) {
                # 再观察一次，确认写入已经稳定
                Start-Sleep -Seconds 2
                $fi2 = Get-Item $AsarPath
                if ($fi2.Length -eq $fi.Length) { $changed = $true; break }
            }
        }
        Start-Sleep -Seconds 2
    }
    $afterVersion = Get-AsarVersion $Exe $RepatchJs
    Write-Log ("安装后版本: {0} (asar 变化={1})" -f $afterVersion, $changed)
}

# 2.4) 安装器有时会在装完后自己把应用拉起来（即使没传 --force-run）。
#      这个实例会把 asar 锁住、并且加载的是未打补丁的代码，必须清掉再重打。
function Stop-AppInstances([string]$Exe, [string]$Reason) {
    $killed = 0
    Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue | ForEach-Object {
        try {
            if (-not $Exe -or $_.Path -eq $Exe) {
                Stop-Process -Id $_.Id -Force -ErrorAction Stop
                $killed++
            }
        } catch { }
    }
    if ($killed -gt 0) { Write-Log "清理实例（$Reason）: $killed 个" }
    return $killed
}

if (-not $DryRun) {
    Stop-AppInstances -Exe $Exe -Reason '安装器自动启动' | Out-Null
    Start-Sleep -Seconds 3
}

# 2.5) 等 app.asar 真正落盘稳定
# NSIS 的「安装器进程退出」并不等于写完：实测外层进程退出后，内层还会继续删除/重命名，
# 这个窗口里 app.asar 可能短暂不存在。重打前必须等到「文件存在 + 可独占打开 + 大小稳定」。
if (-not $DryRun) {
    $deadline = (Get-Date).AddSeconds(120)
    $asarReady = $false
    $prevLen = -1
    while ((Get-Date) -lt $deadline) {
        if (Test-Path $AsarPath) {
            $len = (Get-Item $AsarPath).Length
            if ($len -gt 0 -and $len -eq $prevLen) { $asarReady = $true; break }
            $prevLen = $len
        } else {
            $prevLen = -1
        }
        Start-Sleep -Seconds 2
    }
    if ($asarReady) {
        Write-Log "app.asar 已稳定: $((Get-Item $AsarPath).Length) 字节"
    } else {
        Write-Log '[!] 等待 app.asar 稳定超时，仍尝试重打'
    }
}

# 3) 重打补丁（用新版 exe 当 node，失败重试）
if ($DryRun) {
    Write-Log '[DryRun] 将执行重打'
} else {
    Write-Log '开始重打补丁'
    $attempt = 0
    $maxAttempts = 5
    while ($attempt -lt $maxAttempts) {
        $attempt++
        try {
            $r = Invoke-HakimiNode -Exe $Exe -Script $RepatchJs -ScriptArgs @('--repatch')
            foreach ($l in ($r.StdOut -split "`r?`n")) { if ($l.Trim()) { Write-Log "  | $($l.Trim())" } }
            if ($r.StdErr -and $r.StdErr.Trim()) {
                foreach ($l in ($r.StdErr -split "`r?`n")) {
                    # crashpad 的噪音没意义，过滤掉
                    if ($l.Trim() -and $l -notmatch 'crashpad|TransactNamedPipe|registration_protocol_win') {
                        Write-Log "  ! $($l.Trim())"
                    }
                }
            }
            Write-Log "重打第 $attempt 次退出码: $($r.ExitCode)"
            if ($r.ExitCode -eq 0) { break }
        } catch {
            Write-Log "[x] 重打第 $attempt 次异常: $($_.Exception.Message)"
        }
        if ($attempt -lt $maxAttempts) {
            Write-Log "  等待 5 秒后重试（$attempt/$maxAttempts）"
            Start-Sleep -Seconds 5
        }
    }
}

# 4) 拉起应用（必须以普通模式启动，不能带 ELECTRON_RUN_AS_NODE）
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
if ($DryRun) {
    Write-Log "[DryRun] 将启动 $Exe"
} else {
    # 重打期间可能又被拉起过（单实例锁会让我们的启动直接退出、并把焦点交给旧实例），先清干净
    Stop-AppInstances -Exe $Exe -Reason '重打完成后启动前' | Out-Null
    Start-Sleep -Seconds 2
    Write-Log "启动 $Exe"
    try {
        Start-Process -FilePath $Exe
    } catch {
        Write-Log "[x] 启动失败: $($_.Exception.Message)"
    }
}

Write-Log 'runner done'
exit 0
