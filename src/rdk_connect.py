"""One fixed, host-pinned SSH session for the Aqua RDK simulator on macOS."""

import ipaddress
import json
import os
import re
import select
import shlex
import signal
import subprocess
import sys
import tempfile
import time
from contextlib import ExitStack, suppress
from pathlib import Path
from threading import Event, Lock, Thread


ROOT = Path(__file__).resolve().parent
PROFILE = ROOT.parent / ".aqua-rdk.json"
AUTH = ROOT.parent / ".aqua-venv/bin/aqua-rdk-auth"
FILES = ("rdk_agent.py", "rdk_channel.py", "sim_rover.py", "sim_motion.py")
NETWORKS = tuple(map(ipaddress.ip_network, ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")))
MESSAGES = {
    "idle": "连上小车 Wi-Fi 后，点击连接小车。",
    "connecting": "正在核对主机指纹。如有提示，请在 Mac 弹窗输入板端登录密码。",
    "deploying": "正在检查并同步板端模拟程序…",
    "starting": "正在启动或复用模拟程序…",
    "waiting": "隧道就绪，等待板端模拟数据…",
    "connected": "已收到模拟数据。请在任务中心手动下发或继续任务。",
    "disconnecting": "正在关闭平台建立的隧道…",
}
FAILURES = {
    "PYTHON": "开发板需要 Python 3.8 或以上版本。",
    "PORT": "板端端口已被其他程序占用，请检查是否仍在手动运行模拟器。",
    "VERSION": "另一版本的板端模拟器仍在运行，请在空闲退出后再连接。",
    "DEPLOY": "板端部署失败，请核对家目录写入权限和可用空间。",
}


class ConnectError(Exception):
    pass


def load_profile(path):
    try:
        profile = json.loads(path.read_text(encoding="utf-8"))
        if (isinstance(profile, dict) and set(profile) == {"host", "user", "fingerprint"}
                and all(isinstance(value, str) for value in profile.values())
                and re.fullmatch(r"[a-z_][a-z0-9_-]{0,31}", profile["user"])
                and re.fullmatch(r"SHA256:[A-Za-z0-9+/]{43}", profile["fingerprint"])
                and any(ipaddress.IPv4Address(profile["host"]) in net for net in NETWORKS)):
            return profile
    except (ValueError, OSError):
        pass
    raise ConnectError("请先按部署说明检查本机 .aqua-rdk.json 中的无线地址、用户名与主机指纹。")


def known_key(pin, fingerprint, kind, key):
    # OpenSSH supplies its own SHA256 fingerprint. Return exactly one trusted host key.
    if (pin and fingerprint == pin and kind == "ssh-ed25519"
            and re.fullmatch(r"[A-Za-z0-9+/]+={0,2}", key)):
        return "aqua-rdk-x5 ssh-ed25519 " + key
    return ""


def account(profile):
    return "{user}@{host}|{fingerprint}".format(**profile)


def keychain(action, identity, pipe=subprocess.DEVNULL):
    # The password goes directly from the askpass process to the native helper.
    try:
        result = subprocess.run([AUTH, action], env=dict(os.environ, AQUA_RDK_ACCOUNT=identity),
                                stdin=pipe, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                timeout=12)
        return result.returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def ssh_args(profile, path):
    lookup = shlex.join([sys.executable, "-I", "-B", str(ROOT / "rdk_connect.py"),
                         "--known-key", "%f", "%t", "%K"])
    # Keep the local end in a private directory. No additional TCP listener on the Mac.
    options = ["StrictHostKeyChecking=yes", "HostKeyAlias=aqua-rdk-x5",
               "GlobalKnownHostsFile=none", "UserKnownHostsFile=none",
               "KnownHostsCommand=" + lookup, "HostKeyAlgorithms=ssh-ed25519",
               "FingerprintHash=sha256", "UpdateHostKeys=no", "ExitOnForwardFailure=yes",
               "ConnectTimeout=6", "ServerAliveInterval=3", "ServerAliveCountMax=2",
               "NumberOfPasswordPrompts=1", "PreferredAuthentications=publickey,password"]
    command = ["/usr/bin/ssh", "-T", "-F", "/dev/null"]
    for option in options:
        command.extend(["-o", option])
    # Neither the executable nor any remote shell fragment comes from an HTTP request.
    bootstrap = (ROOT / "rdk_bootstrap.py").read_text(encoding="utf-8")
    remote = "echo AQUA_BOOT; exec python3 -I -B -u -c " + shlex.quote(bootstrap)
    return command + ["-L", f"{path}:127.0.0.1:18765", "-l", profile["user"], profile["host"], remote]


def failure(line):
    if line.startswith("ERROR "):
        return FAILURES.get(line[6:], FAILURES["DEPLOY"])
    if "host key verification failed" in line.lower() or "HOST IDENTIFICATION HAS CHANGED" in line:
        return "主机指纹不匹配，已停止连接。请与硬件组核对交接单。"
    if "Permission denied" in line:
        return "登录未完成，请核对板端密码或 SSH 密钥后重试。"
    if "administratively prohibited" in line:
        return "板端未允许此次 SSH 转发，请联系硬件组核对权限。"
    if "python3:" in line and "not found" in line:
        return FAILURES["PYTHON"]
    return None


class Connection:
    def __init__(self, link, profile_path=PROFILE):
        self.link = link
        self.profile_path = profile_path
        self.lock = Lock()
        self.stop = Event()
        self.worker = None
        self.state = "idle"
        self.error = ""
        self.retry_account = None
        self.credential_note = ""

    def status(self):
        with self.lock:
            managed = self.worker is not None and self.worker.is_alive()
            online = self.link.device is not None
            state = self.state
            if online and not managed:
                state = "connected"
            if state == "connected" and not online:
                state = "waiting"
            return dict(enabled=True, state=state, managed=managed, online=online,
                        rememberAvailable=os.access(AUTH, os.X_OK), credentialNote=self.credential_note,
                        message=self.error if state == "error" else MESSAGES[state])

    def forget(self):
        with self.lock:
            if self.state not in ("idle", "error", "connected"):
                raise ConnectError("请等本次连接操作完成后再试。")
            identity = account(load_profile(self.profile_path))
            if not keychain("--forget", identity):
                raise ConnectError("未能移除登录密码，请检查 Mac 钥匙串权限。")
            self.retry_account = None
            self.credential_note = "本机已无这台小车的已存密码。"

    def connect(self):
        with self.lock:
            if self.worker and self.worker.is_alive():
                return
            if not self.link.reserve_rdk():
                return
            self.stop.clear()
            self.state, self.error = "connecting", ""
            self.credential_note = ""
            self.worker = Thread(target=self.run, daemon=True)
            self.worker.start()

    def disconnect(self):
        with self.lock:
            if self.worker and self.worker.is_alive():
                self.state = "disconnecting"
                self.stop.set()

    def close(self):
        self.disconnect()
        if self.worker:
            self.worker.join(timeout=5)

    def run(self):
        error = ""
        try:
            self.session()
        except ConnectError as exc:
            error = str(exc)
        except (OSError, subprocess.SubprocessError):
            error = "无法启动或保持 SSH 通道，请检查 Mac 环境和小车 Wi-Fi。"
        finally:
            self.link.route_rdk(None)
            with self.lock:
                self.error = "" if self.stop.is_set() else error
                self.state = "error" if self.error else "idle"

    def session(self):
        profile = load_profile(self.profile_path)
        payload = json.dumps({name: (ROOT / name).read_text(encoding="utf-8") for name in FILES},
                             ensure_ascii=False).encode("utf-8") + b"\n"
        env = dict(os.environ, AQUA_HOST_PIN=profile["fingerprint"], LC_ALL="C",
                   SSH_ASKPASS=str(ROOT / "rdk_askpass"), SSH_ASKPASS_REQUIRE="force")
        identity = account(profile)
        with tempfile.TemporaryDirectory(prefix="aqua-", dir="/tmp") as temp, ExitStack() as stack:
            path = temp + "/link"
            pending = None
            if os.access(AUTH, os.X_OK):
                # A FIFO in the session's 0700 directory, never a password file.
                fifo = temp + "/remember"
                os.mkfifo(fifo, 0o600)
                pending = stack.enter_context(os.fdopen(os.open(fifo, os.O_RDONLY | os.O_NONBLOCK), "rb"))
                env.update(SSH_ASKPASS=str(AUTH), AQUA_RDK_ACCOUNT=identity, AQUA_RDK_PIPE=fifo,
                           AQUA_RDK_RETRY="1" if self.retry_account == identity else "0")
            with subprocess.Popen(ssh_args(profile, path), env=env, stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                  start_new_session=True) as ssh:
                try:
                    self.monitor(ssh, path, payload, identity, pending)
                finally:
                    if ssh.poll() is None:
                        # This SSH session owns the optional password dialog as well.
                        try:
                            os.killpg(ssh.pid, signal.SIGTERM)
                        except OSError:
                            ssh.terminate()
                        try:
                            ssh.wait(2)
                        except subprocess.TimeoutExpired:
                            ssh.kill()

    def monitor(self, ssh, path, payload, identity, pending):
        deadline = time.monotonic() + 90
        streams = {ssh.stderr: b"", ssh.stdout: b""}
        ready = False
        outgoing = b""
        os.set_blocking(ssh.stdin.fileno(), False)
        while not self.stop.is_set():
            if ready and self.link.device is not None:
                self.state = "connected"
                deadline = time.monotonic() + 8
            if time.monotonic() >= deadline:
                raise ConnectError("没有收到板端心跳，请检查转发权限。" if ready else "连接超时，请检查登录提示和小车 Wi-Fi。")
            reads, writes, _ = select.select(list(streams), [ssh.stdin] if outgoing else [], [], .2)
            if writes:
                with suppress(BlockingIOError):
                    outgoing = outgoing[os.write(ssh.stdin.fileno(), outgoing[:4096]):]
            if not reads:
                continue
            stream = reads[0]
            chunk = os.read(stream.fileno(), 4096)
            if not chunk:
                del streams[stream]
                if streams:
                    continue
                raise ConnectError("无线连接已断开，请检查小车 Wi-Fi 后重连。")
            buffer = streams[stream] + chunk
            while b"\n" in buffer:
                raw, buffer = buffer.split(b"\n", 1)
                line = raw.decode("utf-8", "replace").strip()
                error = failure(line)
                if error:
                    if stream is ssh.stderr and payload and "Permission denied" in line and pending is not None:
                        self.retry_account = identity
                        self.credential_note = "重试时请在 Mac 弹窗重新输入，勾选「记住密码」可更新已存密码。"
                    raise ConnectError(error)
                # SSH banners and diagnostics go to stderr, never count them as login success.
                if stream is ssh.stderr:
                    continue
                if line == "AQUA_BOOT" and payload:
                    if pending is not None and select.select([pending], [], [], 0)[0]:
                        if keychain("--save", identity, pending):
                            self.retry_account = None
                            self.credential_note = "已将登录密码保存到这台 Mac 的钥匙串。"
                        else:
                            self.credential_note = "登录成功，但密码未能保存。请检查 Mac 钥匙串权限。"
                    if pending is not None:
                        pending.close()
                    outgoing, payload = payload, None
                    deadline = time.monotonic() + 20
                elif line in ("DEPLOYING", "STARTING"):
                    self.state = line.lower()
                elif line == "READY" and not ready and payload is None and not outgoing:
                    self.state = "waiting"
                    self.link.route_rdk(path)
                    ready = True
                    deadline = time.monotonic() + 10
            if len(buffer) > 8192:
                raise ConnectError("无法识别板端响应，请核对模拟程序。")
            streams[stream] = buffer


if __name__ == "__main__" and len(sys.argv) == 5 and sys.argv[1] == "--known-key":
    print(known_key(os.environ.get("AQUA_HOST_PIN"), *sys.argv[2:]))
