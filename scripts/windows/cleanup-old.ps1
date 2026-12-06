<#
.SYNOPSIS
    Removes what an older Vesper installation left outside this folder.

.DESCRIPTION
    Earlier versions kept their data in C:\ProgramData\Vesper or in <repository>\server\data, set a machine environment variable
    VESPER_DATA_DIR, ran the background task from there and opened ports 8080 and 8443. This
    script finds those leftovers, shows them, and asks before changing anything:

    - Old data folder: move it into <repository>\data (keeps users, credentials, IPAs and the
      master key; only offered while the new data folder has no database yet), delete it, or keep it.
    - Machine variable VESPER_DATA_DIR: removed.
    - Scheduled task "Vesper" that points at the old folder: removed, and registered again for this
      folder when Vesper is installed here.
    - Firewall rules for other ports: replaced by one rule for the configured port.

    Used by cleanup-old.bat in the repository root. Asks for administrator rights.
#>
[CmdletBinding()]
param()

. (Join-Path $PSScriptRoot '_common.ps1')

if (-not (Test-Admin)) {
    $ps = Join-Path $PSHOME 'powershell.exe'
    try {
        $p = Start-Process -FilePath $ps -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`"" -Verb RunAs -Wait -PassThru
    } catch [System.ComponentModel.Win32Exception] {
        if ($_.Exception.NativeErrorCode -eq 1223) { throw 'Administrator rights were declined, so nothing was changed.' }
        throw
    }
    exit $p.ExitCode
}

function Read-Choice([string]$Question, [string[]]$Allowed) {
    while ($true) {
        $a = (Read-Host $Question).Trim().ToUpperInvariant()
        if ($Allowed -contains $a) { return $a }
        Write-Host "Type one of: $($Allowed -join ', ')"
    }
}

# Makes a moved configuration file fit this version: the data folder is wherever the file is,
# and one port replaces the two old ones.
function Update-MovedConfig {
    if (-not (Test-Path -LiteralPath $script:ConfigFile)) { return }
    $fix = @'
const fs = require('fs');
const [file, defaultPort] = process.argv.slice(1);
const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
delete cfg.dataDir;
cfg.server = cfg.server || {};
if (!cfg.server.port) cfg.server.port = Number(defaultPort);
delete cfg.server.httpPort;
delete cfg.server.httpsPort;
fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n');
'@
    Invoke-Native (Get-NodeExe) @('-e', $fix, $script:ConfigFile, "$($script:DefaultPort)") 'Updating the moved configuration file'
}

try {
    $items = @(Get-OldInstallItems)
    if ($items.Count -eq 0) {
        Write-Host 'Nothing to clean up: no older Vesper installation was found.' -ForegroundColor Green
        Read-Host 'Press Enter to close'
        exit 0
    }
    Write-Host 'Found these parts of an older Vesper installation:'
    foreach ($item in $items) { Write-Host "  - $($item.Detail)" }
    Write-Host ''

    $task = Get-VesperTask
    if ($items | Where-Object { $_.Kind -eq 'task' }) {
        if ($task.State -eq 'Running') { Stop-ScheduledTask -TaskName $script:TaskName; Start-Sleep -Seconds 2 }
        Unregister-ScheduledTask -TaskName $script:TaskName -Confirm:$false
        Write-Host "Removed the old scheduled task '$($script:TaskName)'."
    }

    foreach ($folder in @($items | Where-Object { $_.Kind -eq 'folder' })) {
        $dir = $folder.Detail
        $newHasDb = Test-Path -LiteralPath (Join-Path $script:DataDir 'db\vesper.sqlite')
        Write-Host ''
        Write-Host "Old data folder: $dir"
        Write-Host 'It can hold the database, encrypted credentials, IPAs, backups and the master key.'
        if ($newHasDb) {
            Write-Host "The new data folder ($($script:DataDir)) already has a database, so moving is not offered."
            $choice = Read-Choice 'Type D to delete the old folder, or K to keep it' @('D', 'K')
        } else {
            $choice = Read-Choice "Type M to move it to $($script:DataDir), D to delete it, or K to keep it" @('M', 'D', 'K')
        }
        if ($choice -eq 'M') {
            New-Item -ItemType Directory -Force -Path $script:DataDir | Out-Null
            & robocopy.exe $dir $script:DataDir /E /MOVE /COPY:DAT /R:1 /W:1 /NFL /NDL /NJH /NP | Out-Null
            if ($LASTEXITCODE -ge 8) { throw "Moving $dir failed (robocopy exit code $LASTEXITCODE). Nothing was deleted; files already copied are in $($script:DataDir)." }
            if (Test-Path -LiteralPath $dir) { Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue }
            Set-DataDirAccess
            Update-MovedConfig
            $utf8 = New-Object System.Text.UTF8Encoding($false)
            [IO.File]::WriteAllText($script:EnvFile, "VESPER_DATA_DIR=$($script:DataDir)`nVESPER_LOG_FILE=1`n", $utf8)
            Write-Host "Moved to $($script:DataDir). Users, credentials and IPAs are kept." -ForegroundColor Green
        } elseif ($choice -eq 'D') {
            $sure = Read-Host "Type DELETE to delete $dir and everything in it"
            if ($sure -ceq 'DELETE') {
                Remove-Item -LiteralPath $dir -Recurse -Force
                Write-Host "Deleted $dir." -ForegroundColor Green
            } else {
                Write-Host 'Not deleted.'
            }
        } else {
            Write-Host 'Kept.'
        }
    }

    if ([Environment]::GetEnvironmentVariable('VESPER_DATA_DIR', 'Machine')) {
        [Environment]::SetEnvironmentVariable('VESPER_DATA_DIR', $null, 'Machine')
        Write-Host 'Removed the machine variable VESPER_DATA_DIR.'
    }

    if ($items | Where-Object { $_.Kind -eq 'firewall' }) {
        & (Join-Path $PSScriptRoot 'firewall.ps1')
    }

    if (($items | Where-Object { $_.Kind -eq 'task' }) -and (Test-Installed)) {
        & (Join-Path $PSScriptRoot 'register-task.ps1')
    }

    Write-Host ''
    Write-Host 'Clean-up finished. Start Vesper with start.bat.' -ForegroundColor Green
    Read-Host 'Press Enter to close'
    exit 0
} catch {
    Write-Host ''
    Write-Host "Clean-up stopped: $($_.Exception.Message)" -ForegroundColor Red
    Read-Host 'Press Enter to close'
    exit 1
}
