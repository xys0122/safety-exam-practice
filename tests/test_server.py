"""Exercise the local HTTP API on loopback using a disposable SQLite database."""
from contextlib import closing
from http.client import HTTPConnection
import importlib.util
import json
from pathlib import Path
import secrets
import tempfile
import threading
import unittest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("local_server", ROOT / "v2-cloud" / "local_server.py")
server = importlib.util.module_from_spec(spec)
spec.loader.exec_module(server)


class LocalServerTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.web = Path(temp.name) / "web"
        (self.web / "banks").mkdir(parents=True)
        (self.web / "index.html").write_text("<title>Demo</title>", encoding="utf-8")
        (self.web / "banks" / "c2_bank.json").write_text('{"items":[]}', encoding="utf-8")
        self.db = Path(temp.name) / "test.sqlite3"
        server.init_db(self.db)

    def start(self, passcode=None, origin=""):
        handler = server.make_handler(self.web, self.db, passcode, origin)
        httpd = server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.address = httpd.server_address
        thread = threading.Thread(target=httpd.serve_forever, args=(0.02,), daemon=True)
        thread.start()
        self.addCleanup(httpd.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(httpd.shutdown)

    def request(self, path, method="GET", data=None, status=200, headers=None):
        headers = dict(headers or {})
        if data is not None:
            headers.setdefault("Content-Type", "application/json")
            if not isinstance(data, bytes):
                data = json.dumps(data).encode()
        with closing(HTTPConnection(*self.address, timeout=5)) as client:
            client.request(method, path, body=data, headers=headers)
            response = client.getresponse()
            body = response.read()
            self.assertEqual(response.status, status, (path, body[:200]))
            self.headers = response.headers
            if response.headers.get_content_type() == "application/json":
                return json.loads(body)
            return body

    def test_home_and_health(self):
        self.start()
        self.assertIn(b"Demo", self.request("/"))
        info = self.request("/api/health")
        self.assertTrue(info["ok"] and info["db_ready"])
        self.assertFalse(info["passcode_required"])
        self.assertEqual(self.request("/banks/c2_bank.json"), {"items": []})

    def test_static_files_are_restricted(self):
        (self.web / "extra.txt").write_text("test", encoding="utf-8")
        (self.web / "icon.svg").symlink_to(self.db)
        self.start()
        for path in ["/extra.txt", "/icon.svg", "/../test.sqlite3", "/%2e%2e/test.sqlite3"]:
            with self.subTest(path=path):
                self.request(path, status=404)

    def test_passcode_gate(self):
        code = secrets.token_urlsafe()
        self.start(code)
        self.assertTrue(self.request("/api/health")["passcode_required"])
        self.request("/api/auth/verify", "POST", {"passcode": "wrong"}, 401)
        self.request("/api/auth/verify", "POST", {"passcode": code})
        for path in ["/banks/c2_bank.json", "/api/stats/hardest", "/api/sync/sample"]:
            with self.subTest(path=path):
                self.request(path, status=401)
                self.request(path, headers={"X-Access-Passcode": code})
                self.assertIn("no-store", self.headers["Cache-Control"])
        self.request("/api/stats/event", "POST", {}, 401)
        self.request("/api/sync/sample", "PUT", {}, 401)

    def test_sync_overwrite_and_isolation(self):
        self.start()
        path = "/api/sync/demo-long-code"
        self.assertFalse(self.request(path)["found"])
        for value in ["甲", "乙"]:
            state = {"example": value}
            saved = self.request(path, "PUT", {"state": state})
            loaded = self.request(path)
            self.assertEqual(loaded["state"], state)
            self.assertEqual(loaded["updated_at"], saved["updated_at"])
        self.assertFalse(self.request("/api/sync/other-code")["found"])

    def test_question_stats(self):
        self.start()
        for bank, qid, correct in [
            ("C2", "demo1", False), ("C2", "demo1", True), ("C2", "demo2", False),
            ("C2", "demo3", True), ("C1", "demo1", False),
        ]:
            self.request("/api/stats/event", "POST", {"bank": bank, "qid": qid, "correct": correct})
        items = self.request("/api/stats/hardest?bank=C2")["items"]
        self.assertEqual(items, [
            {"qid": "demo2", "attempts": 1, "wrongs": 1, "wrong_rate": 1},
            {"qid": "demo1", "attempts": 2, "wrongs": 1, "wrong_rate": 0.5},
        ])
        self.assertEqual(self.request("/api/stats/hardest?limit=1")["items"], items[:1])

    def test_invalid_inputs(self):
        self.start()
        self.request("/api/sync/x", status=400)
        self.request("/api/stats/hardest?bank=*", status=400)
        self.request("/api/stats/event", "POST", {"bank": "C1", "qid": "q", "correct": "false"}, 400)
        path = "/api/sync/sample"
        for body in [[], {"state": []}, b"{", b'{"state": {"time": NaN}}']:
            self.request(path, "PUT", body, 400)
        self.request(path, "PUT", {}, 415, {"Content-Type": "text/plain"})
        self.request(path, "PUT", {}, 413, {"Content-Length": str(server.MAX_STATE_BYTES + 1)})
        self.assertFalse(self.request(path)["found"])

    def test_default_same_origin(self):
        self.start()
        local = "http://%s:%d" % self.address
        self.request("/api/health", headers={"Origin": local})
        self.assertNotIn("Access-Control-Allow-Origin", self.headers)
        self.request("/api/health", status=403, headers={"Origin": "https://example.org"})
        self.assertNotIn("Access-Control-Allow-Origin", self.headers)

    def test_explicit_origin(self):
        with self.assertRaises(ValueError):
            server.make_handler(self.web, self.db, None, "*")
        allowed = "https://example.org"
        self.start(origin=allowed)
        self.request("/api/stats/event", "OPTIONS", status=204, headers={"Origin": allowed})
        self.assertEqual(self.headers["Access-Control-Allow-Origin"], allowed)
        self.request("/api/health", status=403, headers={"Origin": "https://other.example.org"})


if __name__ == "__main__":
    unittest.main()
