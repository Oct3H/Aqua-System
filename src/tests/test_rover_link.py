import json
import unittest
from concurrent.futures import ThreadPoolExecutor

try:
    from websockets.exceptions import ConnectionClosed, InvalidStatus
    from websockets.sync.client import connect
except ModuleNotFoundError:
    raise unittest.SkipTest("联调测试需要安装 websockets")

from rover_link import LinkError, RoverLink


COMMAND = {"action": "dispatch", "missionId": "m1", "plan": {"missionId": "m1"}}
FRAME = dict(type="telemetry", schema="aqua.link.v1", deviceId="SIM-01",
             simulated=True, seq=1, mission=None)


def receive(ws):
    return json.loads(ws.recv(timeout=1))


class TestRoverLink(unittest.TestCase):
    def setUp(self):
        self.link = self.enterContext(RoverLink(8000, 0))
        self.pool = self.enterContext(ThreadPoolExecutor(2))
        self.base = f"ws://127.0.0.1:{self.link.port}"

    def open(self, path, origin=None):
        return self.enterContext(connect(self.base + path, origin=origin, proxy=None))

    def pair(self):
        watch = self.open("/watch", "http://127.0.0.1:8000")
        self.assertEqual(receive(watch), {"type": "status", "online": False})
        device = self.open("/device")
        self.assertEqual(receive(watch), {"type": "status", "online": True})
        return watch, device

    def test_roles(self):
        for path, origin in [("/watch", None), ("/watch", "http://localhost:8080"),
                             ("/watch", "https://example.com"),
                             ("/device", "http://localhost:8000"), ("/unknown", None)]:
            with self.subTest(path=path, origin=origin), self.assertRaises(InvalidStatus):
                self.open(path, origin)
        watch, device = self.pair()
        with self.assertRaises(InvalidStatus):
            self.open("/device")
        device.send(json.dumps(FRAME))
        self.assertEqual(receive(watch), FRAME)

    def test_command_ack_and_disconnect(self):
        watch, device = self.pair()
        waiting = self.pool.submit(self.link.command, COMMAND)
        packet = receive(device)
        request = packet["requestId"]
        self.assertEqual(packet, dict(COMMAND, type="command", requestId=request))
        device.send(json.dumps(dict(type="ack", requestId=request, ok=True)))
        self.assertEqual(waiting.result(1), dict(ok=True, requestId=request))
        waiting = self.pool.submit(self.link.command, dict(action="resume", missionId="m1"))
        new_request = receive(device)["requestId"]
        self.assertNotEqual(new_request, request)
        device.send(json.dumps(dict(type="ack", requestId=request, ok=True)))
        device.send(json.dumps(dict(type="ack", requestId=new_request, ok=False, error="任务已结束")))
        with self.assertRaisesRegex(LinkError, "任务已结束") as failure:
            waiting.result(1)
        self.assertEqual(failure.exception.status, 409)
        waiting = self.pool.submit(self.link.command, dict(action="pause", missionId="m1"))
        receive(device)
        device.close()
        with self.assertRaises(LinkError) as offline:
            waiting.result(1)
        self.assertEqual(offline.exception.status, 503)
        self.assertEqual(receive(watch), dict(type="status", online=False))

    def test_last_observer_holds_and_blocks_resume(self):
        watch, device = self.pair()
        second = self.open("/watch", "http://localhost:8000")
        self.assertTrue(receive(second)["online"])
        watch.close()
        with self.assertRaises(TimeoutError):
            device.recv(timeout=.1)
        second.close()
        self.assertEqual(receive(device), dict(type="hold"))
        for command in [COMMAND, dict(action="resume", missionId="m1")]:
            with self.assertRaises(LinkError) as error:
                self.link.command(command)
            self.assertEqual(error.exception.status, 409)

    def test_reconnect_starts_new_sequence_without_replaying_commands(self):
        watch, device = self.pair()
        for seq in (7, 7, 5, 9):
            device.send(json.dumps(dict(FRAME, seq=seq)))
        self.assertEqual([receive(watch)["seq"] for _ in range(2)], [7, 9])
        waiting = self.pool.submit(self.link.command, COMMAND)
        receive(device)
        device.close()
        with self.assertRaises(LinkError):
            waiting.result(1)
        self.assertFalse(receive(watch)["online"])
        replacement = self.open("/device")
        self.assertTrue(receive(watch)["online"])
        replacement.send(json.dumps(FRAME))
        self.assertEqual(receive(watch), FRAME)
        with self.assertRaises(TimeoutError):
            replacement.recv(timeout=.1)

    def test_invalid_or_unacknowledged_command(self):
        with self.assertRaises(LinkError) as offline:
            self.link.command(COMMAND)
        self.assertEqual(offline.exception.status, 503)
        watch, device = self.pair()
        for command in [{}, dict(COMMAND, missionId="m2"), dict(COMMAND, action="jump"),
                        dict(action="speed", missionId="m1", value=True),
                        dict(action="pause", missionId="m1", type="hold")]:
            with self.subTest(command=command), self.assertRaises(LinkError) as error:
                self.link.command(command)
            self.assertEqual(error.exception.status, 400)
        with self.assertRaises(LinkError) as timeout:
            self.link.command(COMMAND)
        self.assertEqual(timeout.exception.status, 504)
        self.assertEqual(receive(device)["action"], "dispatch")

    def test_reject_non_simulated_telemetry(self):
        watch, device = self.pair()
        device.send(json.dumps(dict(FRAME, simulated=False)))
        with self.assertRaises(ConnectionClosed):
            device.recv(timeout=1)
        self.assertEqual(receive(watch), dict(type="status", online=False))
