"""Local survey API. Run with Python 3.9+ on the same machine as the gateway."""

import argparse
import json
import math
import sqlite3
from contextlib import closing
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import decision


ROOT = Path(__file__).resolve().parent
STATIC = {"/index.html": "text/html", "/style.css": "text/css",
          "/app.js": "text/javascript"}
MAX_POINTS = 500
MAX_BODY = 1024 * 1024


class RequestError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


def encode(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False,
                      sort_keys=True, separators=(",", ":")).encode("utf-8")


def name(value, field):
    if not (isinstance(value, str) and 1 <= len(value) <= 64
            and value.isprintable() and value == value.strip()):
        raise RequestError(f"{field} 应为 1 至 64 个可打印字符，首尾不能有空格")
    return value


def number(obj, field, maximum, positive=False):
    value = obj.get(field)
    if (type(value) not in (float, int) or not 0 <= value <= maximum
            or not math.isfinite(value) or (positive and value == 0)):
        bounds = "(0" if positive else "[0"
        raise RequestError(f"{field} 须为 {bounds}, {maximum}] 范围内的数值")
    return value


def get_config(body):
    config = body.get("config")
    limits = dict(width=10000, height=10000, target=100, depth=5000,
                  efficiency=1, rain=5000)
    if not isinstance(config, dict) or set(config) != set(limits):
        raise RequestError("请提供地块长宽、目标含水率、根层深度、效率和有效降雨量")
    for key, limit in limits.items():
        number(config, key, limit, positive=key != "rain")
    return config


def get_points(body, config=None):
    points = body.get("points")
    if not isinstance(points, list) or not 1 <= len(points) <= MAX_POINTS:
        raise RequestError(f"每次应提交 1 至 {MAX_POINTS} 个采样点")
    for point in points:
        if not isinstance(point, dict) or point.keys() - {
                "id", "x", "y", "moisture", "time", "modules"}:
            raise RequestError("采样点格式有误，扩展数据请放在 modules 中")
        number(point, "x", config["width"] if config else 10000)
        number(point, "y", config["height"] if config else 10000)
        number(point, "moisture", 100)
        if not config or "id" in point:
            name(point.get("id"), "id")
        if not config or "time" in point:
            stamp = point.get("time")
            try:
                if not isinstance(stamp, str) or "T" not in stamp:
                    raise ValueError
                if stamp.endswith("Z"):
                    stamp = stamp[:-1] + "+00:00"
                if datetime.fromisoformat(stamp).tzinfo is None:
                    raise ValueError
            except ValueError:
                raise RequestError("time 须为带时区的 ISO 时间，例如 2026-12-13T08:00:00Z")
        extras = point.get("modules", {})
        if not isinstance(extras, dict) or len(encode(extras)) > 1024:
            raise RequestError("modules 须为不超过 1024 字节的 JSON 对象")
    return points


def save_batch(db, survey, points):
    # Lock before comparing IDs so concurrent retries see the previous commit.
    with db:
        db.execute("BEGIN IMMEDIATE")
        existing = {key: json.loads(data) for key, data in db.execute(
            "SELECT point_id, data FROM samples WHERE survey=?", (survey,))}
        inserted = 0
        for point in points:
            key = point["id"]
            if key in existing:
                if existing[key] != point:
                    raise RequestError(f"采样编号 {key} 已存在且内容不同，整批未写入", 409)
                continue
            if len(existing) >= MAX_POINTS:
                raise RequestError(f"单次巡田最多 {MAX_POINTS} 个采样点，请新建巡田", 409)
            db.execute("INSERT INTO samples(survey,point_id,data) VALUES(?,?,?)",
                       (survey, key, encode(point).decode("utf-8")))
            existing[key] = point
            inserted += 1
    return {"inserted": inserted, "duplicates": len(points) - inserted}


class SurveyHandler(BaseHTTPRequestHandler):
    def respond(self, status, data, mime="application/json"):
        payload = data if isinstance(data, bytes) else encode(data)
        self.send_response(status)
        self.send_header("Content-Type", mime + "; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(payload)

    def read_body(self):
        if self.headers.get_content_type() != "application/json":
            raise RequestError("请使用 application/json", 415)
        size = int(self.headers.get("Content-Length", "0"))
        if not 0 < size <= MAX_BODY:
            raise RequestError("请求体不能为空或超过 1 MiB", 413)
        body = json.loads(self.rfile.read(size).decode("utf-8"))
        if not isinstance(body, dict):
            raise RequestError("请求体应为 JSON 对象")
        return body

    def dispatch(self):
        host = self.headers.get("Host")
        port = self.server.server_port
        suffix = "" if port == 80 else f":{port}"
        if (host not in ("localhost" + suffix, "127.0.0.1" + suffix)
                or self.headers.get("Origin", "http://" + host) != "http://" + host):
            raise RequestError("仅允许本机同源请求", 403)
        url = urlsplit(self.path)
        if self.command == "GET":
            path = "/index.html" if url.path == "/" else url.path
            if path in STATIC:
                return self.respond(200, (ROOT / path[1:]).read_bytes(), STATIC[path])
            if path == "/api/points":
                values = parse_qs(url.query, keep_blank_values=True).get("survey", [])
                survey = name(values[0] if len(values) == 1 else None, "survey")
                with closing(sqlite3.connect(self.server.db)) as db:
                    rows = db.execute("SELECT data FROM samples WHERE survey=? ORDER BY seq",
                                      (survey,))
                    return self.respond(200, {"points": [json.loads(r[0]) for r in rows]})
        elif url.path == "/api/points":
            body = self.read_body()
            survey = name(body.get("survey"), "survey")
            points = get_points(body)
            with closing(sqlite3.connect(self.server.db)) as db:
                return self.respond(200, save_batch(db, survey, points))
        elif url.path == "/api/analyze":
            body = self.read_body()
            config = get_config(body)
            return self.respond(200, decision.analyze(get_points(body, config), config))
        raise RequestError("地址或请求方法有误", 404)

    def do_GET(self):
        try:
            self.dispatch()
        except RequestError as exc:
            self.respond(exc.status, {"error": str(exc)})
        except (ValueError, RecursionError, OverflowError):
            self.respond(400, {"error": "请检查 JSON 格式、数值与采样参数"})
        except sqlite3.Error:
            self.respond(503, {"error": "数据库暂不可用，请稍后重试"})
        except FileNotFoundError:
            self.respond(404, {"error": "页面文件不存在"})

    do_POST = do_GET


def create_server(db_path, port=8000):
    with closing(sqlite3.connect(db_path)) as db:
        db.execute("""CREATE TABLE IF NOT EXISTS samples (
            seq INTEGER PRIMARY KEY, survey TEXT NOT NULL,
            point_id TEXT NOT NULL, data TEXT NOT NULL,
            UNIQUE (survey, point_id))""")
    server = ThreadingHTTPServer(("127.0.0.1", port), SurveyHandler)
    server.db = db_path
    return server


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="智墒巡田本地服务")
    parser.add_argument("--db", default=ROOT / "aqua.sqlite3")
    parser.add_argument("--port", type=int, default=8000)
    args = parser.parse_args()
    with create_server(args.db, args.port) as server:
        print(f"http://127.0.0.1:{server.server_port}/", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
