"""Validate a local survey log and optionally replay it as one atomic API batch."""

import argparse
import csv
import json
from datetime import datetime
from http.client import HTTPConnection, HTTPException
from io import StringIO
from pathlib import Path


COLUMNS = {"survey", "id", "time", "x", "y", "moisture", "simulated"}
OPTIONAL = {"field_id", "depth_mm", "calibration_id", "device_id", "temperature"}


def batch_key(point):
    """A survey must keep its source, coordinate frame, probe depth and calibration."""
    from server import RequestError, name

    modules = point.get("modules", {})
    simulated = modules.get("simulated", False)
    if not isinstance(simulated, bool):
        raise ValueError("simulated 只能填 true 或 false")
    for key in ("field_id", "calibration_id"):
        if key in modules:
            try:
                name(modules[key], key)
            except RequestError as exc:
                raise ValueError(str(exc)) from exc
    depth = modules.get("depth_mm")
    if "depth_mm" in modules and not (type(depth) in (float, int) and 0 < depth < float("inf")):
        raise ValueError("depth_mm 应为正数，单位毫米")
    return simulated, modules.get("field_id"), depth, modules.get("calibration_id")


def _read_csv(text):
    from server import MAX_POINTS

    reader = csv.DictReader(StringIO(text, newline=""), strict=True)
    fields = reader.fieldnames or []
    if (not COLUMNS.issubset(fields) or set(fields) - COLUMNS - OPTIONAL
            or len(set(fields)) != len(fields)):
        raise ValueError("请检查 CSV 表头。必填 survey,id,time,x,y,moisture,simulated，不能重复或含未知列")
    survey = None
    points = []
    for row in reader:
        if len(points) >= MAX_POINTS:
            raise ValueError(f"一轮巡田最多 {MAX_POINTS} 条读数")
        if None in row or None in row.values():
            raise ValueError(f"第 {reader.line_num} 行列数与表头不同")
        if survey is None:
            survey = row["survey"]
        if row["survey"] != survey:
            raise ValueError("请将不同 survey 拆成独立文件")
        if row["simulated"] not in ("true", "false"):
            raise ValueError(f"第 {reader.line_num} 行 simulated 只能填 true 或 false")
        extras = {key: row[key] for key in OPTIONAL if row.get(key)}
        extras["simulated"] = row["simulated"] == "true"
        try:
            for key in ("depth_mm", "temperature"):
                if key in extras:
                    extras[key] = float(extras[key])
            points.append(dict(id=row["id"], time=row["time"], x=float(row["x"]),
                               y=float(row["y"]), moisture=float(row["moisture"]), modules=extras))
        except ValueError as exc:
            raise ValueError(f"第 {reader.line_num} 行存在空白或无效数值，请核对原始读数") from exc
    return {"survey": survey, "points": points}


def parse_log(data: bytes, suffix: str) -> dict:
    """Return unique records sorted by actual sampling time, preserving the original fields."""
    from server import MAX_BODY, RequestError, encode, get_points, name

    if len(data) > MAX_BODY:
        raise ValueError("采样文件不能超过 1 MiB")
    try:
        text = data.decode("utf-8-sig")
        if suffix.lower() == ".csv":
            body = _read_csv(text)
        elif suffix.lower() == ".json":
            body = json.loads(text)
        else:
            raise ValueError("请选择 .csv 或 .json 采样文件")
        if not isinstance(body, dict) or set(body) != {"survey", "points"}:
            raise ValueError("采样日志须包含 survey 和 points 两个字段")
        survey = name(body["survey"], "survey")
        points = get_points(body)
        if len({batch_key(point) for point in points}) != 1:
            raise ValueError("请按模拟或实测、地块、探针插深和标定版本分别建批次")
        unique = {}
        for point in points:
            if unique.setdefault(point["id"], point) != point:
                raise ValueError(f"采样编号 {point['id']} 重复且内容不同，请核对原始记录")
        ordered = sorted(unique.values(), key=lambda point: datetime.fromisoformat(point["time"]))
        batch = {"survey": survey, "points": ordered}
        if len(encode(batch)) > MAX_BODY:
            raise ValueError("转换后的采样批次不能超过 1 MiB")
        return batch
    except RequestError as exc:
        raise ValueError(str(exc)) from exc
    except (UnicodeError, csv.Error, json.JSONDecodeError, RecursionError, OverflowError) as exc:
        raise ValueError("请检查文件格式、UTF-8 编码和采样字段") from exc


def send(batch, port):
    from server import encode

    if not 1 <= port <= 65535:
        raise ValueError("端口须在 1 到 65535 之间")
    conn = HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        conn.request("POST", "/api/points", encode(batch), {"Content-Type": "application/json"})
        response = conn.getresponse()
        result = json.load(response)
        if response.status != 200:
            raise ValueError(f"HTTP {response.status}，{result.get('error', '写入失败')}")
        return result
    finally:
        conn.close()


def main(argv=None):
    from server import MAX_BODY

    parser = argparse.ArgumentParser(description="按采样时间回放一批日志，默认只在本机校验")
    parser.add_argument("file", type=Path, help="UTF-8 CSV 或 JSON 采样日志")
    parser.add_argument("--send", action="store_true", help="通过本机 /api/points 写入整批记录")
    parser.add_argument("--port", type=int, default=8000, help="本机服务端口，默认 8000")
    args = parser.parse_args(argv)
    try:
        with args.file.open("rb") as stream:
            batch = parse_log(stream.read(MAX_BODY + 1), args.file.suffix)
        points = batch["points"]
        source = "模拟" if batch_key(points[0])[0] else "实测"
        print(f"{batch['survey']} · {source} · {len(points)} 条 · {points[0]['time']} 至 {points[-1]['time']}")
        if args.send:
            result = send(batch, args.port)
            print(f"新增 {result['inserted']} 条，跳过重复 {result['duplicates']} 条")
        else:
            print("仅校验，未写入。确认后加 --send 回放。")
    except (OSError, HTTPException, ValueError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
