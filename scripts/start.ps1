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

$root = Split-Path -Parent $PSScriptRoot
$port = 8788
if ($env:PORT) {
    $parsedPort = 0
    if ([int]::TryParse($env:PORT, [ref]$parsedPort) -and $parsedPort -ge 1 -and $parsedPort -le 65535) {
        $port = $parsedPort
    }
}
$url = "http://127.0.0.1:$port"
$healthUrl = "$url/api/health"

function Test-WorkbenchRunning {
    try {
        $health = Invoke-RestMethod -Uri $healthUrl -Method Get -TimeoutSec 2
        return ($health.ok -eq $true -and $health.service -eq 'bj-mobile-package-query')
    } catch {
        return $false
    }
}

$startMutex = New-Object System.Threading.Mutex($false, 'Local\BjMobileQueryWorkbenchStart')
$mutexHeld = $false
try {
    $mutexHeld = $startMutex.WaitOne(20000)
} catch [System.Threading.AbandonedMutexException] {
    $mutexHeld = $true
}
if (-not $mutexHeld) {
    $startMutex.Dispose()
    Show-Dialog '另一个启动过程仍在进行，请稍等片刻后再试。' '已定业务查询台' 48
    exit 1
}

try {
    if (Test-WorkbenchRunning) {
        Start-Process $url
        exit 0
    }

    $nodeCandidates = New-Object System.Collections.Generic.List[string]
    $nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($nodeCommand) {
        $nodeCandidates.Add($nodeCommand.Source)
    }
    $nodeCandidates.Add((Join-Path $root 'runtime\node.exe'))
    if ($env:ProgramFiles) {
        $nodeCandidates.Add((Join-Path $env:ProgramFiles 'nodejs\node.exe'))
    }
    $programFilesX86 = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
    if ($programFilesX86) {
        $nodeCandidates.Add((Join-Path $programFilesX86 'nodejs\node.exe'))
    }
    if ($env:USERPROFILE) {
        $nodeCandidates.Add((Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'))
    }

    $node = $null
    foreach ($candidate in $nodeCandidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) {
            $node = $candidate
            break
        }
    }
    if (-not $node) {
        Show-Dialog "没有找到 Node.js。请先安装 Node.js 20 或更高版本，然后重新双击启动。" '已定业务查询台' 16
        exit 1
    }

    $versionText = (& $node --version 2>$null)
    $majorVersion = 0
    if ($versionText -match '^v(\d+)') {
        $majorVersion = [int]$Matches[1]
    }
    if ($majorVersion -lt 20) {
        Show-Dialog "工作台需要 Node.js 20 或更高版本，当前版本为 $versionText。" '已定业务查询台' 16
        exit 1
    }

    $playwrightPackage = Join-Path $root 'node_modules\playwright-core\package.json'
    if (-not (Test-Path -LiteralPath $playwrightPackage -PathType Leaf)) {
        Show-Dialog "缺少程序依赖。请在项目文件夹中打开终端，运行 pnpm install 或 npm install，然后再启动。" '已定业务查询台' 16
        exit 1
    }

    $logDirectory = Join-Path $root 'logs'
    New-Item -ItemType Directory -Path $logDirectory -Force | Out-Null
    $stdoutLog = Join-Path $logDirectory 'server.out.log'
    $stderrLog = Join-Path $logDirectory 'server.err.log'
    $pidFile = Join-Path $root '.runtime.pid'

    $env:PORT = [string]$port
    $process = Start-Process `
        -FilePath $node `
        -ArgumentList 'server.mjs' `
        -WorkingDirectory $root `
        -WindowStyle Hidden `
        -RedirectStandardOutput $stdoutLog `
        -RedirectStandardError $stderrLog `
        -PassThru
    Set-Content -LiteralPath $pidFile -Value $process.Id -Encoding Ascii -Force

    $started = $false
    for ($attempt = 0; $attempt -lt 60; $attempt++) {
        if (Test-WorkbenchRunning) {
            $started = $true
            break
        }
        if ($process.HasExited) {
            break
        }
        Start-Sleep -Milliseconds 250
    }

    if (-not $started) {
        if (Test-Path -LiteralPath $pidFile) {
            Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
        }
        $tail = ''
        if (Test-Path -LiteralPath $stderrLog) {
            $lines = Get-Content -LiteralPath $stderrLog -Tail 6 -ErrorAction SilentlyContinue
            if ($lines) {
                $tail = "`n`n" + ($lines -join "`n")
            }
        }
        Show-Dialog ("无法启动工作台。请检查端口 $port 是否被占用，并查看 logs 目录中的日志。" + $tail) '已定业务查询台' 16
        exit 1
    }

    Start-Process $url
    exit 0
} catch {
    Show-Dialog ("启动工作台时出错：" + $_.Exception.Message) '已定业务查询台' 16
    exit 1
} finally {
    if ($mutexHeld) {
        $startMutex.ReleaseMutex()
    }
    $startMutex.Dispose()
}
