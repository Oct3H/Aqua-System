"""Local survey API. Run with Python 3.11+ on the same machine as the gateway."""

import argparse
import json
import math
import sqlite3
import time
from contextlib import closing, ExitStack
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from itertools import chain, groupby
from pathlib import Path
from socketserver import TCPServer
from threading import Lock
from urllib.parse import parse_qs, urlsplit

import decision
import model_hub
import replay


ROOT = Path(__file__).resolve().parent
STATIC = {"/index.html": "text/html", "/style.css": "text/css",
          "/app.js": "text/javascript", "/survey.js": "text/javascript",
          "/field.webp": "image/webp"}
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


SURVEY_KEYS = ("simulated", "field_id", "depth_mm", "calibration_id")


def survey_metadata(points):
    # Older manual readings need not specify the field, depth or calibration.
    metadata = dict.fromkeys(SURVEY_KEYS)
    for point in points:
        try:
            values = replay.batch_key(point)
        except ValueError as exc:
            raise RequestError(str(exc)) from exc
        for key, value in zip(SURVEY_KEYS, values):
            if value is None:
                continue
            if metadata[key] is not None and metadata[key] != value:
                reason = ("模拟与实测须分批" if key == "simulated"
                          else f"同一批次的 {key} 必须一致")
                raise RequestError(reason + "，整批未写入", 409)
            metadata[key] = value
    return metadata


def list_surveys(db):
    # Read at most one batch of raw points at a time. Keep original time zones.
    rows = db.execute("SELECT survey, data FROM samples ORDER BY survey")
    surveys = []
    for survey, group in groupby(rows, key=lambda row: row[0]):
        points = [json.loads(data) for _, data in group]
        points.sort(key=lambda p: datetime.fromisoformat(p["time"]))
        try:
            metadata = survey_metadata(points)
        except RequestError:
            # Legacy records can predate the batch checks. Never infer a source.
            metadata = dict.fromkeys(SURVEY_KEYS)
            metadata["mixed"] = True
        surveys.append(dict(survey=survey, count=len(points), start=points[0]["time"],
                            end=points[-1]["time"], **metadata))
    surveys.sort(key=lambda s: datetime.fromisoformat(s["end"]), reverse=True)
    return surveys


def save_batch(db, survey, points):
    # Lock before comparing IDs so concurrent retries see the previous commit.
    with db:
        db.execute("BEGIN IMMEDIATE")
        existing = {key: json.loads(data) for key, data in db.execute(
            "SELECT point_id, data FROM samples WHERE survey=?", (survey,))}
        survey_metadata(chain(existing.values(), points))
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
        self.send_header("Content-Type", mime if mime == "image/webp" else mime + "; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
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
        if url.path == "/api/rdk":
            rdk = self.server.rdk
            if self.command == "POST":
                if self.headers.get("Origin") != "http://" + host:
                    raise RequestError("仅允许本机页面操作设备", 403)
                body = self.read_body()
                if body not in ({"action": "connect"}, {"action": "disconnect"}, {"action": "forget"}):
                    raise RequestError("只支持连接、断开和忘记密码。")
                if rdk is None:
                    raise RequestError("本机服务尚未启用无线联调。", 409)
                if body["action"] == "connect":
                    rdk.connect()
                elif body["action"] == "forget":
                    from rdk_connect import ConnectError
                    try:
                        rdk.forget()
                    except ConnectError as exc:
                        raise RequestError(str(exc), 409) from exc
                else:
                    rdk.disconnect()
            return self.respond(200, rdk.status() if rdk else {"enabled": False})
        if self.command == "GET":
            path = "/index.html" if url.path == "/" else url.path
            if path in STATIC:
                return self.respond(200, (ROOT / path[1:]).read_bytes(), STATIC[path])
            if path == "/api/rover":
                link = self.server.rover
                info = {"port": link.port if link else None}
                if link and link.rdk_port:
                    info["rdkPort"] = link.rdk_port
                return self.respond(200, info)
            if path == "/api/model":
                return self.respond(200, model_hub.public(self.server.model))
            if path == "/api/surveys":
                with closing(sqlite3.connect(self.server.db)) as db:
                    return self.respond(200, {"surveys": list_surveys(db)})
            if path == "/api/points":
                values = parse_qs(url.query, keep_blank_values=True).get("survey", [])
                survey = name(values[0] if len(values) == 1 else None, "survey")
                with closing(sqlite3.connect(self.server.db)) as db:
                    rows = db.execute("SELECT data FROM samples WHERE survey=? ORDER BY seq",
                                      (survey,))
                    return self.respond(200, {"points": [json.loads(r[0]) for r in rows]})
        elif url.path == "/api/rover":
            if self.server.rover is None:
                raise RequestError("请先启用本机模拟车通信服务", 503)
            from rover_link import LinkError
            try:
                reply = self.server.rover.command(self.read_body())
            except LinkError as exc:
                raise RequestError(str(exc), exc.status) from exc
            return self.respond(200, reply)
        elif url.path == "/api/replay/preview":
            body = self.read_body()
            fmt, text = body.get("format"), body.get("text")
            if fmt not in ("json", "csv") or not isinstance(text, str):
                raise RequestError("请提交 csv 或 json 格式的日志文本")
            try:
                batch = replay.parse_log(text.encode("utf-8"), "." + fmt)
            except ValueError as exc:
                raise RequestError(str(exc)) from exc
            return self.respond(200, batch)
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
        elif url.path == "/api/model":
            body = self.read_body()
            with self.server.model_lock:
                current = self.server.model
                if body.get("clear") is True:
                    model_hub.check_revision(current, body)
                    settings = None
                else:
                    settings = model_hub.configure(current, body)
                self.server.model = settings
            return self.respond(200, model_hub.public(settings))
        elif url.path == "/api/model/test":
            settings = model_hub.configure(self.server.model, self.read_body())
            start = time.monotonic()
            model_hub.chat(settings, "Reply with only OK.")
            return self.respond(200, {"ms": round((time.monotonic() - start) * 1000)})
        elif url.path == "/api/explain":
            body = self.read_body()
            settings = self.server.model
            if not settings:
                raise RequestError("请先在 Model Hub 配置模型。", 409)
            model_hub.check_revision(settings, body)
            config = get_config(body)
            points = get_points(body, config)
            mask, simulated = model_hub.validate_field(body, points, config)
            result = decision.analyze(points, config)
            return self.respond(200, model_hub.explain(settings, result, config, mask, simulated))
        raise RequestError("地址或请求方法有误", 404)

    def do_GET(self):
        try:
            self.dispatch()
        except (RequestError, model_hub.ModelError) as exc:
            self.respond(exc.status, {"error": str(exc)})
        except (ValueError, RecursionError, OverflowError):
            self.respond(400, {"error": "请检查 JSON 格式、数值与采样参数"})
        except sqlite3.Error:
            self.respond(503, {"error": "数据库暂不可用，请稍后重试"})
        except FileNotFoundError:
            self.respond(404, {"error": "页面文件不存在"})

    do_POST = do_GET


class LoopbackHTTPServer(ThreadingHTTPServer):
    def server_bind(self):
        # HTTPServer resolves the host name, which can stall startup on offline Wi-Fi.
        TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address


def create_server(db_path, port=8000):
    with closing(sqlite3.connect(db_path)) as db:
        db.execute("""CREATE TABLE IF NOT EXISTS samples (
            seq INTEGER PRIMARY KEY, survey TEXT NOT NULL,
            point_id TEXT NOT NULL, data TEXT NOT NULL,
            UNIQUE (survey, point_id))""")
    server = LoopbackHTTPServer(("127.0.0.1", port), SurveyHandler)
    server.db = db_path
    server.rover = None
    server.rdk = None
    server.model = None
    server.model_lock = Lock()
    return server


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="智墒巡田本地服务")
    parser.add_argument("--db", default=ROOT / "aqua.sqlite3")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--rover-port", type=int, help="启用本机模拟车 WebSocket，例如 8765")
    parser.add_argument("--rdk-port", type=int, help="RDK X5 联调，连接本机 SSH 转发端口，替代 SIM-01")
    args = parser.parse_args()
    if args.rdk_port is not None:
        if args.rover_port is None:
            args.rover_port = 8765
        if not 1 <= args.rdk_port <= 65535 or args.rdk_port in (args.port, args.rover_port):
            parser.error("请为 SSH 本地转发指定独立的有效端口。")
    with create_server(args.db, args.port) as server, ExitStack() as stack:
        if args.rover_port is not None:
            try:
                from rover_link import RoverLink
            except ModuleNotFoundError as exc:
                if exc.name != "websockets":
                    raise
                parser.error("请先在虚拟环境安装 requirements-rover.txt，或省略 --rover-port 使用网页模拟。")
            server.rover = stack.enter_context(RoverLink(server.server_port, args.rover_port, args.rdk_port))
            if args.rdk_port:
                from rdk_connect import Connection
                server.rdk = Connection(server.rover)
                stack.callback(server.rdk.close)
                print("RDK X5 · 在设置中连接小车 · 运动和传感器均为模拟", flush=True)
            else:
                print(f"模拟车通道 ws://127.0.0.1:{server.rover.port}/device", flush=True)
        print(f"http://127.0.0.1:{server.server_port}/", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
