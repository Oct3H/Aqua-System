# Aqua System 桌面版

## 开始使用

从 [GitHub Releases](https://github.com/Oct3H/Aqua-System/releases) 下载对应的 ZIP。macOS 可使用 `shasum -a 256 Aqua-System-macOS-arm64.zip`，Windows PowerShell 可使用 `Get-FileHash .\Aqua-System-Windows-x64.zip -Algorithm SHA256`，将结果与同版 `SHA256SUMS.txt` 中对应文件的值比对。

| 系统 | 启动方式 |
| --- | --- |
| macOS 13 及以上，Apple 芯片 | 双击 Aqua System.app。也可以先将应用拖到「应用程序」文件夹。 |
| Windows 10 / 11，x64 | 将 Aqua-System-Windows-x64.zip 完整解压，打开 Aqua System 文件夹，双击 Aqua System.exe。请保留旁边的 resources、DLL 等文件。可以给 exe 创建快捷方式。 |

不需要另装浏览器、Python 或 Node。应用会启动本机服务，关闭窗口时一起退出。首次打开可能需要等待数秒。若本机端口 47831 已被占用，应用会提示启动失败。网页版的 8000 端口可以继续独立使用。

本地试用版使用 macOS 临时签名，未做 Apple 公证，Windows 版没有发行商签名。分发给他人前建议正式签名。在其他设备上，系统可能提示无法验证开发者。请核实文件来源，不要关闭系统安全防护。

## 验收一遍

1. 打开首页，切换田地和地块视角。在「地形导入」点「试用模拟点云」，检查点云、高程、地块三种预览。只想预览时直接关闭。
2. 进入「任务中心」，在设备选择里切换到「网页模拟」，开始巡田，再暂停和继续。只使用模拟数据时无需连接小车。
3. 查看「智能分析」「采样记录」「分析报告」。Model Hub 支持原有云端或本机模型接口。模型与 API Key 沿用会话级配置，退出应用后需重新配置。
4. 关闭应用并重新打开，确认桌面版的田地与进度保留。检查文件导入与报表导出。Windows 还需在目标电脑确认窗口启动、系统登录框、记住及忘记密码。

## 小车配对

在新电脑上选择「文件 → 导入小车配对文件」。Mac 用 ⇧⌘O，Windows 可按 Alt 显示菜单或直接按 Ctrl+Shift+O。选择硬件组确认过的 JSON 文件，只允许包含 host、user、fingerprint。以下字段值需要换成实际信息。

```json
{"host":"小车无线 IPv4 地址","user":"板端用户名","fingerprint":"SHA256:完整的 ED25519 主机指纹"}
```

连接小车 Wi-Fi 后进入「设置 → 巡田设备 → 连接小车」。对照交接信息核对提示。密码只填在系统登录框中，按需勾选保存。macOS 使用钥匙串，Windows 使用凭据管理器。更换设备前，可先对当前配对使用「忘记密码」。若 Windows 设备仅允许 SSH 密钥登录，请使用「手动部署与连接 RDK X5」的备用隧道。详细的板端联调协议见[联调说明](../../docs/RDK_X5.md)。

当前仍为模拟运动和传感器，不驱动真实底盘。配对文件、个人数据库和密码不随安装包分发。

## 数据和升级

- macOS 数据目录为 `~/Library/Application Support/Aqua System/`。Windows 为 `%APPDATA%\Aqua System\`。
- 桌面应用和网页各自保存本机数据，旧浏览器的田地、任务等本地存储不会自动导入。更换应用版本前先退出，备份整个桌面数据目录。更新应用时保留该目录。
- 两个压缩包可分别交付给对应平台。共享时无需发送整个开发目录。

## 开发者构建

日常发布只需[推送版本标签](../../README.md#发布新版本)。以下命令用于本地调试。

在 Apple 芯片 Mac 上，使用 Python 3.13、Node.js 22 或更新版本及 Xcode Command Line Tools。从仓库的 `src/` 目录运行以下命令。请使用新输出目录，已下载的构建缓存可复用。

```sh
python3 -B desktop/build.py --cache ../aqua-build/cache --out ../aqua-build/release-1
```

命令按 desktop/runtime-lock.json 中的官方发布地址下载并验证 SHA-256。可加 `--target mac` 或 `--target win`。在 Windows x64 上使用 `python` 和 `--target win`。默认采用 desktop/package.json 的版本，传入 `--version 1.2.3` 只修改成品版本。构建产物包括 mac/Aqua System.app、Windows 文件夹和两份 ZIP。网页源码更新后，需重新构建。若水滴 logo 变更，在 desktop 目录运行 `swift build_icons.swift` 更新图标。

在装有 requirements-rover.txt 依赖的项目虚拟环境中运行 `python -B -m unittest discover -s tests -v`。这些测试使用本机回环、模拟传输和模拟凭据，不接触实体设备。

## 组成与来源

界面沿用原项目的 HTML、CSS、JavaScript 和 SVG 标志。Electron 45.8.2（MIT）提供独立窗口，内置 Astral python-build-standalone 提供的 CPython 3.13.18（PSF）。Python 服务仅绑定回环地址，桌面 HTTP 与 WebSocket 请求使用每次启动生成的会话标记。应用不开放 Node 给网页，也不加载外部站点。

Windows SSH 采用 Paramiko 5.1.0（LGPL-2.1），以原 Python 包形式保留于 resources/python/Lib/site-packages，允许独立替换。Mac 使用系统 OpenSSH、Swift 与 Security.framework。两端使用 websockets（BSD-3-Clause）。Electron 及 Chromium 许可在 Resources 或 resources 中，Windows 版在 exe 旁。Python 和附加包的许可随运行时及各自的 dist-info 一并保留。resedit 与 pe-library（MIT）仅用于构建 Windows 资源。
