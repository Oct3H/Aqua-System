"""Bounded newline-delimited JSON on the two loopback ends of ssh -L."""

import select
import time
from threading import Lock


MAX_FRAME = 1024 * 1024
HEARTBEAT_TIMEOUT = 3


class Channel:
    def __init__(self, sock):
        self.sock = sock
        self.sock.settimeout(1)
        self.buffer = bytearray()
        self.last_rx = time.monotonic()
        self.write_lock = Lock()

    def send(self, text):
        data = text.encode("utf-8")
        if len(data) > MAX_FRAME or b"\n" in data:
            raise ValueError("非法帧或单帧超过 1 MiB")
        # Platform heartbeat and HTTP command threads can write concurrently.
        with self.write_lock:
            self.sock.sendall(data + b"\n")

    def recv(self, timeout):
        deadline = time.monotonic() + timeout
        while True:
            now = time.monotonic()
            if now - self.last_rx >= HEARTBEAT_TIMEOUT:
                raise ConnectionError("未收到对端心跳")
            end = self.buffer.find(b"\n")
            if end > MAX_FRAME or (end < 0 and len(self.buffer) > MAX_FRAME):
                raise ValueError("单帧超过 1 MiB")
            if end >= 0:
                frame = self.buffer[:end].decode("utf-8")
                del self.buffer[:end + 1]
                self.last_rx = time.monotonic()
                return frame
            if now >= deadline:
                raise TimeoutError
            wait = min(deadline, self.last_rx + HEARTBEAT_TIMEOUT) - now
            if select.select([self.sock], [], [], wait)[0]:
                chunk = self.sock.recv(65536)
                if not chunk:
                    raise ConnectionError("通道已关闭")
                self.buffer.extend(chunk)
