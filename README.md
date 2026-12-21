<p align="center">
  <img src="plugin/assets/logo.svg" width="96" height="96" alt="anti2gemini logo" />
</p>

<h1 align="center">anti2gemini</h1>

<p align="center">
  <strong>Bridge Google Antigravity ↔ Native macOS Gemini App via MCP, Accessibility &amp; Interactive MCP App Panel</strong><br/>
  将 Antigravity 与原生 macOS 版 <code>Gemini.app</code> 桥接起来——复用个人 Gemini 订阅额度进行问答、长文总结、全历史第二大脑检索、单任务本地项目开发，以及带<strong>交互式可视化监控面板</strong>的多 Worker <strong>Gemini-Swarm</strong> 并行开发。
</p>

<p align="center">
  中文文档 | <a href="README_EN.md">English</a>
</p>

---

## 核心特性

- **模式 A — 问答、长文总结与全历史第二大脑**
  - 直接复用原生 Mac `Gemini.app` 中已登录的个人 Gemini 订阅，无需额外 API Key。
  - 支持 `file_paths` 限长流式读取本地大文件直传给 Gemini 总结（不占用 Antigravity 上下文，防 OOM，动态反引号围栏保护 Markdown）。
  - 接入 `Gemini.app` 原生全历史搜索面板，支持检索数周/数月前的对话并继续多轮追问。
- **模式 B — 单任务本地项目开发委派**
  - 自动在 `Gemini.app` 的「任务（Assign）」模式下挂载任意本地项目目录（已保存目录 1-click 秒挂，新目录自动驱动 `NSOpenPanel` 并完整备份恢复多类型剪贴板）。
  - 异步派发 + 非死锁轮询 + 默认自动同意对话内确认卡片（留痕 `auto_approved_actions`）+ 结构化提取文件产物 (`touched_files`) 与 Git Diff 验收。
- **模式 C — Gemini-Swarm 多 Worker 并行开发 + 交互式 MCP App 可视化面板（v3.1.0）**
  - Antigravity 当总控 Coordinator（几乎不耗 Antigravity Worker 额度），Mac 原生 `Gemini.app` 多对话后台并行执行开发任务。
  - **独立 `git worktree` 隔离**：写代码角色（`author`）自动分配独立 worktree 与分支；只读角色（`reader`/`reviewer`）共享主目录；非 Git 目录自动退化为共享目录。
  - **并发队列 + 低闪烁巡检**：默认最大并发 `3`（可调 `1~6`）、默认模型 `Carbon 高`（自动兼容最新客户端精简模型列表）、超出并发自动排队补位；通过解析边栏状态标志（`进行中` / `需要注意` / `准备就绪`）大幅减少窗口切换。
  - **安全合入与实时看板**：验收通过后自动 `--no-ff` 合入当前分支并清理 worktree（遇冲突立刻 `merge --abort` 绝不强覆），自动维护持久化消息板 `board.jsonl` 与 `dashboard.md`。
  - **交互式可视化监控面板（MCP App）**：内嵌于 Antigravity 右侧边栏（`aux_pane`）与左侧全局导航（`global`: **Gemini Swarm**），实时呈现各 Worker 进度、语法高亮 Git Diff、消息板时间线，并支持直接在面板内交互控制。

---

## 交互式可视化 Swarm 面板（MCP App，v3.1.0 新增）

`anti2gemini` 内置了原生 **MCP App** 可视化面板（资源 URI：`ui://anti2gemini/swarm-panel.html`），在 Antigravity 内提供两种入口：

1. **右侧辅助面板（`aux_pane`）**：调用 `gemini_swarm_panel`（`/gemini-swarm` 启动与合并时自动触发）会自动在右侧分栏弹出，也可随时从右上角 `+` 面板菜单手动打开。
2. **左侧全局边栏全屏看板（`global`）**：点击 Antigravity 左侧边栏的 **Gemini Swarm** 入口即可进入全屏多 Swarm 总控台。

### 面板核心能力
- **多 Swarm 切换与并发总览**：顶部 Swarm 切换器（Swarm Switcher）、实时并发进度条与分状态筛选标签（全部 / 运行中 / 待处理 / 已完成 / 已合入等）。
- **Worker 实时状态卡片 & 共享消息板时间线**：直观查看每个 Worker 的角色、模型、分支、状态徽章与 `board.jsonl` 实时事件时间线。
- **完整产出与语法着色 Git Diff 检查器**：点开任意 Worker 即可检视完整 Markdown 回复与语法高亮的 `git diff` 变更明细。
- **文件直达 Antigravity `fileView`**：点击变更文件列表中的任意文件路径，直接在 Antigravity 原生编辑器 `fileView` 中打开审阅。
- **面板内一键交互控制**：无需回到聊天框输入命令，直接在 UI 中执行 **Poll**（轻量轮询）、**Deep Check**（深度巡检）、**Send**（向 Worker 追发指令/评审反馈）、**Merge**（一键安全合入）、**Kill**（中止清理）以及 **Open in Gemini App**（一键唤起并定位到对应的 `Gemini.app` 对话）。
- **原生主题同步 & 零闪烁 2.5s 磁盘自刷新**：自动同步 Antigravity 亮色/暗色（Light / Dark）主题，每 ~2.5 秒通过内部 `gemini_swarm_app_state` 零闪烁读取本地持久化状态（不额外消耗模型推理额度，也不会导致 `Gemini.app` 窗口闪烁）。

> **UI 开发热更新提示**：开发调试面板前端时，可设置环境变量 `ANTI2GEMINI_SWARM_PANEL_HTML=/abs/path/to/swarm-panel.html`，MCP Server 读取 `ui://anti2gemini/swarm-panel.html` 时将实时加载指定 HTML 文件，无需重启 MCP Server。

---

## 工作原理（无私有接口逆向 / 无 Cookie 窃取）

`anti2gemini` **不打开浏览器网页，也不逆向抓包、不读取 Cookie、不注入进程内存**。它完全基于 Apple 官方的 macOS **辅助功能（Accessibility / `AXUIElement`）** API 与你本机已登录的 `/Applications/Gemini.app` 交互：

```text
Antigravity (Coordinator / Skill: gemini-bridge & gemini-swarm + MCP App Host)
  │  Stdio MCP (25 tools: 22 model-visible + 3 app-only, plus ui://anti2gemini/swarm-panel.html)
  ▼
Node.js MCP Server (mcp-server/index.mjs + lib.mjs + swarm.mjs + panel.mjs)
  │  JSON stdin/stdout + file lock + git worktree manager + ui/dist/swarm-panel.html
  ▼
Native Swift CLI (native/bin/gemini-ax, Cocoa + ApplicationServices)
  │  macOS Accessibility API (AXValue / AXPress / AXDescription)
  ▼
/Applications/Gemini.app (your signed-in macOS Gemini desktop app)
```

- **后台静默发消息**：通过 `AXValue` 直接写入提示词并 `AXPress` 触发发送，无需抢占鼠标焦点。
- **无损提取 Markdown**：直接从辅助功能树读取完整原始 Markdown 与文件卡片，不依赖截屏 OCR，日常读写不污染剪贴板。

---

## 前置要求

1. **macOS 15+**，已安装并登录原生 `/Applications/Gemini.app`。
2. **Node.js 20+** 与 **Xcode Command Line Tools**（提供 `swiftc` 与 `git`）。
3. 在 **系统设置 → 隐私与安全性 → 辅助功能** 中授予终端 / Antigravity 辅助功能权限。

---

## 快速安装

```bash
git clone https://github.com/leixyou/anti2gemini.git
cd anti2gemini

# 1. 编译原生 Swift 桥接程序、安装 MCP Server 依赖并构建可视化面板 bundle
./scripts/build.sh

# 2. 安装为全局 Antigravity 插件 (~/.gemini/config/plugins/anti2gemini)
./scripts/install-plugin.sh

# 3. 可选：运行单元测试与在线 MCP 回归测试（测试后会自动还原你原本打开的对话）
./scripts/test.sh
```

> 安装脚本会自动根据你本机的 `node` 路径和仓库目录生成 `~/.gemini/config/plugins/anti2gemini/mcp_config.json`。若升级前已在 Antigravity 中运行旧版插件，请在 MCP Servers 设置中重启 `anti2gemini_bridge`（或重载窗口）以加载全新的可视化面板与左侧 **Gemini Swarm** 入口。

---

## 使用示例

安装完成后，在 Antigravity 的任意项目对话中直接使用自然语言即可触发：

- **多 Worker 并行开发（Gemini-Swarm + 自动弹出可视化看板）**：
  > `/gemini-swarm 把当前项目的解析器、CLI 参数校验和单元测试拆给 3 个 Gemini App Worker 并行开发，Antigravity 定时盯盘、验收测试通过后自动合并`
- **随时唤起 Swarm 可视化监控面板**：
  > `打开 Gemini-Swarm 可视化监控面板，查看各并行 Worker 的实时进度、Git Diff 与消息板`
- **单任务本地项目委派**：
  > `把 ~/my-project 挂给 Mac 版 Gemini App，让它实现分页功能并跑通单测，完成后帮我用 git diff 验收`
- **长文总结（省 Antigravity 上下文）**：
  > `让 Gemini App 帮我总结 ~/Downloads/spec.md 的核心要点，并保存到 ~/Desktop/summary.md`
- **第二大脑历史检索**：
  > `搜一下我在 Gemini App 历史对话里讨论过的架构方案，拉取最后 4 轮结论`

---

## MCP 工具与资源一览（25 个工具 + 1 个 MCP App 资源）

共注册 **25 个 MCP 工具**（**22 个模型可见工具** + **3 个仅供 MCP App 面板内部调用的 UI 工具**）以及 **1 个 MCP App 界面资源**（`ui://anti2gemini/swarm-panel.html`，MIME `text/html;profile=mcp-app`）。

### 模式 C：Gemini-Swarm 多 Worker 编排与可视化面板（8 个模型可见 + 3 个面板专用）
| 工具 | 可见性 | 说明 |
| :--- | :--- | :--- |
| `gemini_swarm_create` | Model & App | 创建 Swarm（目标目录、并发上限默认 `3`、默认模型 `Carbon 高`、自动审批开关、卡死超时阈值） |
| `gemini_swarm_add` | Model & App | 添加 1 个或多个 Worker（`author` 自动建独立 `git worktree`；`reader`/`reviewer` 共享目录；超并发自动排队） |
| `gemini_swarm_panel` | Model & App | 在 Antigravity 右侧边栏（`aux_pane`）或左侧全局看板（`global`）打开/刷新交互式 Gemini-Swarm 可视化监控面板 |
| `gemini_swarm_poll` | Model & App | 低闪烁轮询所有活跃 Worker、自动审批、回收结果与 `git diff`、检测卡死并自动将排队 Worker 顶上派发 |
| `gemini_swarm_send` | Model & App | 向指定 Worker 的 Gemini 对话追发评审意见、修复要求或上游产出 |
| `gemini_swarm_merge` | Model & App | 自动提交 worktree 改动并 `--no-ff` 合入当前分支（遇冲突立即中止不强覆），成功后清理 worktree 与分支 |
| `gemini_swarm_status` | Model & App | 查看 Swarm 持久化状态、Worker 汇总与共享消息板日志（省略 `swarm_id` 则列出所有 Swarm） |
| `gemini_swarm_kill` | Model & App | 中止单个或全部 Worker 并清理未合入的临时 worktree 与分支 |
| `gemini_swarm_app_state` | App-only | 供可视化面板每 ~2.5s 从本地磁盘零闪烁拉取 Swarm 列表、Worker 状态与消息板时间线 |
| `gemini_swarm_app_worker_detail` | App-only | 供可视化面板按需加载指定 Worker 的完整 Markdown 回复与实时 `git diff` 详情 |
| `gemini_swarm_app_open_gemini` | App-only | 供可视化面板一键激活 `Gemini.app` 并跳转定位到指定 Worker 的对话窗口 |

### 模式 B：单任务本地项目开发（5 个）
| 工具 | 说明 |
| :--- | :--- |
| `gemini_dispatch_task` | 挂载 `workspace_dir` 异步下发任务，立刻返回 `conversation_id` 与派发前 `git_before` |
| `gemini_task_status` | 非死锁短轮询任务状态，返回实时 `progress_steps`、`touched_files`、`auto_approved_actions` 与完成后 `git_after`（含 `diff_stat` 与精简 `diff`） |
| `gemini_respond_task` | 点击待审批按钮（`button_label` / `button_index`）或异步追发指令 |
| `gemini_list_folders` | 列出 Gemini App 文件夹菜单中已注册目录及当前已挂载目录 |
| `gemini_attach_folder` | 将本地目录（支持 `~/`）挂载到 Gemini App 任务输入框 |

### 模式 A：问答、长文总结、全历史检索与基础控制（9 个）
| 工具 | 说明 |
| :--- | :--- |
| `gemini_ask` | 同步提问并等待完整 Markdown 回复（支持 `file_paths`、`workspace_dir`、`conversation_id`、`model`、`output_file`、`auto_approve`） |
| `gemini_search_conversations` | 跨全历史关键词搜索 Gemini App 对话（留空可列出 50+ 近期对话及相对时间） |
| `gemini_list_conversations` | 列出边栏近期对话与笔记本（含 `running` / `needs_attention` / `ready` / `idle` 实时状态） |
| `gemini_read_conversation` | 读取当前或指定对话的原始 Markdown 与 `touched_files`（自动搜索历史），支持 `include_thinking`、`last_n` 与 `output_file` |
| `gemini_status` | 检查辅助功能权限、窗口状态、当前模式、已挂载目录、模型与生成状态 |
| `gemini_list_models` | 查看当前模型与缓存模型环，或传 `discover_all: true` 刷新全部可用模型 |
| `gemini_select_model` | 双向最短路径切换模型（支持 `Carbon High` ↔ `Carbon 高` 等中英文别名） |
| `gemini_new_chat` | 发起新对话（支持 `ask` / `assign` 及可选 `workspace_dir`） |
| `gemini_stop` | 中止当前或指定 `conversation_id` 正在生成的回复或任务 |

---

## 目录结构

```text
anti2gemini/
├── native/
│   └── Sources/main.swift            # 原生 Swift macOS Accessibility 桥接 CLI (gemini-ax)
├── mcp-server/
│   ├── index.mjs                     # Stdio MCP Server (25 个工具 + MCP App UI 资源)
│   ├── lib.mjs                       # 路径展开、限长读文件、动态 Markdown 围栏、Git 检查
│   ├── swarm.mjs                     # Gemini-Swarm 状态机、并发队列、Git Worktree 与安全合并
│   ├── panel.mjs                     # MCP App 面板资源读取、磁盘快照聚合与 Worker 详情接口
│   └── test/                         # 单元测试 (lib.test.mjs, swarm.test.mjs, panel.test.mjs)
├── ui/
│   ├── src/                          # Gemini-Swarm 交互式可视化面板前端源码
│   └── dist/swarm-panel.html         # 预构建单文件 MCP App 面板产物（开箱即用）
├── plugin/
│   ├── plugin.json                   # Antigravity 插件清单 (v3.1.0)
│   ├── mcp_config.json               # MCP 配置模板（install-plugin.sh 会生成本机绝对路径）
│   ├── assets/logo.svg               # 插件图标
│   └── skills/
│       ├── gemini-bridge/SKILL.md    # 日常问答、长文总结、单任务委派 Skill
│       └── gemini-swarm/SKILL.md     # /gemini-swarm 多 Worker 编排与可视化看板总控 Skill
└── scripts/
    ├── build.sh                      # 编译 Swift 原生程序、安装依赖并构建 MCP App 面板
    ├── install-plugin.sh             # 安装全局 Antigravity 插件
    └── test.sh                       # 单元测试 + 在线 MCP 回归测试 (25 工具 + UI 资源校验)
```

## 注意事项

- 本项目依赖 macOS 版 `/Applications/Gemini.app` 的辅助功能组件树结构；如未来 `Gemini.app` 发生大幅 UI 改版，可能需要微调 [main.swift](native/Sources/main.swift) 中的控件标识符。
- `Gemini.app` 内置 Shell 的默认 `PATH` 可能不含 `/opt/homebrew/bin`；如果任务涉及 `node`/`npm`/`python3`/`uv` 等命令，建议在提示词中注明 `export PATH="/opt/homebrew/bin:$PATH"`（`gemini-swarm` 已自动附带该提示）。
- `auto_approve` 默认为 `true`（仅自动点击 Gemini App 对话内的确认卡片，绝不触碰 macOS 系统弹窗，并严格过滤拒绝/取消类按钮）；如需手动审核某次任务，传 `auto_approve: false` 即可。

## License

[MIT](LICENSE) © 2026 [Francis (leixyou)](https://github.com/leixyou)
