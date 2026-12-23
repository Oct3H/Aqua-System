# Aqua System

**智墒巡田 · Challenge Cup**
Aqua System helps a field team plan rover surveys, map soil moisture and compare sampling runs. The desktop builds include a local Python service and a simulated rover.

在同一张田地图上规划路线、查看土壤含水率、比较两次巡田结果，并生成分区灌溉建议。当前版本可使用模拟数据演示完整流程，也能导入采样记录。RDK X5 联调程序模拟运动和传感器，尚未接入真实底盘、探针或灌溉设备。

## 桌面版 · 1.0.0

| 系统 | 下载 | 打开方式 |
| --- | --- | --- |
| macOS 13+ · Apple 芯片 | [Aqua System.app · 133 MiB](apps/Aqua-System-macOS-arm64.zip) | 解压后双击应用，也可拖至「应用程序」 |
| Windows 10 / 11 · x64 | [Aqua System.exe · 170 MiB](apps/Aqua-System-Windows-x64.zip) | 完整解压，打开 Aqua System 文件夹并双击 exe，保留旁边的运行文件 |

点击对应链接后，在 GitHub 文件页选择 **Download raw file**。两个 ZIP 使用 Git LFS 存放。[核对 SHA-256](apps/SHA256SUMS.txt) · [安装、配对与构建说明](src/desktop/README.md)

桌面版内置运行环境。macOS 版已在 Apple 芯片 Mac 上试运行，采用本地临时签名，未公证。Windows 包已检查文件完整性与程序资源，仍待 Windows 实机验收，尚未进行发行商签名。

## 第一次巡田

1. 在顶部选择「试验田 01」，在「巡田总览」切换地块模型、墒情分布和缺水风险。可通过「地形导入 → 试用模拟点云」查看从点云生成的 2.5D 高程网格。
2. 进入「任务中心」，在设备选择里切换到「网页模拟」，开始巡田。可暂停、继续，并检查位置、采样点与沿途高程。
3. 进入「采样记录」查看回放，按[数据格式](docs/SURVEY_LOG.md)导入两次巡田记录进行对比。在「智能分析」和「分析报告」复核估算依据与异常分区。

基础分区计算由 [decision.py](src/decision.py) 在本机执行。需要模型解读时，可在「模型」中配置兼容的本机或云端接口。使用云端服务会发送分析摘要。模型解读与灌溉建议供实验复核，不会触发设备动作。

## 从源码运行

Python 3.11 及以上可直接运行基础网页。仓库中的桌面压缩包与源码运行相互独立。

```sh
cd src
python3 server.py
```

打开 [本机平台](http://127.0.0.1:8000/)。Windows 可将 `python3` 换成 `py -3`。使用外部模拟器或 RDK X5 前，请按[通信说明](docs/ROVER.md)准备项目虚拟环境。桌面端与浏览器分别保存田地和任务。

在 `src/` 下运行完整测试（macOS / Linux，Node.js 22）。

```sh
python3 -m venv ../.aqua-venv
../.aqua-venv/bin/python -m pip install -r requirements-rover.txt
../.aqua-venv/bin/python -B -m unittest discover -s tests -v
node --check app.js
node --check desktop/main.cjs
node --test tests/test_*.cjs
```

## 仓库结构

| 目录 | 内容 |
| --- | --- |
| [apps/](apps/) | 两个平台的桌面发行包和校验值 |
| [src/](src/) | 网页界面、Python 接口、墒情计算、路线模拟与车端通信 |
| [src/desktop/](src/desktop/) | 桌面窗口、系统登录适配、水滴图标与跨平台构建脚本 |
| [src/tests/](src/tests/) · [src/examples/](src/examples/) | 自动化测试、模拟记录和采样模板 |
| [docs/](docs/) | 接口、算法、硬件接入与团队文档 |

开发协作请参阅 [AGENTS.md](AGENTS.md)、[路线图](docs/ROADMAP.md) 和 [变更记录](docs/CHANGELOG.md)。

[原型架构](docs/ARCHITECTURE.md) · [HTTP 接口](docs/API.md) · [决策算法](docs/AI_DESIGN.md) · [硬件计划](docs/hardware.md) · [RDK X5 无线联调](docs/RDK_X5.md)
