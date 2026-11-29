import unittest
from email.message import Message
from urllib.error import HTTPError
from unittest.mock import MagicMock, patch

import probe_uptime as monitor


class UptimeTests(unittest.TestCase):
    link = {"postId": 10, "messageId": 10, "kind": "video", "firstSeenAt": "2026-11-01T00:00:00Z",
            "url": "https://cdn4.telesco.pe/file/frozen?sig=abc%2Fdef"}

    def test_two_bytes_even_if_server_ignores_range(self):
        response = MagicMock(status=200)
        response.headers = Message()
        response.headers["Content-Type"] = "video/mp4"
        response.read.return_value = b"\0\0"
        with patch.object(monitor, "build_opener") as opener:
            open_url = opener.return_value.open
            open_url.return_value.__enter__.return_value = response
            self.assertEqual(monitor.probe(self.link)["outcome"], "ok")
        request = open_url.call_args.args[0]
        self.assertEqual(request.full_url, self.link["url"])
        self.assertEqual(request.get_header("Range"), "bytes=0-1")
        response.read.assert_called_once_with(2)

    def test_denial_differs_from_transient_response(self):
        with patch.object(monitor, "build_opener") as opener:
            for code, outcome in ((403, "denied"), (404, "denied"), (410, "denied"),
                                  (429, "unknown"), (500, "unknown"), (302, "unknown")):
                opener.return_value.open.side_effect = HTTPError(self.link["url"], code, "", {}, None)
                result = monitor.probe(self.link)
                self.assertEqual((result["status"], result["outcome"]), (code, outcome))

    def test_history_keeps_first_denial_window_through_recovery(self):
        history = {"links": {}, "runs": []}
        baseline = {"f": "2026-11-01T00:30:00Z"}
        for hour, code, outcome in ((1, 500, "unknown"), (2, 404, "denied"),
                                    (3, 206, "ok"), (4, 403, "denied")):
            at = f"2026-11-01T0{hour}:00:00Z"
            sample = {"at": at, "status": code, "outcome": outcome, "detail": ""}
            monitor.observe(history, {"f": self.link}, [("f", sample)], baseline, "all", at)
        rec = history["links"]["f"]
        self.assertEqual((rec["checks"], rec["ok"], rec["last"]["status"]), (4, 1, 403))
        self.assertEqual(rec["firstDenied"], {"at": "2026-11-01T02:00:00Z", "status": 404, "previousOkAt": baseline["f"]})
        self.assertEqual(rec["lastOkAt"], "2026-11-01T03:00:00Z")
        self.assertNotIn("url", rec)

    def test_cold_schedule_uses_actual_previous_full_run(self):
        history = {"runs": []}
        self.assertEqual(monitor.choose_scope("auto", history, "2026-11-01T01:00:00Z"), "all")
        history["runs"] = [{"at": "2026-11-01T01:00:00Z", "scope": "all"},
                           {"at": "2026-11-01T03:30:00Z", "scope": "active"}]
        self.assertEqual(monitor.choose_scope("auto", history, "2026-11-01T03:59:59Z"), "active")
        self.assertEqual(monitor.choose_scope("auto", history, "2026-11-01T04:00:00Z"), "all")
        self.assertEqual(monitor.choose_scope("all", history, "2026-11-01T03:59:59Z"), "all")


if __name__ == "__main__":
    unittest.main()
