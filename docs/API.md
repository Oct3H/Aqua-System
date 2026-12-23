# 智墒巡田本机接口

## 用模拟数据跑通一次巡田

在仓库的 `src/` 目录运行 `python server.py`。另开终端运行 `python`，将下面整段粘贴到 Python 交互环境。仅需标准库。示例会向独立任务 `SIM-01` 写入四条模拟观测，包含一次同点复测。

```python
import json
from urllib.request import Request, urlopen

base = "http://127.0.0.1:8000/api/"
def api(path, body=None):
    data = None if body is None else json.dumps(body).encode("utf-8")
    request = Request(base + path, data=data, headers={"Content-Type": "application/json"})
    with urlopen(request, timeout=5) as response:
        return json.load(response)

samples = [(5, 5, 15), (15, 5, 19), (15, 15, 24), (5, 5, 17)]
points = [dict(id=f"P{i}", x=x, y=y, moisture=m, time=f"2026-12-13T09:0{i}:00+08:00",
               modules={"simulated": True}) for i, (x, y, m) in enumerate(samples)]
batch = dict(survey="SIM-01", points=points)
print(api("points", batch))
print(api("points", batch))
saved = api("points?survey=SIM-01")["points"]
assert saved == points
config = dict(width=60, height=40, target=25, depth=200, efficiency=0.8, rain=0)
result = api("analyze", dict(points=saved, config=config))
assert result["sites"] == 3 and len(result["cells"]) == 96
print(result["coverage"], result["liters"])
```

首次使用空任务应看到新增 4 条，第二次全部判重。打开 [本机平台](http://127.0.0.1:8000/)，点“切换巡田任务”，输入 `SIM-01`，宽 60 m、高 40 m。路线按上传顺序展示。同点两次观测保留，模型在该位置取平均值 16%。大部分区域离测点较远，显示待补测属于预期结果。

## 采集端与平台的分工

同一台电脑上的采集程序负责读取小车数据、校准、定位、缓存和补传。服务仅监听 IPv4 回环地址，远端单片机访问自己的 `127.0.0.1` 无法连接电脑。串口、电台或无线链路的驱动和帧解析需等硬件型号、协议确定后实现。平台目前不向车辆或水泵发送命令。

每次巡田固定地块原点、轴向、探针深度和校准方式。图中原点位于左上，x 向右、y 向下。经纬度需由采集端先换算为本地米制坐标。按采样先后上传，断线时保留原始编号、时间和数据，恢复后按原顺序重试。重新测量要分配新编号。探针故障、定位无效时请在采集端记录异常并安排补测，禁止用 0 代替缺失值。

## HTTP 约定

POST 使用 UTF-8 的 `application/json`，请求体不超过 1 MiB。成功返回 HTTP 200 和 JSON。以下数值均为有限 JSON 数字。

### POST /api/points

请求体为 `{"survey":"SIM-01","points":[...]}`。任务名和点编号均为 1 至 64 个可打印字符，首尾无空格。每批 1 至 500 条，每个任务最多 500 条不同编号的记录。

| 字段 | 含义与约束 |
| --- | --- |
| id | 任务内唯一的字符串编号 |
| x、y | 本地坐标，分别为 0 至 10000 m，分析时还要落在地块内 |
| moisture | 校准后的土壤体积含水率，0 至 100，25 表示 25% |
| time | 实际采样时间，ISO 8601，含 T 和时区，例如 `2026-12-13T01:00:00Z` |
| modules | 可选 JSON 对象，紧凑序列化后最多 1024 字节。可存温度、设备编号等扩展信息，目前仅存取，不参与决策 |

返回 `{"inserted":4,"duplicates":0}`。相同任务、相同编号且内容相同的记录跳过。若同编号内容不同，整批回滚，核对原始记录后再处理。每批要么全部成功处理，要么全部不写入。

### GET /api/points?survey=SIM-01

任务名按 URL 查询参数编码。返回 `{"points":[...]}`，按首次写入顺序排列，未知任务返回空数组。服务不按时间重新排序。

### POST /api/analyze

传入示例中的 `points` 与 `config`，直接分析请求内的点，不写数据库。每批 1 至 500 条，点仅必需 x、y、moisture。配置需同时提供以下六项。

| 字段 | 单位与范围 |
| --- | --- |
| width、height | 地块宽、高，(0, 10000] m |
| target | 目标体积含水率，(0, 100] % |
| depth | 有效根层深度，(0, 5000] mm |
| efficiency | 灌溉效率，(0, 1]，网页中的 80% 对应 0.8 |
| rain | 预计有效降雨量，[0, 5000] mm |

返回 12 列 × 8 行的 `cells`，按行从左到右、从上到下排列。每格提供中心坐标 x、y，估计含水率 moisture，风险 risk，建议水深 mm、水量 liters，最近测点距离 nearest（m）及参与估计的点位数 neighbors。risk 为 high、medium、low 或 unknown。待补测格的含水率、水深和水量均为 null。

顶层 `sites` 是不同位置数，`radius` 为支持半径（m），`coverage` 为可估算格数占比（0 至 1）。`mae` 为留一位置验证的平均绝对误差（百分点），`mae_count` 是能验证的位置数，无可验证位置时 mae 为 null。顶层 `liters` 只汇总可估算区域，覆盖率为零时总量为零不能解读为全田无需灌溉。

## 存储和排错

默认数据库为 server.py 旁的 `aqua.sqlite3`，重启后保留观测。配置和分析结果不写入数据库，复现实验需另存配置。可用 `python server.py --port 8100 --db lab.sqlite3` 隔离联调数据，同步修改示例和网页端口。停服后再复制数据库备份，勿提交实测数据库。

错误响应含 `error` 字段。400 检查字段和单位，403 检查本机地址及同源限制，404 检查路径或方法，409 检查编号冲突或任务容量，413 检查请求体大小，415 检查 Content-Type，503 表示数据库暂不可用。服务没有用户鉴权，仅用于本机联调。
