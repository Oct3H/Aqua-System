"""Session-only Chat Completions client for the local survey dashboard."""

import json
import math
import re
import secrets
from http.client import HTTPConnection, HTTPSConnection, HTTPException
from urllib.parse import urlsplit

CLOUD_BASES = {"https://api.openai.com/v1", "https://api.deepseek.com",
               "https://dashscope.aliyuncs.com/compatible-mode/v1"}
QWEN = (r"https://[a-zA-Z0-9-]{1,63}\.(cn-beijing|ap-southeast-1|ap-northeast-1|"
        r"us-east-1|cn-hongkong)\.maas\.aliyuncs\.com/compatible-mode/v1")
LOCAL = r"http://(?:localhost|127\.0\.0\.1):([0-9]{1,5})/v1"


class ModelError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


def public(settings):
    if not settings:
        return {"revision": ""}
    return dict(base=settings["base"], model=settings["model"],
                revision=settings["revision"], hasKey=bool(settings["key"]))


def check_revision(current, body):
    if body.get("revision") != public(current)["revision"]:
        raise ModelError("模型配置已变化，请重新打开 Model Hub 核对后再试。", 409)


def configure(current, body):
    check_revision(current, body)
    base, model = body.get("base"), body.get("model")
    if not isinstance(base, str) or len(base) > 200:
        raise ModelError("请填写服务地址。")
    base = base.rstrip("/")
    local = re.fullmatch(LOCAL, base)
    if local:
        if not 1 <= int(local[1]) <= 65535:
            raise ModelError("请检查本机端口。")
    elif base not in CLOUD_BASES and not re.fullmatch(QWEN, base):
        raise ModelError("请选择支持的云端地址或本机 http://127.0.0.1:端口/v1。")
    if (not isinstance(model, str) or not 1 <= len(model) <= 160
            or not model.isprintable() or model != model.strip()):
        raise ModelError("请填写服务中可用的模型 ID。")
    # Never carry a credential to another service, including a different local port.
    key = body.get("key", current["key"] if current and current["base"] == base else "")
    if not isinstance(key, str) or not re.fullmatch(r"[!-~]{0,2048}", key):
        raise ModelError("请检查 API Key，不能包含空格或换行。")
    if not local and not key:
        raise ModelError("云端服务需要 API Key。")
    return dict(base=base, model=model, key=key, revision=secrets.token_hex(12))


def chat(settings, prompt):
    # Only validated origins. http.client never follows a redirect with our credential.
    url = urlsplit(settings["base"])
    client = HTTPSConnection if url.scheme == "https" else HTTPConnection
    conn = client(url.hostname, url.port, timeout=90)
    headers = {"Content-Type": "application/json"}
    if settings["key"]:
        headers["Authorization"] = "Bearer " + settings["key"]
    body = dict(model=settings["model"], stream=False,
                messages=[dict(role="user", content=prompt)])
    try:
        conn.request("POST", url.path + "/chat/completions", json.dumps(body).encode(), headers)
        response = conn.getresponse()
        if response.status != 200:
            reason = {401: "密钥无效", 403: "无访问权限", 404: "地址或模型不存在",
                      429: "请求过多或额度不足"}.get(response.status, "请检查服务、模型 ID 和协议")
            raise ModelError(f"模型服务返回 {response.status}，{reason}。", 502)
        raw = response.read(1024 * 1024 + 1)
        if len(raw) > 1024 * 1024:
            raise ModelError("模型响应过长。", 502)
        text = json.loads(raw)["choices"][0]["message"]["content"]
        if not isinstance(text, str) or not text.strip():
            raise ModelError("模型未返回文字，请检查模型类型。", 502)
        if settings["key"] and settings["key"] in text:
            raise ModelError("响应含敏感信息，已拦截。", 502)
        return text.strip()
    except TimeoutError:
        raise ModelError("模型响应超时，请确认模型已加载。", 504)
    except (OSError, HTTPException):
        raise ModelError("无法连接模型，请检查服务地址、端口及网络。", 502)
    except (ValueError, TypeError, KeyError, IndexError, RecursionError):
        raise ModelError("响应格式异常，请使用兼容 Chat Completions 的模型。", 502)
    finally:
        conn.close()


def validate_field(body, points, config):
    mask = body.get("mask", [True] * 96)
    if not isinstance(mask, list) or len(mask) != 96 or any(type(v) is not bool for v in mask):
        raise ModelError("请提供 96 个分区的地块边界。")
    for point in points:
        # Match the editor: an edge belongs to either adjacent occupied cell.
        u, v = point["x"] / config["width"] * 12, point["y"] / config["height"] * 8
        if not any(0 <= x < 12 and 0 <= y < 8 and mask[y * 12 + x]
                   for x in (math.floor(u), math.ceil(u) - 1)
                   for y in (math.floor(v), math.ceil(v) - 1)):
            raise ModelError("该任务含田外测点，请检查地块边界。")
    flags = [p.get("modules", {}).get("simulated") for p in points]
    tagged = sum(flag is True for flag in flags)
    simulated = body.get("simulated", bool(tagged))
    if (type(simulated) is not bool or 0 < tagged < len(points)
            or any(flag is not None and flag is not simulated for flag in flags)):
        raise ModelError("模拟数据与实测数据请分批解读。")
    return mask, simulated


def explain(settings, analysis, config, mask, simulated):
    # Only numeric summaries and generated zone IDs leave the local service.
    cells = [(i, c) for i, c in enumerate(analysis["cells"]) if mask[i]]
    known = [(i, c) for i, c in cells if c["mm"] is not None]
    if not known:
        raise ModelError("没有可估算的田内分区，请先补充采样。")
    priority = sorted(known, key=lambda pair: pair[1]["moisture"])[:5]
    volume = math.fsum(c["liters"] for _, c in known) / 1000
    summary = {
        "数据": "模拟" if simulated else "本机任务",
        "独立采样位置数": analysis["sites"], "田内格数": len(cells),
        "待补测格数": len(cells) - len(known),
        "高风险格数": sum(c["risk"] == "high" for _, c in known),
        "目标含水率%": config["target"], "有效降雨mm": config["rain"],
        "可估算区建议水量m³": "＜0.1" if 0 < volume < 0.1 else math.floor(volume * 10 + 0.5) / 10,
        "最干分区及估计含水率%": {f"{chr(65+i//12)}{i%12+1}": round(c["moisture"], 1)
                            for i, c in priority},
    }
    prompt = ("你是巡田报告助手。仅依据下列空间估算摘要，用简短中文纯文本分三段说明现状、优先复核和补测建议。"
              "区分模拟和实测、估算和观测。高风险指低于目标至少5个百分点。"
              "水量仅使用摘要中的立方米数值。缺测不算零。不要编造原因、预测或新数值，不给出设备控制指令，建议需人工复核。\n"
              + json.dumps(summary, ensure_ascii=False))
    return {"text": chat(settings, prompt)}
