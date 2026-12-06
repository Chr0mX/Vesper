<#
.SYNOPSIS
    Allows Vesper's port through Windows Defender Firewall on private networks.

.DESCRIPTION
    Replaces the inbound rules of group "Vesper" with one TCP rule for the configured port (the
    app over HTTPS and the device trust page over HTTP share it). The rule applies to the Private
    profile only: set your home or office network to Private in Settings > Network & internet.
    Public networks stay closed. start.bat runs this again when the port changes.

    -Remove deletes the rules.
#>
[CmdletBinding()]
param(
    [ValidateRange(0, 65535)][int]$Port = 0,
    [switch]$Remove
)

. (Join-Path $PSScriptRoot '_common.ps1')

Assert-Admin 'Changing firewall rules'
$existing = Get-NetFirewallRule -Group $script:FirewallGroup -ErrorAction SilentlyContinue
if ($existing) { $existing | Remove-NetFirewallRule }
if ($Remove) {
    Write-Host 'Removed the Vesper firewall rules.'
    return
}

if ($Port -eq 0) { $Port = Get-VesperPort }
New-NetFirewallRule -DisplayName 'Vesper' -Description 'Vesper app (HTTPS) and device trust page (HTTP) on one port' `
    -Group $script:FirewallGroup -Direction Inbound -Protocol TCP -LocalPort $Port -Action Allow -Profile Private | Out-Null
Write-Host "Allowed TCP $Port on private networks." -ForegroundColor Green

$profiles = Get-NetConnectionProfile -ErrorAction SilentlyContinue | Where-Object { $_.NetworkCategory -ne 'Private' -and $_.NetworkCategory -ne 'DomainAuthenticated' }
foreach ($p in @($profiles)) {
    if ($p) { Write-Warning "The network '$($p.Name)' is set to $($p.NetworkCategory); devices on it cannot reach Vesper. Change it to Private in Settings > Network & internet if it is your own network." }
}
