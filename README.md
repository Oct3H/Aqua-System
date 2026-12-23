# Aqua System

**智墒巡田 · Challenge Cup**
Aqua System helps a field team plan rover surveys, map soil moisture and compare sampling runs. The desktop builds include a local Python service and a simulated rover.

在同一张田地图上规划路线、查看土壤含水率、比较两次巡田结果，并生成分区灌溉建议。当前版本可使用模拟数据演示完整流程，也能导入采样记录。RDK X5 联调程序模拟运动和传感器，尚未接入真实底盘、探针或灌溉设备。

## 下载桌面版

打开 [GitHub Releases](https://github.com/Oct3H/Aqua-System/releases)，在目标版本的 **Assets** 下按系统选择 ZIP。首次发布前可在 PR 的 Actions 检查中下载试用包。

| 系统 | 文件 | 打开方式 |
| --- | --- | --- |
| macOS 13+ · Apple 芯片 | `Aqua-System-macOS-arm64.zip` | 解压后双击 Aqua System.app，也可拖至「应用程序」 |
| Windows 10 / 11 · x64 | `Aqua-System-Windows-x64.zip` | 完整解压后双击 Aqua System.exe，保留同目录运行文件 |

桌面版已内置运行环境。macOS 使用临时签名，未经 Apple 公证，Windows 尚无发行商签名。请核实来源，可对照同一版本的 `SHA256SUMS.txt` 检查下载是否完整。详见[安装、配对与构建说明](src/desktop/README.md)。

## 第一次巡田

1. 在顶部选择「试验田 01」，在「巡田总览」切换地块模型、墒情分布和缺水风险。可通过「地形导入 → 试用模拟点云」查看从点云生成的 2.5D 高程网格。
2. 进入「任务中心」，在设备选择里切换到「网页模拟」，开始巡田。可暂停、继续，并检查位置、采样点与沿途高程。
3. 进入「采样记录」查看回放，按[数据格式](docs/SURVEY_LOG.md)导入两次巡田记录进行对比。在「智能分析」和「分析报告」复核估算依据与异常分区。

基础分区计算由 [decision.py](src/decision.py) 在本机执行。需要模型解读时，可在「模型」中配置兼容的本机或云端接口。使用云端服务会发送分析摘要。模型解读与灌溉建议供实验复核，不会触发设备动作。

## 从源码运行

Python 3.11 及以上可直接运行基础网页。运行源码无需下载桌面版。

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

## 发布新版本

日常只提交源码、必要的资源和文档。安装包、构建缓存、本机数据库和配对信息不入库。向 `main` 提 PR 后，[GitHub Actions](https://github.com/Oct3H/Aqua-System/actions/workflows/checks.yml) 会运行测试，在 Mac 和 Windows 上分别构建、解压并启动应用，检查首页、HTTP 和 WebSocket。通过后可从该次运行的 **Artifacts** 下载 `aqua-mac` 和 `aqua-win` 试用包，保留 7 天。普通推送和合并不会发布正式版。

审核合并后，在干净的仓库根目录运行以下命令。首次发布以 `v1.0.0` 为例。

```sh
git switch main
git pull --ff-only origin main
git tag -a v1.0.0 -m "Aqua System 1.0.0"
git push origin v1.0.0
```

标签须指向已进入 `main` 的提交，格式为 `v主版本.次版本.修订号`。后续如 `v1.0.1`，每次使用新版本号。流水线把标签版本写入两个应用，无需手改 `package.json`。两端重新构建且全部测试通过后，自动发布两个 ZIP、`SHA256SUMS.txt` 和更新说明。无需在网页上手动创建 Release。

若构建失败，在 **Actions → Aqua desktop** 打开对应标签查看日志。临时下载错误可选择 **Re-run failed jobs**。如需改代码，修复并合并后使用新标签，保留原标签记录。

## 仓库结构

| 目录 | 内容 |
| --- | --- |
| [.github/workflows/checks.yml](.github/workflows/checks.yml) | 源码检查、桌面构建、启动测试与版本发布 |
| [src/](src/) | 网页界面、Python 接口、墒情计算、路线模拟与车端通信 |
| [src/desktop/](src/desktop/) | 桌面窗口、系统登录适配、水滴图标与跨平台构建脚本 |
| [src/tests/](src/tests/) · [src/examples/](src/examples/) | 自动化测试、模拟记录和采样模板 |
| [docs/](docs/) | 接口、算法、硬件接入与团队文档 |

开发协作请参阅 [AGENTS.md](AGENTS.md)、[路线图](docs/ROADMAP.md) 和 [变更记录](docs/CHANGELOG.md)。

[原型架构](docs/ARCHITECTURE.md) · [HTTP 接口](docs/API.md) · [决策算法](docs/AI_DESIGN.md) · [硬件计划](docs/hardware.md) · [RDK X5 无线联调](docs/RDK_X5.md)
