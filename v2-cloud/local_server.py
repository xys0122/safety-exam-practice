#!/usr/bin/env python3
"""Zero-dependency local V2 server (static PWA + SQLite sync & stats API).

Usage:
  python3 local_server.py

Set ACCESS_PASSCODE before binding to any address other than loopback.
"""
from __future__ import annotations
import argparse
from contextlib import closing
import hmac
import json
import mimetypes
import os
from pathlib import Path
import re
import sqlite3
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlsplit

HERE = Path(__file__).resolve().parent
WEB_DIR = HERE.parent / 'web'
DB_PATH = HERE / 'local_v2.sqlite3'
SCHEMA_PATH = HERE / 'schema.sql'

SYNC_CODE_RE = re.compile(r'^[A-Za-z0-9_-]{4,32}$')
ID_RE = re.compile(r'[\w.-]{1,80}')
RESERVED_IDS = {
    'prototype', 'constructor', '__proto__', '__defineGetter__', '__defineSetter__',
    '__lookupGetter__', '__lookupSetter__', 'hasOwnProperty', 'isPrototypeOf',
    'propertyIsEnumerable', 'toString', 'valueOf', 'toLocaleString',
}
MAX_STATE_BYTES = 2 * 1024 * 1024
STATIC_FILES = {'index.html', 'manifest.webmanifest', 'icon.svg', 'sw.js', 'bank-format.js', 'xlsx-reader.js', 'question-bank-template.xlsx'}


def valid_id(value) -> bool:
    # Python's Unicode \w includes letters, numbers and underscore.
    return (isinstance(value, str) and ID_RE.fullmatch(value) is not None
            and bool(value.strip('.')) and value not in RESERVED_IDS)


def read_catalog(web_root: Path) -> list:
    path = web_root / 'banks' / 'catalog.json'
    if path.resolve() != path or not path.is_file():
        raise ValueError('找不到题库目录')
    entries = json.loads(path.read_text(encoding='utf-8'))
    if not isinstance(entries, list):
        raise ValueError('题库目录应为数组')
    result = []
    ids, files = set(), set()
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        bank, name, filename = entry.get('id'), entry.get('name'), entry.get('file')
        if not (valid_id(bank) and isinstance(name, str) and name.strip()
                and isinstance(filename, str) and filename.endswith('.json')
                and not filename.startswith('.') and filename.lower() != 'catalog.json'
                and valid_id(filename[:-5]) and bank not in ids and filename not in files):
            continue
        ids.add(bank)
        files.add(filename)
        result.append({'id': bank, 'name': name, 'file': filename})
    return result


def valid_count(value) -> bool:
    return type(value) is int and 0 <= value <= 2**53 - 1


def valid_answer(record) -> bool:
    if not isinstance(record, dict) or record.keys() - {'chosen', 'correct', 'ts'}:
        return False
    chosen = record.get('chosen', [])
    return (isinstance(chosen, list) and len(chosen) <= 6
            and all(isinstance(key, str) and re.fullmatch('[A-F]', key) for key in chosen)
            and len(set(chosen)) == len(chosen)
            and isinstance(record.get('correct'), bool) and valid_count(record.get('ts', 0)))


def valid_progress(state) -> bool:
    """Only sync progress, never bank files, question texts or connection settings."""
    if not isinstance(state, dict) or state.keys() - {'banks', 'settings'}:
        return False
    banks = state.get('banks')
    settings = state.get('settings', {})
    if not (isinstance(banks, dict) and isinstance(settings, dict)
            and not settings.keys() - {'autoNext'} and isinstance(settings.get('autoNext', False), bool)):
        return False
    for bank, progress in banks.items():
        if (not valid_id(bank) or not isinstance(progress, dict)
                or progress.keys() - {'answers', 'wrongs', 'favorites', 'lastSeqPage'}
                or not valid_count(progress.get('lastSeqPage', 1))):
            return False
        for field, check in [('answers', valid_answer), ('wrongs', valid_count),
                             ('favorites', lambda value: isinstance(value, bool))]:
            records = progress.get(field, {})
            if not isinstance(records, dict) or not all(
                valid_id(qid) and check(value) for qid, value in records.items()
            ):
                return False
    return True


def valid_origin(origin: str) -> bool:
    try:
        parsed = urlsplit(origin)
        return bool(parsed.hostname and parsed.scheme in ('https', 'http')
                    and parsed.username is None and parsed.password is None
                    and origin == f'{parsed.scheme}://{parsed.netloc}'
                    and '*' not in origin and not re.search(r'\s', origin))
    except ValueError:
        return False


def reject_nonfinite(value):
    raise ValueError('无效 JSON 数字')


def init_db(db_path: Path):
    with closing(sqlite3.connect(db_path)) as conn:
        conn.executescript(SCHEMA_PATH.read_text(encoding='utf-8'))
        conn.commit()


def make_handler(web_dir: Path, db_path: Path, passcode: str | None, allow_origin: str = ''):
    web_root = web_dir.resolve()
    if allow_origin and not valid_origin(allow_origin):
        raise ValueError('ALLOW_ORIGIN 需要一个明确的 HTTP 或 HTTPS 来源')

    class V2Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            # Sync codes appear in request paths. Do not send them to logs.
            pass

        def parse_request(self):
            if not super().parse_request():
                return False
            if not self.path.startswith('/'):
                self.send_error(400)
                return False
            host = self.headers.get('Host', '')
            if self.server.server_address[0] == '127.0.0.1' and host.split(':')[0].lower() not in (
                'localhost', '127.0.0.1'
            ):
                self.send_error(403)
                return False
            origin = self.headers.get('Origin')
            if origin is not None and origin != f'http://{host}' and not (
                allow_origin and origin == allow_origin
            ):
                self._send_json({'ok': False, 'error': '不允许该来源'}, 403)
                return False
            return True

        def _send_cors(self):
            self.send_header('Vary', 'Origin')
            self.send_header('X-Content-Type-Options', 'nosniff')
            if not allow_origin or self.headers.get('Origin') != allow_origin:
                return
            self.send_header('Access-Control-Allow-Origin', allow_origin)
            self.send_header('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS')
            self.send_header('Access-Control-Allow-Headers', 'Content-Type, X-Access-Passcode')

        def _send_json(self, data: dict | list, status: int = 200):
            body = json.dumps(data, ensure_ascii=False).encode('utf-8', 'backslashreplace')
            self.send_response(status)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Cache-Control', 'no-store')
            self._send_cors()
            self.end_headers()
            self.wfile.write(body)

        def _check_passcode(self) -> bool:
            if not passcode:
                return True
            got = self.headers.get('X-Access-Passcode', '')
            return hmac.compare_digest(got.encode(), passcode.encode())

        def _read_json(self):
            length = self.headers.get('Content-Length', '')
            if not re.fullmatch(r'[0-9]{1,12}', length) or 'Transfer-Encoding' in self.headers:
                return None, ('无效请求长度', 400)
            length = int(length)
            if length > MAX_STATE_BYTES:
                return None, ('数据超过 2MB 上限', 413)
            if self.headers.get_content_type() != 'application/json':
                return None, ('需要 application/json 格式', 415)
            raw = self.rfile.read(length)
            try:
                obj = json.loads(raw.decode('utf-8'), parse_constant=reject_nonfinite)
                if not isinstance(obj, dict):
                    return None, ('需要 JSON 对象', 400)
                return obj, None
            except (ValueError, RecursionError):
                return None, ('无效 JSON', 400)

        def do_OPTIONS(self):
            self.send_response(204)
            self._send_cors()
            self.end_headers()

        def do_GET(self):
            parsed = urlsplit(self.path)
            path = parsed.path

            if path == '/api/health':
                return self._send_json({
                    'ok': True,
                    'mode': 'v2-local',
                    'passcode_required': bool(passcode),
                    'db_ready': True,
                })

            if path.startswith('/api/'):
                if not self._check_passcode():
                    return self._send_json({'ok': False, 'error': '需要有效的访问口令'}, 401)

                m = re.fullmatch(r'/api/sync/([^/]+)', path)
                if m:
                    code = unquote(m.group(1))
                    if not SYNC_CODE_RE.fullmatch(code):
                        return self._send_json({'ok': False, 'error': '同步码需为 4–32 位字母、数字、下划线或连字符'}, 400)
                    with closing(sqlite3.connect(db_path)) as conn:
                        row = conn.execute(
                            'SELECT state_json, updated_at FROM sync_profiles WHERE sync_code = ?', (code,)
                        ).fetchone()
                    if not row:
                        return self._send_json({'ok': True, 'found': False, 'updated_at': 0, 'state': None})
                    return self._send_json({
                        'ok': True,
                        'found': True,
                        'updated_at': row[1],
                        'state': json.loads(row[0]),
                    })

                if path == '/api/stats/hardest':
                    qs = parse_qs(parsed.query, keep_blank_values=True)
                    banks = qs.get('bank', [])
                    if len(banks) != 1 or not valid_id(banks[0]):
                        return self._send_json({'ok': False, 'error': '请指定一个有效的题库标识'}, 400)
                    bank = banks[0]
                    try:
                        limit = min(100, max(1, int((qs.get('limit') or ['50'])[0])))
                    except ValueError:
                        limit = 50
                    with closing(sqlite3.connect(db_path)) as conn:
                        rows = conn.execute(
                            '''SELECT qid, attempts, wrongs,
                                      ROUND(CAST(wrongs AS REAL) / attempts, 4) AS wrong_rate
                               FROM question_stats
                               WHERE bank = ? AND attempts >= 1 AND wrongs >= 1
                               ORDER BY wrong_rate DESC, wrongs DESC, qid ASC
                               LIMIT ?''',
                            (bank, limit),
                        ).fetchall()
                    return self._send_json({
                        'ok': True,
                        'bank': bank,
                        'items': [
                            {'qid': r[0], 'attempts': r[1], 'wrongs': r[2], 'wrong_rate': r[3]}
                            for r in rows
                        ],
                    })

                return self._send_json({'ok': False, 'error': '未找到接口'}, 404)

            rel = 'index.html' if path == '/' else unquote(path[1:])
            bank_file = rel.startswith('banks/')
            if bank_file:
                if not self._check_passcode():
                    return self._send_json({'ok': False, 'error': '需要有效的访问口令才能读取题库'}, 401)
                try:
                    catalog = read_catalog(web_root)
                except (OSError, ValueError, RuntimeError):
                    return self.send_error(404)
                if rel == 'banks/catalog.json':
                    return self._send_json(catalog)
                if not any(rel == 'banks/' + entry['file'] for entry in catalog):
                    return self.send_error(404)
            elif rel not in STATIC_FILES:
                return self.send_error(404)
            try:
                target = (web_root / rel).resolve()
                if target != web_root / rel or not target.is_file():
                    return self.send_error(404)
                data = target.read_bytes()
            except (OSError, RuntimeError):
                return self.send_error(404)
            ctype, _ = mimetypes.guess_type(str(target))
            self.send_response(200)
            if rel.endswith('.js'):
                ctype = 'text/javascript'
            elif rel == 'manifest.webmanifest':
                ctype = 'application/manifest+json'
            self.send_header('Content-Type', ctype or 'application/octet-stream')
            self.send_header('Content-Length', str(len(data)))
            self.send_header('Cache-Control', 'private, no-store' if bank_file else 'no-cache')
            self._send_cors()
            self.end_headers()
            self.wfile.write(data)

        def do_POST(self):
            path = urlsplit(self.path).path
            if path != '/api/auth/verify' and not self._check_passcode():
                return self._send_json({'ok': False, 'error': '需要有效的访问口令'}, 401)
            body, err = self._read_json()
            if err:
                return self._send_json({'ok': False, 'error': err[0]}, err[1])

            if path == '/api/auth/verify':
                provided = body.get('passcode')
                if not passcode or (isinstance(provided, str) and provided.isascii()
                                    and hmac.compare_digest(provided, passcode)):
                    return self._send_json({'ok': True})
                return self._send_json({'ok': False, 'error': '访问口令不正确'}, 401)

            if path == '/api/stats/event':
                bank, qid, correct = body.get('bank'), body.get('qid'), body.get('correct')
                if type(qid) is int and abs(qid) <= 2**53 - 1:
                    qid = str(qid)
                if not (valid_id(bank) and valid_id(qid) and isinstance(correct, bool)):
                    return self._send_json({'ok': False, 'error': '无效题库、题号或答题结果'}, 400)
                now = int(time.time() * 1000)
                with closing(sqlite3.connect(db_path)) as conn:
                    conn.execute(
                        '''INSERT INTO question_stats (bank, qid, attempts, wrongs, updated_at)
                           VALUES (?, ?, 1, ?, ?)
                           ON CONFLICT(bank, qid) DO UPDATE SET
                             attempts = attempts + 1,
                             wrongs = wrongs + excluded.wrongs,
                             updated_at = excluded.updated_at''',
                        (bank, qid, 0 if correct else 1, now),
                    )
                    conn.commit()
                return self._send_json({'ok': True})

            return self._send_json({'ok': False, 'error': '未找到接口'}, 404)

        def do_PUT(self):
            path = urlsplit(self.path).path
            if not self._check_passcode():
                return self._send_json({'ok': False, 'error': '需要有效的访问口令'}, 401)
            m = re.fullmatch(r'/api/sync/([^/]+)', path)
            if not m:
                return self._send_json({'ok': False, 'error': '未找到接口'}, 404)
            code = unquote(m.group(1))
            if not SYNC_CODE_RE.fullmatch(code):
                return self._send_json({'ok': False, 'error': '同步码需为 4–32 位字母、数字、下划线或连字符'}, 400)
            body, err = self._read_json()
            if err:
                return self._send_json({'ok': False, 'error': err[0]}, err[1])
            state = body.get('state')
            if not valid_progress(state):
                return self._send_json({'ok': False, 'error': '请仅提交有效的题库进度及设置'}, 400)
            try:
                state_json = json.dumps(state, separators=(',', ':'), allow_nan=False)
            except (ValueError, RecursionError):
                return self._send_json({'ok': False, 'error': '无效同步数据'}, 400)
            now = int(time.time() * 1000)
            with closing(sqlite3.connect(db_path)) as conn:
                conn.execute(
                    '''INSERT INTO sync_profiles (sync_code, state_json, updated_at)
                       VALUES (?, ?, ?)
                       ON CONFLICT(sync_code) DO UPDATE SET
                         state_json = excluded.state_json,
                         updated_at = excluded.updated_at''',
                    (code, state_json, now),
                )
                conn.commit()
            return self._send_json({'ok': True, 'updated_at': now})

    return V2Handler


def main():
    parser = argparse.ArgumentParser(description='本地 V2 刷题与云同步服务')
    parser.add_argument('--host', default='127.0.0.1')
    parser.add_argument('--port', type=int, default=8787)
    parser.add_argument('--passcode', default=os.environ.get('ACCESS_PASSCODE') or None)
    args = parser.parse_args()
    if args.host not in ('127.0.0.1', 'localhost') and not args.passcode:
        parser.error('非本机监听需要先设置 ACCESS_PASSCODE')
    if args.passcode and not re.fullmatch(r'[!-~]+', args.passcode):
        parser.error('访问口令请使用无空格的可打印 ASCII 字符')
    origin = os.environ.get('ALLOW_ORIGIN', '')
    if origin and not valid_origin(origin):
        parser.error('ALLOW_ORIGIN 需要一个明确的 HTTP 或 HTTPS 来源')
    init_db(DB_PATH)
    server = ThreadingHTTPServer((args.host, args.port), make_handler(WEB_DIR, DB_PATH, args.passcode, origin))
    print(f'V2 刷题服务已启动: http://{args.host}:{args.port} (口令保护: {"开启" if args.passcode else "关闭"})', flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print('\n服务已停止。')
    finally:
        server.server_close()


if __name__ == '__main__':
    main()
