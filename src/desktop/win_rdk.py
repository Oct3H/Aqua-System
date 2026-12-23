"""Windows desktop bridge to the same pinned RDK simulator as the macOS client."""
import ctypes as ct
from ctypes import wintypes as win
from contextlib import closing
import json
import shlex
import socket

from rdk_channel import Channel
from rdk_connect import ROOT, FILES, Connection, ConnectError, account, failure, load_profile


class Credential(ct.Structure):
    """CREDENTIALW (WinCred)."""
    _fields_ = [("Flags", win.DWORD), ("Type", win.DWORD), ("TargetName", win.LPWSTR),
                ("Comment", win.LPWSTR), ("LastWritten", win.FILETIME),
                ("CredentialBlobSize", win.DWORD), ("CredentialBlob", ct.c_void_p),
                ("Persist", win.DWORD), ("AttributeCount", win.DWORD),
                ("Attributes", ct.c_void_p), ("TargetAlias", win.LPWSTR), ("UserName", win.LPWSTR)]


class PromptInfo(ct.Structure):
    _fields_ = [("size", win.DWORD), ("parent", win.HWND), ("message", win.LPCWSTR),
                ("caption", win.LPCWSTR), ("banner", win.HBITMAP)]


GENERIC, LOCAL_MACHINE, NOT_FOUND, CANCELLED = 1, 2, 1168, 1223


class Credentials:
    def __init__(self, profile):
        self.username = profile["user"]
        self.login = self.username + "@" + profile["host"]
        # WinCred targets are case insensitive. Preserve the pin's exact case as hex.
        self.target = "Aqua System/RDK/" + self.login + "/" + profile["fingerprint"].encode().hex()
        self.api = ct.WinDLL("advapi32.dll", use_last_error=True, winmode=0x800)
        self.api.CredReadW.argtypes = [win.LPCWSTR, win.DWORD, win.DWORD, ct.POINTER(ct.POINTER(Credential))]
        self.api.CredFree.argtypes = [ct.c_void_p]
        self.api.CredFree.restype = None
        self.api.CredWriteW.argtypes = [ct.POINTER(Credential), win.DWORD]
        self.api.CredDeleteW.argtypes = [win.LPCWSTR, win.DWORD, win.DWORD]

    def read(self):
        item = ct.POINTER(Credential)()
        if not self.api.CredReadW(self.target, GENERIC, 0, ct.byref(item)):
            if ct.get_last_error() == NOT_FOUND:
                return None
            raise OSError
        try:
            blob = item.contents.CredentialBlob
            size = item.contents.CredentialBlobSize
            if not blob or not size or size % 2:
                return None
            return ct.wstring_at(blob, size // 2)
        finally:
            self.api.CredFree(item)

    def prompt(self):
        ask = ct.WinDLL("credui.dll", winmode=0x800).CredUIPromptForCredentialsW
        ask.argtypes = [ct.POINTER(PromptInfo), win.LPCWSTR, ct.c_void_p, win.DWORD,
                        win.LPWSTR, win.DWORD, win.LPWSTR, win.DWORD, ct.POINTER(win.BOOL), win.DWORD]
        info = PromptInfo(ct.sizeof(PromptInfo), None, f"请输入 {self.login} 的板端登录密码。"
                          "勾选保存后，登录成功时才会写入 Windows 凭据管理器。", "Aqua System · 连接小车", None)
        user = ct.create_unicode_buffer(self.username, 514)
        password = ct.create_unicode_buffer(257)
        remember = win.BOOL(False)
        # Generic credentials, fixed username, always show UI, show Save but NEVER auto-save.
        flags = 0x40000 | 0x100000 | 0x80 | 0x40 | 0x02
        try:
            code = ask(ct.byref(info), self.target, None, 0, user, len(user), password,
                       len(password), ct.byref(remember), flags)
            if code == CANCELLED:
                return None, False
            if code or user.value != self.username or not password.value:
                raise ConnectError("登录未完成，请在 Windows 弹窗内输入配对账户的密码。")
            return password.value, bool(remember.value)
        finally:
            ct.memset(password, 0, ct.sizeof(password))

    def write(self, password):
        data = ct.create_string_buffer(password.encode("utf-16-le"))
        try:
            item = Credential(Type=GENERIC, TargetName=self.target, UserName=self.username,
                              CredentialBlob=ct.addressof(data), CredentialBlobSize=ct.sizeof(data) - 1,
                              Persist=LOCAL_MACHINE)
            return bool(self.api.CredWriteW(ct.byref(item), 0))
        finally:
            ct.memset(data, 0, ct.sizeof(data))

    def delete(self):
        if not self.api.CredDeleteW(self.target, GENERIC, 0) and ct.get_last_error() != NOT_FOUND:
            raise OSError


class WindowsConnection(Connection):
    ssh = None

    def status(self):
        info = super().status()
        info["rememberAvailable"] = True
        info["message"] = info["message"].replace("Mac", "Windows")
        return info

    def forget(self):
        with self.lock:
            if self.state not in ("idle", "error", "connected"):
                raise ConnectError("请等本次连接操作完成后再试。")
            try:
                Credentials(load_profile(self.profile_path)).delete()
            except OSError:
                raise ConnectError("未能移除登录密码，请检查 Windows 凭据管理器。") from None
            self.retry_account = None
            self.credential_note = "本机已无这台小车的已存密码。"

    def disconnect(self):
        ssh = self.ssh
        super().disconnect()
        if ssh is not None:
            ssh.close()  # Unblock SSH reads, including a half-open deployment.

    def login(self, ssh, profile):
        key = ssh.get_remote_server_key()
        if key.get_name() != "ssh-ed25519" or key.fingerprint != profile["fingerprint"]:
            raise ConnectError(failure("Host key verification failed"))
        if self.stop.is_set():
            return False
        identity = account(profile)
        credentials = Credentials(profile)
        remember = False
        try:
            password = None if self.retry_account == identity else credentials.read()
        except OSError:
            self.credential_note = "未能读取 Windows 凭据管理器，请手动登录。"
            password = None
        if password is None:
            password, remember = credentials.prompt()
        if password is None or self.stop.is_set():
            return False
        ssh.auth_password(profile["user"], password, fallback=False)
        if not ssh.is_authenticated():
            raise ConnectError("登录需要额外验证，请使用手动 SSH 转发。")
        if self.stop.is_set():
            return False
        if remember:
            if credentials.write(password):
                self.retry_account = None
                self.credential_note = "已将登录密码保存到这台电脑的 Windows 凭据管理器。"
            else:
                self.credential_note = "登录成功，但 Windows 凭据管理器未能保存密码。"
        return True

    def deploy(self, control):
        source = (ROOT / "rdk_bootstrap.py").read_text(encoding="utf-8")
        files = {name: (ROOT / name).read_text(encoding="utf-8") for name in FILES}
        control.settimeout(20)
        control.set_combine_stderr(True)
        control.exec_command("exec python3 -I -B -u -c " + shlex.quote(source))
        control.sendall(json.dumps(files, ensure_ascii=False).encode() + b"\n")
        with closing(control.makefile("rb")) as stream:
            for step in ("DEPLOYING", "STARTING", "READY"):
                line = stream.readline(8192).decode("utf-8", "replace").strip()
                if line != step:
                    raise ConnectError(failure(line) or "无法识别板端响应，请核对 Python 环境。")
                self.state = "waiting" if step == "READY" else step.lower()

    def session(self):
        profile = load_profile(self.profile_path)
        try:
            import paramiko
        except ImportError:
            raise ConnectError("Windows SSH 组件未就绪，请重新解压完整应用或使用手动转发。") from None
        try:
            with socket.create_connection((profile["host"], 22), timeout=6) as sock, \
                    closing(paramiko.Transport(sock)) as ssh:
                self.ssh = ssh
                ssh.get_security_options().key_types = ("ssh-ed25519",)
                ssh.auth_timeout = 12
                ssh.start_client(timeout=8)
                if not self.login(ssh, profile):
                    return
                with closing(ssh.open_session(timeout=6)) as control:
                    self.deploy(control)
                    with closing(ssh.open_channel("direct-tcpip", ("127.0.0.1", 18765),
                                                  ("127.0.0.1", 0), timeout=6)) as tunnel:
                        # Paramiko implements fileno() with a Winsock pair on Windows.
                        # Keep the reserved "" route so manual ssh -L cannot race this link.
                        channel = Channel(tunnel)
                        first = channel.recv(timeout=3)
                        self.link.validate_frame(json.loads(first), "RDK-X5")
                        self.state = "connected"
                        self.link.drive(channel, first, "")
                        raise ConnectError("无线连接已断开，请检查小车 Wi-Fi 后重连。")
        except paramiko.AuthenticationException:
            self.retry_account = account(profile)
            self.credential_note = "重试时请在 Windows 弹窗重新输入，勾选保存可更新已存密码。"
            raise ConnectError(failure("Permission denied")) from None
        except (paramiko.SSHException, EOFError, OSError, ValueError, RecursionError):
            raise ConnectError("请检查小车 Wi-Fi、主机指纹、板端转发权限和模拟程序。") from None
        finally:
            self.ssh = None
