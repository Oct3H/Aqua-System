# Aqua System · 巡田设备联调

在 Mac 上双击「启动 Aqua System.command」，进入「设置 → 巡田设备 → 连接小车」。请看 [RDK X5 一键连接与备用手动步骤](RDK_X5.md)。启用 `--rdk-port 18765` 后，服务通过本机 SSH 转发连接板端，停用本地 `/device` 入口。网页指令和监控接口保持不变。以下步骤用于本机 SIM-01。

本机演示共用一辆 SIM-01。Python 模拟器独立维护位置、采样和绕行状态。网页只负责生成初始路线、下发任务、显示回传数据和调用分析服务。只运行 `python3 server.py` 时，网页保留原来的离线演练方式。

## 启动和体验

使用 Python 3.11 或更高版本。在 `src/` 目录打开两个终端。下列命令适用于 macOS 和 Linux。已准备好虚拟环境时可以跳过前两行。

```sh
python3 -m venv ../.aqua-venv
../.aqua-venv/bin/python -m pip install -r requirements-rover.txt
../.aqua-venv/bin/python server.py --port 8000 --rover-port 8765
```

第二个终端独立运行模拟器。

```sh
../.aqua-venv/bin/python sim_rover.py --port 8765
```

Windows 使用 `py -3` 创建环境，后续换用 `..\.aqua-venv\Scripts\python.exe`。如果端口被占用，可改用其他空闲端口。模拟器的 `--port` 与平台的 `--rover-port` 要一致。结束演示时，在两个终端分别按 Ctrl+C。

1. 打开 [本机平台](http://127.0.0.1:8000/)，在顶部选择「试验田 01」，进入任务中心。设备标识应显示「已连接 · SIM-01」。也可从「设置 → 巡田设备」检查连接或选择网页模拟。
2. 点「下发任务」。观察坐标、含水率、土温、电量和采样数。巡田速度可以在右下角调整。点「暂停」，读数和位姿应冻结。点「继续」恢复。
3. 保持前方还有非采样格，点「模拟障碍」。红色叉号标出新障碍，橙线表示已走路段，剩余白色虚线随改道结果更新。任务可以在暂停状态下重规划。
4. 「任务记录」展示已完成的停车采样。可导出任务 JSON，或选「用本次采样查看分析与报告」。实时传感器值只用于观察，停车采样完成后才计入分析。模拟器不调用写入实测数据的接口。
5. 同一辆车一次执行一个任务。切田或离开任务中心会请求暂停。回到原任务可继续，也可以先结束任务再给另一块田下发。再次下发同一任务会从头开始并更新其联机记录，需要保留旧记录请先导出或新建任务。

## 接口与数据流

| 接口 | 用途 |
| --- | --- |
| `GET /api/rover` | 查询 WebSocket 端口 `port`。未启用时返回 null。无线联调模式额外返回 SSH 本地端口 `rdkPort`。 |
| `POST /api/rover` | 同源 HTTP 发送 JSON 指令。平台添加唯一的 `requestId` 并转交模拟车，车端确认后才返回成功。 |
| `ws://127.0.0.1:8765/device` | 模拟器主动连接。接收 command 或 hold，回传 ack 和 telemetry。 |
| `ws://127.0.0.1:8765/watch` | 网页只读订阅 status 和 telemetry，按端口校验本机页面来源。 |

每条指令都带 `missionId` 和 `action`。例如 `{"missionId":"demo-01","action":"pause"}`。支持 dispatch、pause、resume、stop、speed 和 obstacle。speed 的 value 为 1、4、8、16、32 或 64。obstacle 省略 value 时由模拟器在前方选取非采样格，传入格号可测试指定格受阻。

dispatch 的 plan 包含同一 missionId、fieldId、width、height、heights、edges、path、stops 和 speed。12 × 8 个田格从左上角起，按行编号 0 至 95。heights 给出 96 个格心高程，edges 是已核对边界和静态禁行区的无向通行边。path 为原路线，stops 为必须按顺序抵达的采样格。所有距离以米计，x 向右，y 向下，z 向上。heading 从正 x 方向顺时针量起，单位为弧度。

运行中约每 100 毫秒回传一帧，空闲或暂停时约每 500 毫秒回传一次。帧包含 schema `aqua.link.v1`、deviceId、simulated、seq 和 mission。空闲时 mission 可以为空。任务包含状态、实时位姿 telemetry、传感器 sensors、采样 samples、当前路径 path、新增障碍 blocked、改道次数 revision 和原因 reason。模拟时间会随倍率加速，样本时间可能超出当前墙钟时间。

网关按连接丢弃重复或过期的序号。回执等待上限为 2 秒，超时后先确认车端实际状态。最后一个观察页面断开时网关发送 hold。模拟器检测到连接丢失会暂停，重连不会自动发车。网页保存最近的任务快照，模拟车进程退出后需要重新下发。

## 路线与实车边界

平台用 A* 生成候选路径。收到模拟障碍后，车端在剩余合法通行图上用 Dijkstra 依次接回待采样点，按相邻格心间的三维距离计价。它保留已完成的读数和已行驶路径。当前行驶段被截断、采样点被占或无路可走时进入 blocked 并停车。此时需结束任务、复核地块和路线后重新下发。

这演示的是人工注入障碍后的自动改道。尚未接入真实传感器，也没有验证车宽、坡度限制、制动距离或转弯半径。当前网关只监听本机回环地址。本机模式仅接收 SIM-01，无线联调仅接收 RDK-X5，两者都要求模拟标记。请勿将开发服务直接开放到公网。

接入实车时可复用任务和遥测字段，另做设备适配器，把车载定位和传感器协议转换成平台坐标和单位。需为实测来源、设备认证、断连处置、控制权限和急停单独设计及验收。仿真专用的加速和障碍注入不能直接用于实车。

## 回归测试

```sh
../.aqua-venv/bin/python -B -m unittest discover -s tests -v
node --check app.js
```

通信依赖为 [websockets](https://pypi.org/project/websockets/17.4/) 17.4，BSD-3-Clause。未安装通信依赖时，原有站点和纯运动测试仍可运行，WebSocket 与进程联调用例会跳过。
