"""Windows integration test. Run with python -B -m unittest discover -s test -p test_launcher.py."""

import ctypes
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest

from start import LISTEN_TIMEOUT_S, process_alive, port_accepts

ROOT = Path(__file__).resolve().parents[1]


# Put only the launcher and its descendants in the job, then end it as T3 does.
def run_in_job(root, script, env):
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateJobObjectW.restype = ctypes.c_void_p
    job = ctypes.c_void_p(kernel.CreateJobObjectW(None, None))
    if not job:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        # Block on stdin until the launcher belongs to the job.
        gate = "import runpy,sys; sys.stdin.read(); sys.argv.pop(0); runpy.run_path(sys.argv[0], run_name='__main__')"
        with subprocess.Popen(
            [sys.executable, "-B", "-c", gate, script], cwd=root, env=env, stdin=subprocess.PIPE,
        ) as launcher:
            if not kernel.AssignProcessToJobObject(job, ctypes.c_void_p(int(launcher._handle))):
                launcher.kill()
                raise ctypes.WinError(ctypes.get_last_error())
            launcher.communicate()
            if launcher.returncode:
                raise subprocess.CalledProcessError(launcher.returncode, launcher.args)
    finally:
        terminated = kernel.TerminateJobObject(job, 1)
        kernel.CloseHandle(job)
        if not terminated:
            raise ctypes.WinError(ctypes.get_last_error())


@unittest.skipUnless(sys.platform == "win32", "requires Windows Task Scheduler")
class LauncherTest(unittest.TestCase):
    # Keep the real scripts, PID file and logs. Substitute a loopback listener for the bot.
    def test_start_restart_and_stop_outlive_the_launching_job(self):
        with tempfile.TemporaryDirectory(prefix="cua bot 启动 ") as folder:
            root = Path(folder)
            for name in ("start.py", "stop.py", "restart.py", "windows_launch.py"):
                shutil.copy(ROOT / name, root)
            (root / "src").mkdir()
            (root / "src/main.ts").write_text(
                'import {createServer} from "node:http";\n'
                'createServer((req,res) => res.end(process.pid + ":" + process.env.TEST_VALUE))'
                '.listen(Number(process.env.CUABOT_PORT), "127.0.0.1");\n',
                encoding="utf-8",
            )
            (root / "pnpm.cmd").write_text("@exit /b 0\n", encoding="utf-8")
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0))
                port = sock.getsockname()[1]
            env = dict(os.environ, CUABOT_PORT=str(port), TEST_VALUE="你好 & 'hi'",
                       PATH=folder + os.pathsep + os.environ["PATH"])
            record = root / "data/cua-bot.pid.json"
            stop = [sys.executable, "-B", "stop.py"]
            pids = []
            try:
                for script in ("start.py", "restart.py"):
                    run_in_job(root, script, env)
                    deadline = time.monotonic() + LISTEN_TIMEOUT_S
                    while True:
                        try:
                            pid = json.loads(record.read_text(encoding="utf-8"))["pid"]
                            if pid not in pids and port_accepts(port):
                                break
                        except FileNotFoundError:
                            pass  # restart.py removes the old PID before publishing the new one.
                        if time.monotonic() >= deadline:
                            self.fail((root / "data/logs/stdout.log").read_text(encoding="utf-8"))
                        time.sleep(0.1)
                    pids.append(pid)
                    client = HTTPConnection("127.0.0.1", port)
                    try:
                        client.request("GET", "/")
                        self.assertEqual(client.getresponse().read().decode(), f"{pid}:{env['TEST_VALUE']}")
                    finally:
                        client.close()
            finally:
                subprocess.run(stop, cwd=root, env=env, check=True)
            self.assertFalse(record.exists())
            self.assertFalse(port_accepts(port))
            self.assertFalse(any(process_alive(pid) for pid in pids))
