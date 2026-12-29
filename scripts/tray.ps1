param(
    [Parameter(Mandatory = $true)][int]$ServerPid,
    [Parameter(Mandatory = $true)][int]$Port,
    [Parameter(Mandatory = $true)][string]$Token
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$logDirectory = Join-Path $root 'logs'
$logFile = Join-Path $logDirectory 'tray.err.log'

function Write-TrayError {
    param([string]$Message)
    try {
        if (-not (Test-Path -LiteralPath $logDirectory -PathType Container)) {
            New-Item -ItemType Directory -Path $logDirectory -Force | Out-Null
        }
        $line = '{0} [error] {1}{2}' -f (Get-Date).ToString('o'), $Message, [Environment]::NewLine
        Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8 -ErrorAction SilentlyContinue
    } catch {
        # 托盘错误日志失败不能影响关闭流程。
    }
}

function Write-TrayLog {
    param([string]$Message)
    try {
        if (-not (Test-Path -LiteralPath $logDirectory -PathType Container)) {
            New-Item -ItemType Directory -Path $logDirectory -Force | Out-Null
        }
        $line = '{0} [info] {1}{2}' -f (Get-Date).ToString('o'), $Message, [Environment]::NewLine
        Add-Content -LiteralPath (Join-Path $logDirectory 'tray.log') -Value $line -Encoding UTF8 -ErrorAction SilentlyContinue
    } catch {
    }
}

$script:exiting = $false
$script:serverPid = $ServerPid
$script:port = $Port
$script:token = $Token
$script:notify = $null
$script:menu = $null
$script:timer = $null
$script:icon = $null

try {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    Write-TrayLog ("托盘启动 serverPid={0} port={1} session={2}" -f $ServerPid, $Port, $env:SESSIONNAME)

    $iconPath = Join-Path $root 'public\app.ico'
    if (Test-Path -LiteralPath $iconPath -PathType Leaf) {
        $script:icon = New-Object System.Drawing.Icon($iconPath)
    } else {
        $script:icon = [System.Drawing.SystemIcons]::Application
    }

    $script:notify = New-Object System.Windows.Forms.NotifyIcon
    $script:notify.Icon = $script:icon
    $script:notify.Text = '已定业务查询台 · 后台运行中'

    $script:menu = New-Object System.Windows.Forms.ContextMenuStrip
    $openItem = New-Object System.Windows.Forms.ToolStripMenuItem
    $openItem.Text = '打开工作台'
    $openItem.Font = New-Object System.Drawing.Font($openItem.Font, [System.Drawing.FontStyle]::Bold)
    $exitItem = New-Object System.Windows.Forms.ToolStripMenuItem
    $exitItem.Text = '退出程序'
    $script:menu.Items.Add($openItem) | Out-Null
    $script:menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator)) | Out-Null
    $script:menu.Items.Add($exitItem) | Out-Null
    $script:notify.ContextMenuStrip = $script:menu

    $script:openWorkbench = {
        try {
            Start-Process ("http://127.0.0.1:{0}" -f $script:port)
        } catch {
            Write-TrayError ("打开工作台失败：" + $_.Exception.Message)
        }
    }

    $script:exitFromTray = {
        if ($script:exiting) {
            return
        }
        $script:exiting = $true
        try {
            if ($script:timer) {
                $script:timer.Stop()
            }
        } catch {
        }
        try {
            if ($script:notify) {
                $script:notify.Visible = $false
            }
            Invoke-RestMethod `
                -Uri ("http://127.0.0.1:{0}/api/shutdown" -f $script:port) `
                -Method Post `
                -Headers @{ 'X-Tray-Token' = $script:token } `
                -ContentType 'application/json' `
                -Body '{}' `
                -TimeoutSec 5 | Out-Null
        } catch {
            Write-TrayError ("请求后台优雅退出失败：" + $_.Exception.Message)
            try {
                $serverProcess = Get-Process -Id $script:serverPid -ErrorAction SilentlyContinue
                if ($serverProcess) {
                    & taskkill.exe /PID $script:serverPid /T /F 2>$null | Out-Null
                }
            } catch {
                Write-TrayError ("终止后台进程失败：" + $_.Exception.Message)
            }
        }
        try {
            if ($script:menu) {
                $script:menu.Dispose()
            }
            if ($script:notify) {
                $script:notify.Dispose()
            }
        } catch {
        }
        [System.Windows.Forms.Application]::Exit()
    }

    $openItem.add_Click({ & $script:openWorkbench })
    $exitItem.add_Click({ & $script:exitFromTray })
    $script:notify.add_MouseDoubleClick({ & $script:openWorkbench })

    $script:timer = New-Object System.Windows.Forms.Timer
    $script:timer.Interval = 2000
    $script:timer.add_Tick({
        if ($script:exiting) {
            return
        }
        $serverProcess = $null
        try {
            $serverProcess = Get-Process -Id $script:serverPid -ErrorAction SilentlyContinue
        } catch {
            $serverProcess = $null
        }
        if (-not $serverProcess -or $serverProcess.HasExited) {
            Write-TrayLog ("后台进程已退出，托盘随之退出 serverPid={0}" -f $script:serverPid)
            $script:exiting = $true
            try {
                $script:timer.Stop()
                $script:notify.Visible = $false
                $script:menu.Dispose()
                $script:notify.Dispose()
            } catch {
            }
            [System.Windows.Forms.Application]::Exit()
        }
    })
    $script:timer.Start()

    $script:notify.Visible = $true
    [System.Windows.Forms.Application]::Run()
    Write-TrayLog "托盘消息循环结束"
} catch {
    Write-TrayError ("托盘启动失败：" + $_.Exception.Message)
    try {
        if ($script:timer) {
            $script:timer.Stop()
        }
    } catch {
    }
    try {
        if ($script:menu) {
            $script:menu.Dispose()
        }
        if ($script:notify) {
            $script:notify.Dispose()
        }
        if ($script:icon -and $script:icon -ne [System.Drawing.SystemIcons]::Application) {
            $script:icon.Dispose()
        }
    } catch {
    }
    exit 1
}
