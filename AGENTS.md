# 智墒巡田 · 多人开发约定

所有开发者与编程助手共用本文件。工具没有自动加载时，请将下方启动提示发给它。

> 先读 AGENTS.md、docs/ROADMAP.md、docs/ARCHITECTURE.md 和关联 Issue。核对任务负责人、分支、工作目录和允许修改的文件。只完成分配给你的任务。遵循 docs/API.md，先写回归测试，再实现和验证。报告改动、测试结果、未验证项与交接步骤。未经授权不发布或合并。

## 领取和隔离

1. 在 Issues 搜索任务代号及相关 PR。一个任务一个负责人，记录所用 Agent、改动路径、验收条件及依赖。如果两个 Agent 共用同一个 GitHub 身份，在 Issue 中显式区分工作目录和任务代号。发现占用冲突先协调。
2. 两台电脑分别克隆。同机多个 Agent 各用独立 worktree。例子从仓库根目录运行，任务名按实际替换。

```sh
git status --short --branch
git fetch origin
git worktree add -b feat/S01-replay ../aqua-S01 origin/main
git worktree add -b feat/U01-details ../aqua-U01 origin/main
git worktree list
```

3. 分别在新目录启动助手，同机服务使用不同端口与数据库。无法访问远端时只做已分配的本地工作，交接时说明尚未同步。不得覆盖其他人的未提交改动。
4. 在 `src/` 下，前端负责 index.html、style.css、app.js。数据端负责 server.py、tests/test_server.py。算法端负责 decision.py、tests/test_decision.py。协调人整合共享文档及 CI。跨模块改字段先在 Issue 明确单位、兼容方式和双方测试样例。

## 提交前

- 在 `src/` 下运行 `python -m unittest discover -s tests -v`、`node --check app.js` 和 `git diff --check`。界面改动手测模拟任务、空任务、实际录入与手机宽度。禁止提交本地数据库、令牌、未脱敏定位或未经许可的硬件资料。
- 模拟和实测严格分批。缺测不能填 0。只生成复核建议，不直接控制底盘、探针或水泵。
- 仅暂存本任务文件。授权后推送任务分支并向 main 提 PR，注明关联 Issue、测试及影响，等待检查和同伴复核。禁止强推共享分支。交接时写明分支、提交、已完成和剩余工作。
