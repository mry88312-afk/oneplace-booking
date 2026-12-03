import socket
import unittest
from unittest.mock import Mock
from bridge import handle


class BridgeTest(unittest.TestCase):
    def exchange(self, message, upstream):
        caller, peer = socket.socketpair()
        with caller, peer:
            caller.sendall(message)
            handle(peer, upstream)
            return caller.recv(512)

    def test_preview(self):
        upstream = Mock(return_value={"candidates": 3, "accepted": 2})
        self.assertIn(b'"accepted": 2', self.exchange(b"preview\n", upstream))
        upstream.assert_called_once_with("/v1/schedule/preview")

    def test_recompute(self):
        upstream = Mock(return_value={"inserted": 0})
        self.assertIn(b'"inserted": 0', self.exchange(b"recompute\n", upstream))
        upstream.assert_called_once_with("/v1/schedule/recompute")

    def test_unknown_and_extra_fields(self):
        for data in (b"metadata\n", b"recompute xy\n", b"https://elsewhere\n"):
            upstream = Mock()
            self.assertIn(b"UNKNOWN_OPERATION", self.exchange(data, upstream))
            upstream.assert_not_called()

    def test_failure_hidden(self):
        result = self.exchange(b"preview\n", Mock(side_effect=RuntimeError("private-detail")))
        self.assertNotIn(b"private-detail", result)
        self.assertIn(b"BOOKING_OPERATION_FAILED", result)
