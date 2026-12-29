$ErrorActionPreference = 'Stop'

function Show-Dialog {
    param(
        [string]$Message,
        [string]$Title = '已定业务查询台',
        [int]$Icon = 64
    )
    try {
        Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop
        [System.Windows.Forms.MessageBox]::Show(
            $Message,
            $Title,
            [System.Windows.Forms.MessageBoxButtons]::OK,
            [System.Windows.Forms.MessageBoxIcon]$Icon
        ) | Out-Null
    } catch {
        Write-Output ("{0}: {1}" -f $Title, $Message)
    }
}

try {
    $root = Split-Path -Parent $PSScriptRoot
    $pidFile = Join-Path $root '.runtime.pid'
    if (-not (Test-Path -LiteralPath $pidFile -PathType Leaf)) {
        Show-Dialog '后台服务当前没有运行。' '已定业务查询台' 64
        exit 0
    }

    $processId = 0
    $rawPid = (Get-Content -LiteralPath $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
    if (-not [int]::TryParse([string]$rawPid, [ref]$processId) -or $processId -le 0) {
        Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
        Show-Dialog '后台服务当前没有运行。' '已定业务查询台' 64
        exit 0
    }

    $processInfo = Get-CimInstance Win32_Process -Filter "ProcessId = $processId" -ErrorAction SilentlyContinue
    $isWorkbenchNode = (
        $processInfo -and
        $processInfo.Name -eq 'node.exe' -and
        $processInfo.CommandLine -match 'server\.mjs'
    )
    $port = 8788
    if ($env:PORT) {
        $parsedPort = 0
        if ([int]::TryParse($env:PORT, [ref]$parsedPort) -and $parsedPort -ge 1 -and $parsedPort -le 65535) {
            $port = $parsedPort
        }
    }
    $ownsPort = $false
    if (-not $isWorkbenchNode) {
        $listener = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue |
            Where-Object { $_.OwningProcess -eq $processId } |
            Select-Object -First 1
        $ownsPort = [bool]$listener
    }
    if (-not $isWorkbenchNode -and -not $ownsPort) {
        Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
        Show-Dialog '后台服务当前没有运行，或启动记录已经失效。' '已定业务查询台' 64
        exit 0
    }

    & taskkill.exe /PID $processId /T /F 2>$null | Out-Null
    Start-Sleep -Milliseconds 600
    $stillRunning = Get-Process -Id $processId -ErrorAction SilentlyContinue
    $stillResponding = $false
    try {
        $health = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/health" -Method Get -TimeoutSec 2
        $stillResponding = ($health.ok -eq $true -and $health.service -eq 'bj-mobile-package-query')
    } catch {
        $stillResponding = $false
    }
    if ($stillRunning -or $stillResponding) {
        Show-Dialog '停止后台服务失败，请在任务管理器中结束对应的 Node.js 进程。' '已定业务查询台' 16
        exit 1
    }

    Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
    Show-Dialog '已定业务查询台已在后台停止。账号数据与会话仍保存在 data 目录中。' '已定业务查询台' 64
    exit 0
} catch {
    Show-Dialog ("停止工作台时出错：" + $_.Exception.Message) '已定业务查询台' 16
    exit 1
}
