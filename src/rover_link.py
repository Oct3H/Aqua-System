"""Loopback relay for one simulated rover and read-only dashboard streams."""

import json
import socket
import time
from concurrent.futures import Future
from contextlib import suppress
from threading import Event, Lock, Thread
from uuid import uuid4

from websockets.exceptions import ConnectionClosed
from websockets.sync.server import serve

from rdk_channel import Channel


class LinkError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


def validate(body):
    action = body.get("action")
    mission = body.get("missionId")
    if (action not in ("dispatch", "pause", "resume", "stop", "speed", "obstacle")
            or not isinstance(mission, str) or not 1 <= len(mission.strip()) <= 128):
        raise LinkError("请检查动作和任务编号。")
    allowed = {"action", "missionId"}
    if action == "dispatch":
        allowed.add("plan")
        plan = body.get("plan")
        if not isinstance(plan, dict) or plan.get("missionId") != mission:
            raise LinkError("请提供编号一致的任务计划。")
    if action in ("speed", "obstacle"):
        allowed.add("value")
        value = body.get("value")
        if action == "speed" and (type(value) is not int or value not in (1, 4, 8, 16, 32, 64)):
            raise LinkError("模拟倍率无效。")
        if action == "obstacle" and value is not None and not (type(value) is int and 0 <= value < 96):
            raise LinkError("障碍位置应为 0 至 95 的田格编号。")
    if body.keys() - allowed:
        raise LinkError("指令包含多余字段。")


class RoverLink:
    def __init__(self, http_port, ws_port, rdk_port=None):
        self.rdk_port = rdk_port
        self.rdk_path = None  # None: manual ssh -L, "": deploying, otherwise a private socket
        self.stopping = Event()
        self.origins = [f"http://{host}:{http_port}" for host in ("127.0.0.1", "localhost")]
        self.port = ws_port
        self.lock = Lock()
        self.device = None
        self.watchers = set()
        self.pending = {}

    def __enter__(self):
        self.server = serve(self.handle, "127.0.0.1", self.port, process_request=self.check,
                            compression=None, open_timeout=3, close_timeout=1,
                            ping_interval=3, ping_timeout=3)
        self.port = self.server.socket.getsockname()[1]
        self.thread = Thread(target=self.server.serve_forever)
        self.thread.start()
        if self.rdk_port:
            self.tunnel = Thread(target=self.connect_rdk)
            self.tunnel.start()
        return self

    def __exit__(self, *exc):
        self.stopping.set()
        self.server.shutdown()
        self.thread.join()
        if self.rdk_port:
            self.tunnel.join()

    def reserve_rdk(self):
        with self.lock:
            if self.device is not None or self.rdk_path is not None:
                return False
            self.rdk_path = ""
            return True

    def route_rdk(self, path):
        with self.lock:
            self.rdk_path = path

    def connect_rdk(self):
        while not self.stopping.is_set():
            path = self.rdk_path
            if path == "":
                self.stopping.wait(.2)
                continue
            try:
                with socket.socket(socket.AF_UNIX if path else socket.AF_INET) as sock:
                    sock.settimeout(1)
                    sock.connect(path or ("127.0.0.1", self.rdk_port))
                    channel = Channel(sock)
                    first = channel.recv(timeout=2)
                    self.validate_frame(json.loads(first), "RDK-X5")
                    self.drive(channel, first, path)
            except (OSError, ValueError, RecursionError):
                pass
            self.stopping.wait(1)

    def check(self, ws, request):
        origins = request.headers.get_all("Origin")
        hosts = request.headers.get_all("Host")
        if hosts not in ([f"127.0.0.1:{self.port}"], [f"localhost:{self.port}"]):
            return ws.respond(403, "Local connections only")
        if request.path == "/watch" and len(origins) == 1 and origins[0] in self.origins:
            return
        if request.path == "/device" and not origins and not self.rdk_port:
            with self.lock:
                if self.device is not None:
                    return ws.respond(409, "Simulator already connected")
            return
        return ws.respond(403, "Invalid path or origin")

    def command(self, body):
        validate(body)
        key = uuid4().hex
        packet = json.dumps(dict(body, type="command", requestId=key), allow_nan=False)
        reply = Future()
        try:
            with self.lock:
                if self.device is None:
                    raise LinkError("RDK X5 离线，请检查板端程序与 SSH 转发。" if self.rdk_port else
                                    "模拟车离线，请启动模拟程序。", 503)
                if not self.watchers and body["action"] in ("dispatch", "resume"):
                    raise LinkError("请先连接实时监控。", 409)
                self.pending[key] = reply
                self.device.send(packet)
            return reply.result(timeout=2)
        except TimeoutError:
            raise LinkError("等待回执超时，请先核对车端状态。", 504)
        except (ConnectionClosed, OSError):
            raise LinkError("联调连接已中断。", 503)
        except ValueError:
            raise LinkError("任务超过联调通道的单帧上限。", 413)
        finally:
            with self.lock:
                self.pending.pop(key, None)

    def handle(self, ws):
        with suppress(ConnectionClosed):
            if ws.request.path == "/watch":
                self.watch(ws)
            else:
                self.drive(ws)

    def watch(self, ws):
        with self.lock:
            ws.send(json.dumps(dict(type="status", online=self.device is not None)))
            self.watchers.add(ws)
        try:
            for _ in ws:
                ws.close(1008, "Read-only stream")
                break
        finally:
            # Serialize hold with dispatch and resume so no start can race past it.
            with self.lock:
                self.watchers.remove(ws)
                if not self.watchers and self.device is not None:
                    with suppress(ConnectionClosed, OSError):
                        self.device.send('{"type":"hold"}')

    def status(self):
        message = json.dumps(dict(type="status", online=self.device is not None))
        for watcher in self.watchers:
            with suppress(ConnectionClosed):
                watcher.send(message)

    @staticmethod
    def validate_frame(msg, device_id):
        if not (isinstance(msg, dict) and msg.get("type") == "telemetry"
                and msg.get("schema") == "aqua.link.v1" and msg.get("deviceId") == device_id
                and msg.get("simulated") is True and type(msg.get("seq")) is int
                and msg["seq"] >= 0 and "mission" in msg):
            raise ValueError("模拟设备标识或帧格式错误")
        mission = msg["mission"]
        if mission is not None:
            if not isinstance(mission, dict) or not isinstance(mission.get("samples"), list):
                raise ValueError("无效任务")
            for point in mission["samples"]:
                if not (isinstance(point, dict) and isinstance(point.get("modules"), dict)
                        and point["modules"].get("simulated") is True):
                    raise ValueError("仅接受模拟样本")

    def drive(self, ws, first=None, path=None):
        with self.lock:
            if self.device is not None or path != self.rdk_path:  # Ignore a stale handshake.
                return
            self.device = ws
            self.status()
        last_seq = -1
        heartbeat = 0
        try:
            while not self.stopping.is_set():
                if self.rdk_port and time.monotonic() >= heartbeat:
                    ws.send('{"type":"heartbeat"}')
                    heartbeat = time.monotonic() + 1
                raw = first if first is not None else ws.recv(timeout=5)
                first = None
                if not isinstance(raw, str):
                    raise ValueError
                msg = json.loads(raw)
                if not isinstance(msg, dict):
                    raise ValueError
                if msg.get("type") == "ack" and isinstance(msg.get("requestId"), str):
                    self.ack(msg)
                    continue
                self.validate_frame(msg, "RDK-X5" if self.rdk_port else "SIM-01")
                if msg["seq"] <= last_seq:
                    continue
                last_seq = msg["seq"]
                with self.lock:
                    watchers = tuple(self.watchers)
                for watcher in watchers:
                    with suppress(ConnectionClosed):
                        watcher.send(raw)
        except (ValueError, RecursionError, OSError):
            if not self.rdk_port:
                ws.close(1008, "Invalid simulator frame or heartbeat timeout")
        finally:
            with self.lock:
                self.device = None
                for reply in self.pending.values():
                    reply.set_exception(LinkError("模拟车已断开，指令未确认。", 503))
                self.pending.clear()
                self.status()

    def ack(self, msg):
        key = msg["requestId"]
        with self.lock:
            reply = self.pending.pop(key, None)
            if reply is None:
                return
            if msg.get("ok") is True:
                reply.set_result(dict(ok=True, requestId=key))
            else:
                reply.set_exception(LinkError(msg.get("error") or "车端拒绝指令。", 409))
