param(
    [Parameter(Mandatory = $true)][string]$ArgsFile
)

# dsh-refresh-restart: relaunch worker.
# Started through WMI Win32_Process.Create, so it is NOT a child of DSH and
# survives when the client process (and its whole tree) is killed.
# Arguments come from a JSON file so paths with spaces need no shell quoting.

$ErrorActionPreference = 'Stop'

try {
    Add-Type -Namespace Win32 -Name ConsoleWindow -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
'@
    $console = [Win32.ConsoleWindow]::GetConsoleWindow()
    if ($console -ne [IntPtr]::Zero) { [void][Win32.ConsoleWindow]::ShowWindow($console, 0) }
} catch {
    # hiding the worker console is cosmetic; the relaunch still proceeds
}

try {
    $a = Get-Content -Raw -LiteralPath $ArgsFile | ConvertFrom-Json
} catch {
    exit 1
}

function Write-WorkerLog([string]$Message) {
    try {
        $line = (Get-Date).ToString('o') + ' ' + $Message + [Environment]::NewLine
        [System.IO.File]::AppendAllText($a.logPath, $line)
    } catch {
        # logging must never abort the relaunch
    }
}

function Test-ProcessAlive([int]$ProcessId) {
    if ($ProcessId -le 0) { return $false }
    $p = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
    return ($null -ne $p)
}

try {
    # 1. Prove the worker is alive before the host tells the page it is restarting.
    [System.IO.File]::WriteAllText($a.armedPath, (Get-Date).ToString('o'))
    Write-WorkerLog "armed host=$($a.hostPid) main=$($a.mainPid) exe=$($a.appExe)"

    # 2. Give the HTTP response and the on-page overlay time to finish.
    Start-Sleep -Milliseconds 1500

    # 3. Kill the client main process first (avoids the host-exit recovery dialog),
    #    then the host process by PID (never taskkill /T: the worker must survive).
    try {
        Stop-Process -Id $a.mainPid -Force -ErrorAction Stop
        Write-WorkerLog "main killed"
    } catch {
        Write-WorkerLog ("main kill failed: " + $_.Exception.Message)
    }
    Start-Sleep -Milliseconds 300
    try {
        Stop-Process -Id $a.hostPid -Force -ErrorAction Stop
        Write-WorkerLog "host killed"
    } catch {
        Write-WorkerLog ("host kill failed: " + $_.Exception.Message)
    }

    # 4. Wait until both PIDs are gone (max 15s).
    $deadline = (Get-Date).AddSeconds(15)
    while ((Get-Date) -lt $deadline) {
        if (-not (Test-ProcessAlive $a.mainPid) -and -not (Test-ProcessAlive $a.hostPid)) { break }
        Start-Sleep -Milliseconds 250
    }

    # 5. Relaunch through Explorer, not as this worker's child: the app keeps no
    #    console/job link to the worker, so no shell window survives and closing
    #    one can never end DSH. Retry a few times before giving up.
    Start-Sleep -Milliseconds 800
    $exeName = [System.IO.Path]::GetFileNameWithoutExtension($a.appExe)
    $started = $false
    for ($i = 0; $i -lt 3; $i++) {
        try {
            $before = @(Get-Process -Name $exeName -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })
            $startArgs = @{
                FilePath = $a.appExe
                WorkingDirectory = (Split-Path -LiteralPath $a.appExe)
                ErrorAction = 'Stop'
            }
            if ($null -ne $a.appArgs -and @($a.appArgs).Count -gt 0) {
                $startArgs['ArgumentList'] = @($a.appArgs)
            }
            if ($null -ne $a.windowStyle -and [string]$a.windowStyle -ne '') {
                $startArgs['WindowStyle'] = [string]$a.windowStyle
            }
            $startArgs['PassThru'] = $true
            $proc = Start-Process @startArgs
            Start-Sleep -Milliseconds 3000
            $after = @(Get-Process -Name $exeName -ErrorAction SilentlyContinue)
            $new = @($after | Where-Object { $before -notcontains $_.Id })
            if ($new.Count -eq 0) {
                throw "app did not start"
            }
            Write-WorkerLog ("app started pid=" + (($new | ForEach-Object { $_.Id }) -join ','))
            $started = $true
            break
        } catch {
            Write-WorkerLog ("app start failed: " + $_.Exception.Message)
            Start-Sleep -Seconds 2
        }
    }
    if ($started) {
        [System.IO.File]::WriteAllText($a.launchedPath, (Get-Date).ToString('o'))
    }
    exit 0
} catch {
    Write-WorkerLog ("worker failed: " + $_.Exception.Message)
    exit 1
}
