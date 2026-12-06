<#
.SYNOPSIS
    Allows Vesper's ports through Windows Defender Firewall on private networks.

.DESCRIPTION
    Adds inbound TCP rules (group "Vesper") for the HTTPS port and the HTTP port. The HTTP port
    serves only the device trust page (/trust), the CA download and a redirect to HTTPS.
    Rules apply to the Private profile only: set your home or office network to Private in
    Settings > Network & internet. Public networks stay closed.

    -Remove deletes the rules again.
#>
[CmdletBinding()]
param(
    [string]$DataDir,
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

$ports = Get-VesperPorts (Resolve-DataDir $DataDir)
New-NetFirewallRule -DisplayName "Vesper HTTPS (TCP $($ports.Https))" -Group $script:FirewallGroup -Direction Inbound `
    -Protocol TCP -LocalPort $ports.Https -Action Allow -Profile Private | Out-Null
New-NetFirewallRule -DisplayName "Vesper device trust page (TCP $($ports.Http))" -Group $script:FirewallGroup -Direction Inbound `
    -Protocol TCP -LocalPort $ports.Http -Action Allow -Profile Private | Out-Null
Write-Host "Allowed TCP $($ports.Https) and $($ports.Http) on private networks." -ForegroundColor Green

$profiles = Get-NetConnectionProfile -ErrorAction SilentlyContinue | Where-Object { $_.NetworkCategory -ne 'Private' -and $_.NetworkCategory -ne 'DomainAuthenticated' }
foreach ($p in @($profiles)) {
    if ($p) { Write-Warning "The network '$($p.Name)' is set to $($p.NetworkCategory); devices on it cannot reach Vesper. Change it to Private in Settings > Network & internet if it is your own network." }
}
