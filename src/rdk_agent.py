"""Aqua System phase 1. Simulated motion and readings only, no hardware drivers."""

import argparse
import socket

from rdk_channel import Channel
from sim_rover import Simulator


def serve(port, *, listener=None, idle_timeout=None):
    # A single simulator survives tunnel restarts, always paused after link loss.
    vehicle = Simulator("RDK-X5")
    with listener or socket.create_server(("127.0.0.1", port), backlog=1) as listener:
        listener.settimeout(idle_timeout)
        print(f"RDK-X5 · 127.0.0.1:{listener.getsockname()[1]} · 运动和读数均为模拟", flush=True)
        while True:
            try:
                client, _ = listener.accept()
            except socket.timeout:
                return
            with client:
                print("联调通道已接入", flush=True)
                try:
                    vehicle.run(Channel(client))
                except (OSError, ValueError, KeyError, TypeError, RecursionError) as error:
                    print(f"通道中断 · {type(error).__name__}", flush=True)
                finally:
                    vehicle.hold()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="RDK X5 无线联调 · 纯模拟")
    parser.add_argument("--port", type=int, default=18765, help="仅监听板端回环地址")
    args = parser.parse_args()
    if not 0 <= args.port <= 65535:
        parser.error("端口范围为 0–65535")
    try:
        serve(args.port)
    except KeyboardInterrupt:
        pass
