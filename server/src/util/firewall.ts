import { execFile } from 'node:child_process';

/**
 * What happened to the Windows firewall rules (group "Vesper", made by scripts\windows\firewall.ps1)
 * after a port change:
 * - updated: the rules now allow the new port.
 * - none: there are no Vesper rules; nothing to change.
 * - failed: the rules exist but could not be changed, usually because Vesper runs without
 *   administrator rights. start.bat updates them at the next start.
 * - not-windows: the host is not Windows.
 */
export type FirewallResult = 'updated' | 'none' | 'failed' | 'not-windows' | 'unchanged';

const SCRIPT = (port: number) => `
$ErrorActionPreference = 'Stop'
$rules = @(Get-NetFirewallRule -Group 'Vesper' -ErrorAction SilentlyContinue)
if ($rules.Count -eq 0) { 'none'; exit 0 }
$rules | Get-NetFirewallPortFilter | Set-NetFirewallPortFilter -LocalPort ${port}
'updated'`;

export function updateFirewallPort(port: number): Promise<FirewallResult> {
  if (process.platform !== 'win32') return Promise.resolve('not-windows');
  if (!Number.isInteger(port) || port < 1 || port > 65535) return Promise.resolve('failed');
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', SCRIPT(port)], { timeout: 30_000, windowsHide: true }, (err, stdout) => {
      if (err) return resolve('failed');
      const out = String(stdout).trim().split(/\r?\n/).pop();
      resolve(out === 'updated' ? 'updated' : out === 'none' ? 'none' : 'failed');
    });
  });
}
