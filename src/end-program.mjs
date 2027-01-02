// Ends a program that runs in a terminal window of its own, and with it the window.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';

const run = promisify(execFile);
export const isRunning = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };

/**
 * Windows Terminal keeps the tab of a program that failed, and a killed program counts as failed. WMI ends it with a code of
 * choice, and 0 closes the tab. Its children are found first: afterwards nothing says whose they were.
 */
const ON_WINDOWS = `
$all = Get-CimInstance Win32_Process
$tree = @($all | Where-Object ProcessId -eq $env:END_PID)
for ($i = 0; $i -lt $tree.Count; $i++) { $p = $tree[$i]; $tree += @($all | Where-Object { $_.ParentProcessId -eq $p.ProcessId -and $_.ProcessId -ne $p.ProcessId -and $_.CreationDate -ge $p.CreationDate }) }
foreach ($p in $tree) { try { $null = Invoke-CimMethod -InputObject $p -MethodName Terminate -Arguments @{ Reason = [uint32]0 } -ErrorAction Stop } catch { } }
exit 0`;

/** Resolves once it is gone. */
export async function endProgram(pid) {
  if (process.platform === 'win32') {
    await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ON_WINDOWS], { env: { ...process.env, END_PID: String(pid) }, windowsHide: true, timeout: 20_000 });
  } else process.kill(pid, 'SIGTERM');
  for (let left = 50; isRunning(pid); left -= 1) {
    if (left === 20 && process.platform !== 'win32') process.kill(pid, 'SIGKILL');
    if (!left) throw new Error(`process ${pid} did not end`);
    await sleep(100);
  }
}
