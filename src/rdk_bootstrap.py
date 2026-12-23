"""Run once via SSH on the user's X5. Only the bundled simulator runs locally."""

import fcntl
import io
import json
import os
from pathlib import Path
import select
import socket
import subprocess
import sys
import tempfile
import zipfile


FILES = ("rdk_agent.py", "rdk_channel.py", "sim_rover.py", "sim_motion.py")
LIMIT = 128 * 1024
MARKER = b"Aqua System RDK simulation"

# The child inherits the already-bound loopback listener and the directory lock.
# Release SSH's pipes after the single readiness acknowledgement.
ENTRY = """import os, socket, sys
from rdk_agent import serve
listener = socket.socket(fileno=int(sys.argv[1]))
print("READY", flush=True)
os.dup2(2, 1)
serve(listener.getsockname()[1], listener=listener, idle_timeout=float(sys.argv[2]))
"""


def read_bundle():
    line = sys.stdin.buffer.readline(LIMIT + 1)
    if len(line) > LIMIT or not line.endswith(b"\n"):
        raise ValueError
    files = json.loads(line.decode("utf-8"))
    if not isinstance(files, dict) or set(files) != set(FILES):
        raise ValueError
    # Stable ZIP timestamps allow byte comparison and an atomic single-file update.
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w") as package:
        package.comment = MARKER
        for name in FILES:
            source = files[name]
            if not isinstance(source, str) or not source.strip():
                raise ValueError
            compile(source, name, "exec")
            package.writestr(zipfile.ZipInfo(name), source)
        package.writestr(zipfile.ZipInfo("__main__.py"), ENTRY)
    return output.getvalue()


def launch(directory, lock, bundle, port, idle_timeout):
    app = directory / "aqua-rdk-sim.pyz"
    if app.is_symlink():
        raise ValueError
    installed = None
    if app.exists():
        if not app.is_file() or app.stat().st_size > 2 * LIMIT:
            raise ValueError
        installed = app.read_bytes()
        if not installed.endswith(MARKER):
            raise ValueError
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        if installed != bundle:
            return "VERSION"
        print("STARTING", flush=True)
        return None

    try:
        listener = socket.create_server(("127.0.0.1", port), backlog=1)
    except OSError:
        return "PORT"
    with listener:
        if installed != bundle:
            with tempfile.TemporaryDirectory(dir=directory) as stage:
                new = Path(stage) / app.name
                new.write_bytes(bundle)
                new.replace(app)
        print("STARTING", flush=True)
        child = subprocess.Popen(
            [sys.executable, "-I", "-S", "-B", app, str(listener.fileno()), str(idle_timeout)],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            start_new_session=True, pass_fds=(lock, listener.fileno()))
        with child.stdout:
            if not select.select([child.stdout], [], [], 5)[0] or child.stdout.readline() != b"READY\n":
                child.terminate()
                child.wait(timeout=2)
                return "DEPLOY"
    return None


def main(directory=None, port=18765, idle_timeout=600):
    if sys.version_info < (3, 8):
        fail("PYTHON")
    try:
        bundle = read_bundle()
        print("DEPLOYING", flush=True)
        if directory is None:
            directory = Path.home() / ".local/share/aqua-system/rdk-sim"
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        lock = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            info = os.fstat(lock)
            if info.st_uid != os.getuid() or info.st_mode & 0o022:
                raise ValueError
            error = launch(directory, lock, bundle, port, idle_timeout)
        finally:
            os.close(lock)
    except (OSError, ValueError, SyntaxError, RecursionError, subprocess.SubprocessError):
        error = "DEPLOY"
    if error:
        fail(error)
    print("READY", flush=True)
    sys.stdin.buffer.read(1)


def fail(reason):
    print("ERROR " + reason, flush=True)
    raise SystemExit(1)


if __name__ == "__main__":
    main()
