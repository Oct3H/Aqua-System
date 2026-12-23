import json
import socket
import unittest
from contextlib import closing
from unittest.mock import patch

from rdk_channel import Channel, MAX_FRAME


class ChannelTests(unittest.TestCase):
    def setUp(self):
        local, peer = socket.socketpair()
        self.peer = self.enterContext(closing(peer))
        self.pipe = Channel(self.enterContext(closing(local)))

    def test_partial_and_pipelined_frames(self):
        self.peer.sendall(b'{"a":')
        with self.assertRaises(TimeoutError):
            self.pipe.recv(timeout=.02)
        self.peer.sendall(b'1}\n{"b":2}\n')
        self.assertEqual(json.loads(self.pipe.recv(timeout=.2)), {"a": 1})
        self.assertEqual(json.loads(self.pipe.recv(timeout=.2)), {"b": 2})
        self.pipe.send('{"type":"hold"}')
        self.assertEqual(self.peer.recv(100), b'{"type":"hold"}\n')
        self.peer.close()
        with self.assertRaises(ConnectionError):
            self.pipe.recv(timeout=.2)

    def test_incomplete_frame_does_not_renew_heartbeat(self):
        self.peer.sendall(b'{')
        with patch("rdk_channel.time.monotonic", return_value=self.pipe.last_rx + 6):
            with self.assertRaises(ConnectionError):
                self.pipe.recv(timeout=.1)

    def test_frame_limit(self):
        with self.assertRaises(ValueError):
            self.pipe.send('x' * (MAX_FRAME + 1))
        with self.assertRaises(ValueError):
            self.pipe.send('{}\n{}')
