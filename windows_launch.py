"""Run a windowless child outside the caller's Windows job, even from an agent session."""

from __future__ import annotations

from contextlib import closing
import json
from multiprocessing.shared_memory import SharedMemory
from pathlib import Path
import subprocess
import sys
import traceback
from uuid import uuid4

ROOT = Path(__file__).resolve().parent
LOG = ROOT / "data" / "logs" / "stdout.log"

# Only the short-lived Python launcher is scheduled. Use the signed-in account
# (TASK_LOGON_INTERACTIVE_TOKEN), no trigger, and no stored credentials.
REGISTER_AND_RUN = r"""
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$service = New-Object -ComObject Schedule.Service
$service.Connect()
$folder = $service.GetFolder('\')
$task = $service.NewTask(0)
$task.Settings.DisallowStartIfOnBatteries = $false
$task.Settings.StopIfGoingOnBatteries = $false
$task.Settings.ExecutionTimeLimit = 'PT0S'
$action = $task.Actions.Create(0)
$action.Path = $env:CUABOT_PYTHON
$action.WorkingDirectory = $env:CUABOT_ROOT
$action.Arguments = 'windows_launch.py ' + $env:CUABOT_LAUNCH
$name = $env:CUABOT_LAUNCH
$registered = $folder.RegisterTaskDefinition($name, $task, 2, $null, $null, 3)
try {
    $null = $registered.Run($null)
    # The returned RunningTask can keep reporting Running after the launch has finished.
    while ($registered.State -in 2,4) { Start-Sleep -Milliseconds 50 }
    if ($registered.LastTaskResult -ne 0) { throw "Launcher exited with $($registered.LastTaskResult)" }
} finally {
    $folder.DeleteTask($name, 0)
}
"""


# start.py and restart.py use this handoff to preserve shell overrides without
# putting secrets in task definitions, command lines, or temporary files.
def launch(command: list[str], env: dict[str, str]) -> int:
    request = json.dumps([command, env]).encode()
    name = f"cua-bot-launch-{uuid4()}"
    LOG.parent.mkdir(parents=True, exist_ok=True)
    with closing(SharedMemory(name, create=True, size=len(request) + 4)) as shared:
        # The first four bytes hold the Windows PID. The rest is the launch request.
        shared.buf[4:] = request
        result = subprocess.run(
            ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", REGISTER_AND_RUN],
            env={**env, "CUABOT_ROOT": str(ROOT), "CUABOT_LAUNCH": name},
            creationflags=subprocess.CREATE_NO_WINDOW,
            capture_output=True,
        )
        pid = int.from_bytes(shared.buf[:4], "little")
    if result.returncode or not pid:
        error = result.stderr.decode(errors="replace").strip()
        message = f"Task Scheduler error (exit {result.returncode}): {error}"
        with LOG.open("a", encoding="utf-8") as log:
            print(message, file=log)
        if not pid:
            raise SystemExit(f"{message}\nSee {LOG}")
        print(f"Started pid {pid}, but Task Scheduler reported an error. See {LOG}", file=sys.stderr)
    return pid


# Task Scheduler runs this copy. Return the child's PID before the task exits.
def main() -> None:
    with LOG.open("ab", buffering=0) as log:
        try:
            with closing(SharedMemory(sys.argv[1])) as shared:
                command, env = json.loads(bytes(shared.buf[4:]).rstrip(b"\0"))
                child = subprocess.Popen(
                    command, cwd=ROOT, env=env, stdin=subprocess.DEVNULL,
                    stdout=log, stderr=subprocess.STDOUT, creationflags=subprocess.CREATE_NO_WINDOW,
                )
                shared.buf[:4] = child.pid.to_bytes(4, "little")
        except Exception:
            log.write(traceback.format_exc().encode())
            raise


if __name__ == "__main__":
    main()
