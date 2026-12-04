import io
import json
import unittest
from unittest.mock import patch

from mobile_pilot_ios.server import (
    ERR_DEPENDENCY_MISSING,
    ERR_METHOD_NOT_FOUND,
    ERR_PARSE,
    SidecarServer,
)


class SidecarServerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.out = io.StringIO()
        self.server = SidecarServer(out_stream=self.out, tunneld_url="http://127.0.0.1:1")

    def test_ping(self) -> None:
        resp = self.server.handle_line(json.dumps({"jsonrpc": "2.0", "id": 1, "method": "ping"}))
        assert resp is not None
        self.assertEqual(resp["id"], 1)
        self.assertTrue(resp["result"]["ok"])

    def test_capabilities_graceful_without_tunneld(self) -> None:
        resp = self.server.handle_line(
            json.dumps({"jsonrpc": "2.0", "id": 2, "method": "capabilities"})
        )
        assert resp is not None
        result = resp["result"]
        self.assertIn("pythonVersion", result)
        self.assertFalse(result["tunneldReachable"])
        self.assertIsInstance(result["tunnelDevices"], list)

    def test_unknown_method(self) -> None:
        resp = self.server.handle_line(
            json.dumps({"jsonrpc": "2.0", "id": 3, "method": "nope"})
        )
        assert resp is not None
        self.assertEqual(resp["error"]["code"], ERR_METHOD_NOT_FOUND)

    def test_invalid_json(self) -> None:
        resp = self.server.handle_line("{bad json")
        assert resp is not None
        self.assertEqual(resp["error"]["code"], ERR_PARSE)

    @patch("mobile_pilot_ios.server.get_pymobiledevice3_version", return_value=None)
    def test_dependency_missing_error(self, _mock: object) -> None:
        resp = self.server.handle_line(
            json.dumps({"jsonrpc": "2.0", "id": 4, "method": "list_devices"})
        )
        assert resp is not None
        self.assertEqual(resp["error"]["code"], ERR_DEPENDENCY_MISSING)


if __name__ == "__main__":
    unittest.main()
