"""Independent, loopback-only patrol simulator. No hardware drivers."""

import argparse
import json
import time

from sim_motion import Motion


class Simulator:
    def __init__(self, device_id="SIM-01"):
        self.device_id = device_id
        self.motion = None
        self.seq = 0

    def hold(self):
        if self.motion and self.motion.state == "running":
            self.motion.command("pause")

    def execute(self, command):
        action = command.get("action")
        mission = command.get("missionId")
        if action == "dispatch":
            if self.motion and self.motion.state not in ("complete", "stopped"):
                raise ValueError("小车已有任务，请先结束当前任务。")
            plan = command.get("plan")
            if not isinstance(plan, dict) or plan.get("missionId") != mission:
                raise ValueError("任务编号不一致")
            self.motion = Motion(plan)
        elif not self.motion or self.motion.mission_id != mission:
            raise ValueError("任务与当前小车任务不一致")
        else:
            self.motion.command(action, command.get("value"))

    def publish(self, socket):
        self.seq += 1
        packet = dict(type="telemetry", schema="aqua.link.v1", deviceId=self.device_id,
                      simulated=True, seq=self.seq, mission=self.motion.snapshot() if self.motion else None)
        socket.send(json.dumps(packet, ensure_ascii=False, allow_nan=False, separators=(",", ":")))

    def run(self, socket):
        last = time.monotonic()
        self.publish(socket)
        while True:
            running = self.motion and self.motion.state == "running"
            try:
                raw = socket.recv(timeout=.1 if running else .5)
            except TimeoutError:
                raw = None
            now = time.monotonic()
            if running:
                # Do not advance an entire patrol after the computer wakes up.
                if now - last > 2:
                    self.hold()
                else:
                    self.motion.advance(now - last)
            last = now
            if raw is not None:
                message = json.loads(raw)
                if not isinstance(message, dict) or message.get("type") not in ("hold", "command", "heartbeat"):
                    raise ValueError("无法识别的联调消息")
                if message["type"] == "hold":
                    self.hold()
                elif message["type"] == "command":
                    reply = dict(type="ack", requestId=message["requestId"], ok=True)
                    try:
                        self.execute(message)
                    except ValueError as exc:
                        reply.update(ok=False, error=str(exc))
                    # State precedes the acknowledgement, so a log opened after pause
                    # includes the last sample completed on the vehicle.
                    self.publish(socket)
                    socket.send(json.dumps(reply, ensure_ascii=False))
                    continue
            self.publish(socket)


def main():
    # Only the local WebSocket simulator needs this dependency. The board uses stdlib.
    from websockets.exceptions import ConnectionClosed, InvalidHandshake
    from websockets.sync.client import connect

    parser = argparse.ArgumentParser(description="Aqua · 独立模拟车 SIM-01")
    parser.add_argument("--port", type=int, default=8765, help="平台的 --rover-port")
    port = parser.parse_args().port
    vehicle = Simulator()
    address = f"ws://127.0.0.1:{port}/device"
    waiting = False
    while True:
        try:
            with connect(address, proxy=None, open_timeout=3, close_timeout=1,
                         ping_interval=2, ping_timeout=3, compression=None) as socket:
                print(f"SIM-01 · 已连接 {address}", flush=True)
                waiting = False
                vehicle.run(socket)
        except (OSError, InvalidHandshake, ConnectionClosed):
            vehicle.hold()
            if not waiting:
                print("SIM-01 · 等待平台连接，任务不会自动恢复。", flush=True)
                waiting = True
            time.sleep(2)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
