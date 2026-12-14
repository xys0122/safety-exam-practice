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
from urllib.parse import quote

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
        self.catalog = [
            {"id": "math", "name": "数学", "file": "math.json"},
            {"id": "历史.下册", "name": "历史", "file": "历史-2.json"},
            {"id": "C2", "name": "旧格式", "file": "c2_bank.json"},
        ]
        self.catalog_path = self.web / "banks" / "catalog.json"
        self.catalog_path.write_text(json.dumps(self.catalog), encoding="utf-8")
        for entry in self.catalog:
            bank = {"meta": {"bank": entry["id"]}, "items": []}
            (self.web / "banks" / entry["file"]).write_text(json.dumps(bank), encoding="utf-8")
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
        for filename in ["bank-format.js", "xlsx-reader.js"]:
            (self.web / filename).write_text("/* test */", encoding="utf-8")
        self.start()
        self.assertIn(b"Demo", self.request("/"))
        for filename in ["bank-format.js", "xlsx-reader.js"]:
            self.assertEqual(self.request("/" + filename), b"/* test */")
            self.assertEqual(self.headers.get_content_type(), "text/javascript")
        info = self.request("/api/health")
        self.assertTrue(info["ok"] and info["db_ready"])
        self.assertFalse(info["passcode_required"])
        self.assertEqual(self.request("/banks/catalog.json"), self.catalog)
        for entry in self.catalog:
            bank = self.request("/banks/" + quote(entry["file"]))
            self.assertEqual(bank["meta"]["bank"], entry["id"])

    def test_catalog_restricts_available_banks(self):
        hidden = self.web / "banks" / "hidden.json"
        hidden.write_text('{"items":[]}', encoding="utf-8")
        extra = [
            {"id": "math", "name": "重复编号", "file": "hidden.json"},
            {"id": "other", "name": "重复文件", "file": "math.json"},
            {"id": "bad", "name": "子目录", "file": "sub/hidden.json"},
            {"id": "parent", "name": "相对路径", "file": "../other.json"},
            {"id": "reserved", "name": "目录", "file": "catalog.json"},
            {"id": "constructor", "name": "保留字", "file": "hidden.json"},
        ]
        self.catalog_path.write_text(json.dumps(self.catalog + extra), encoding="utf-8")
        self.start()
        self.assertEqual(self.request("/banks/catalog.json"), self.catalog)
        self.request("/banks/hidden.json", status=404)
        # A changed catalog takes effect without restarting the service.
        self.catalog_path.write_text("[]", encoding="utf-8")
        self.request("/banks/math.json", status=404)
        self.catalog_path.write_text("{}", encoding="utf-8")
        self.request("/banks/catalog.json", status=404)
        self.request("/banks/math.json", status=404)
        self.catalog_path.unlink()
        self.request("/banks/c2_bank.json", status=404)

    def test_static_files_are_restricted(self):
        (self.web / "extra.txt").write_text("test", encoding="utf-8")
        (self.web / "icon.svg").symlink_to(self.db)
        (self.web / "banks" / "math.json").unlink()
        (self.web / "banks" / "math.json").symlink_to(self.db)
        self.start()
        for path in ["/extra.txt", "/icon.svg", "/../test.sqlite3", "/%2e%2e/test.sqlite3",
                     "/banks/math.json", "/banks/sub/hidden.json", "/banks/../other.json"]:
            with self.subTest(path=path):
                self.request(path, status=404)

    def test_passcode_gate(self):
        code = secrets.token_urlsafe()
        self.start(code)
        self.assertTrue(self.request("/api/health")["passcode_required"])
        self.request("/api/auth/verify", "POST", {"passcode": "wrong"}, 401)
        self.request("/api/auth/verify", "POST", {"passcode": code})
        for path in ["/banks/catalog.json", "/banks/math.json", "/banks/c2_bank.json",
                     "/api/stats/hardest?bank=math", "/api/sync/sample"]:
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
        for value in [1, 2]:
            state = {
                "banks": {
                    "C2": {"wrongs": {"demo1": value}},
                    "数学.七年级_1": {
                        "answers": {"demo1": {"chosen": ["A"], "correct": True, "ts": 123}},
                        "favorites": {"测试-2": True}, "lastSeqPage": 2,
                    },
                },
                "settings": {"autoNext": True},
            }
            saved = self.request(path, "PUT", {"state": state})
            loaded = self.request(path)
            self.assertEqual(loaded["state"], state)
            self.assertEqual(loaded["updated_at"], saved["updated_at"])
        self.assertFalse(self.request("/api/sync/other-code")["found"])

    def test_sync_rejects_questions_and_invalid_identifiers(self):
        self.start()
        path = "/api/sync/progress"
        for banks in [
            {"math": {"items": [{"stem": "题干"}]}},
            {"constructor": {}},
            {"math": {"favorites": {"__proto__": True}}},
            {"math": {"wrongs": {"...": 1}}},
            {"math": {"answers": {"x": {"correct": False, "stem": "题干"}}}},
            {"math": {"answers": {"x": {"correct": False, "chosen": ["选项文本"]}}}},
        ]:
            self.request(path, "PUT", {"state": {"banks": banks}}, 400)
        self.assertFalse(self.request(path)["found"])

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
        self.assertEqual(self.request("/api/stats/hardest?bank=C2&limit=1")["items"], items[:1])

    def test_unicode_ids_and_stats_isolation(self):
        self.start()
        # One non-BMP character counts as one code point, including at the length limit.
        bank, other = "𠮷" * 80, "英语.入门_1"
        qid = "题-01.章_" + "𠮷" * 73
        self.assertEqual(len(qid), 80)
        for key, question, correct in [(bank, qid, False), (other, qid, True), (other, 7, False)]:
            self.request("/api/stats/event", "POST", {"bank": key, "qid": question, "correct": correct})
        first = self.request("/api/stats/hardest?bank=" + quote(bank))
        second = self.request("/api/stats/hardest?bank=" + quote(other))
        self.assertEqual(first["bank"], bank)
        self.assertEqual(first["items"], [{"qid": qid, "attempts": 1, "wrongs": 1, "wrong_rate": 1}])
        self.assertEqual(second["items"], [{"qid": "7", "attempts": 1, "wrongs": 1, "wrong_rate": 1}])

    def test_stats_need_unambiguous_valid_ids(self):
        self.start()
        self.request("/api/stats/hardest", status=400)
        self.request("/api/stats/hardest?bank=math&bank=english", status=400)
        for invalid in ["", "a b", "𠮷" * 81, ".", "...", "a/b", "toString",
                        "__proto__", "prototype", "constructor", "💡"]:
            with self.subTest(invalid=invalid):
                self.request("/api/stats/hardest?bank=" + quote(invalid), status=400)
                for field in ["bank", "qid"]:
                    data = {"bank": "math", "qid": "q", "correct": True, field: invalid}
                    self.request("/api/stats/event", "POST", data, 400)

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
