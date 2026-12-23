"""Private, loopback-only Aqua service. Its lifetime is tied to the desktop shell."""
import argparse
from contextlib import ExitStack
import json
import os
from pathlib import Path
import secrets
import sys
from threading import Thread

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import rdk_connect
from server import RequestError, SurveyHandler, create_server
from rover_link import RoverLink


class PrivateHandler(SurveyHandler):
    def dispatch(self):
        if self.headers.get("X-Aqua-Desktop") != self.server.token:
            raise RequestError("请从桌面应用访问。", 403)
        return super().dispatch()

    def log_message(self, *args):
        pass


class PrivateLink(RoverLink):
    def check(self, ws, request):
        if request.headers.get_all("X-Aqua-Desktop") != [self.token]:
            return ws.respond(403, "Desktop session required")
        return super().check(ws, request)


def pair(source, profile):
    try:
        if not source.is_file() or source.stat().st_size > 4096:
            return 1
        checked = rdk_connect.load_profile(source)
        pending = profile.with_suffix(".tmp")
        with os.fdopen(os.open(pending, os.O_CREAT | os.O_WRONLY | os.O_EXCL, 0o600), "w") as f:
            json.dump(checked, f)
        pending.replace(profile)
    except (rdk_connect.ConnectError, OSError):
        return 1
    return 0


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("data", type=Path)
    parser.add_argument("--port", type=int, default=47831)
    parser.add_argument("--pair", type=Path)
    args = parser.parse_args()
    args.data.mkdir(parents=True, exist_ok=True, mode=0o700)
    profile = args.data / ".aqua-rdk.json"
    if args.pair:
        return pair(args.pair, profile)
    if sys.platform == "win32":
        from desktop.win_rdk import WindowsConnection as Connector
    else:
        Connector = rdk_connect.Connection
        rdk_connect.AUTH = ROOT / "aqua-rdk-auth"
        certificates = ROOT / "desktop" / "cacert.pem"
        if certificates.exists():
            os.environ["SSL_CERT_FILE"] = str(certificates)
    with create_server(args.data / "aqua.sqlite3", args.port) as http, ExitStack() as stack:
        http.RequestHandlerClass = PrivateHandler
        http.token = secrets.token_hex(32)
        link = PrivateLink(http.server_port, 0, rdk_port=18765)
        link.token = http.token
        http.rover = stack.enter_context(link)
        http.rdk = Connector(link, profile)
        stack.callback(http.rdk.close)
        Thread(target=http.serve_forever, daemon=True).start()
        print(json.dumps(dict(port=http.server_port, ws=link.port, token=http.token)), flush=True)
        try:
            sys.stdin.buffer.read(1)  # EOF, including when the parent exits unexpectedly.
        finally:
            http.shutdown()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
