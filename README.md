<p align="center">
  <img src="plugin/assets/logo.svg" width="96" height="96" alt="anti2gemini logo" />
</p>

<h1 align="center">anti2gemini</h1>

<p align="center">
  <strong>Bridge Google Antigravity ↔ Native macOS Gemini App via MCP, Accessibility &amp; Interactive MCP App Panel</strong><br/>
  将 Antigravity 与原生 macOS 版 <code>Gemini.app</code> 桥接起来——复用个人 Gemini 订阅额度进行问答、长文总结、全历史第二大脑检索、单任务本地项目开发，以及带<strong>项目会话池（Session Pool）、持久化 Worktree 槽位</strong>与<strong>交互式可视化监控面板</strong>的多 Worker <strong>Gemini-Swarm</strong> 并行开发。
</p>
<img width="1294" height="705" alt="image" src="https://github.com/user-attachments/assets/2a00f386-4c7e-4bd7-96dc-62b4621b8148" />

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
- **模式 C — Gemini-Swarm 多 Worker 并行开发 + 项目会话池 + 可视化面板（v3.2.0）**
  - Antigravity 当总控 Coordinator（几乎不耗 Antigravity Worker 额度），Mac 原生 `Gemini.app` 多对话后台并行执行开发任务。
  - **独立 `git worktree` 隔离 + 持久化槽位（Persistent Worktree Slots，v3.2.0）**：写代码角色（`author`）按领域槽位（`slot`，如 `backend`、`frontend`、`docs`）自动分配独立持久化 worktree 与分支；只读角色（`reader`/`reviewer`）共享主目录；非 Git 目录自动退化为共享目录。
  - **项目级会话池复用（Project Session Pool，v3.2.0）**：默认开启 `default_session_policy: "auto"` 与 `persistent_worktrees: true`，跨波次自动复用**热启动 Gemini 对话上下文**、**已授权文件夹挂载权限**以及 **`node_modules` / 构建产物缓存**（使用 `git clean -fd` 而非 `-fdx`），并在超次数/超时/异常时自动轮转新会话。
  - **并发队列 + 低闪烁巡检**：默认最大并发 `3`（可调 `1~6`）、默认模型 `Carbon 高`（自动兼容最新客户端精简模型列表）、超出并发自动排队补位；通过解析边栏状态标志（`进行中` / `需要注意` / `准备就绪`）大幅减少窗口切换。
  - **安全合入与实时看板**：验收通过后自动 `--no-ff` 合入当前分支并释放槽位（遇冲突立刻 `merge --abort` 绝不强覆），自动维护持久化消息板 `board.jsonl` 与 `dashboard.md`。
  - **交互式可视化监控面板（MCP App）**：内嵌于 Antigravity 右侧边栏（`aux_pane`）与左侧全局导航（`global`: **Gemini Swarm**），实时呈现各 Worker 进度、会话复用徽章、语法高亮 Git Diff、消息板时间线与 **Sessions 会话池管理页签**。

---

## 项目会话池与持久化 Worktree 槽位（v3.2.0 新增）

在多波次（Wave 1 → Wave 2 → Wave 3）迭代开发同一仓库时，频繁新建临时目录和全新对话不仅丢失项目上下文，还会重复触发文件夹挂载授权与 `node_modules` 依赖安装。v3.2.0 引入了**仅限 Swarm 自管会话**的项目级会话池（`~/.gemini/anti2gemini-swarms/projects/<project_key>.json`）：

- **三种会话复用策略（`auto` / `reuse` / `fresh`）**
  - `auto`（默认）与 `reuse`：当目标 `slot` 空闲、角色与工作区模式匹配、未超单会话任务上限（默认 `max_session_tasks: 6`）且未超空闲 TTL（默认 `session_ttl_hours: 24`）时，自动复用该槽位绑定的 `Gemini.app` 对话，并注入 `[Workspace Sync Notice]` 提醒模型以当前同步到最新 `HEAD` 的磁盘文件为唯一事实基准。
  - `fresh`：切换到全新无关特性时，可在 Swarm 级或单个 Worker 级指定 `session_policy: "fresh"` 强制开启新对话（仍可复用持久化槽位目录缓存）。
- **缓存保留（`git clean -fd`）与脏槽位安全守卫（Dirty-Slot Safety Guard）**
  - 合入或跨波次重置持久化槽位时，严格执行 `git checkout -B <branch> HEAD` + `git clean -fd`（**绝不使用 `-fdx`**），完整保留 `.gitignore` 忽略的 `node_modules/`、`.venv/` 等本地编译与依赖缓存。
  - 若某个持久化槽位目录意外残留未提交改动，安全守卫**绝不覆盖或清空用户改动**，会自动保留原脏目录并无缝回退到独立临时 worktree + 新对话（记录 `slot_dirty_preserved` 轮转事件）。
  - 若同槽位正被另一活跃 Worker 占用（`slot_busy`），新 Worker 也会自动分流至临时 worktree 并行执行，绝不阻塞或串改。
- **自动会话轮转与 `gemini_swarm_sessions` 管理工具**
  - 达到任务数上限（`task_limit_reached`）、超过空闲时间（`ttl_expired`）、角色切换或原对话不可用（`conversation_not_found` / `folder_mismatch_on_reuse`）时，自动优雅轮转为全新 Gemini 对话。
  - 支持通过 `gemini_swarm_sessions` 工具或可视化面板的 **Sessions** 页签随时查看所有槽位、一键 **Reset Chat**（重置对话但保留 worktree 依赖缓存）、**Delete Slot**（连同持久化目录一并删除）或 **Prune Expired**（清理过期空闲槽位）。

---

## 交互式可视化 Swarm 面板（MCP App）

`anti2gemini` 内置了原生 **MCP App** 可视化面板（资源 URI：`ui://anti2gemini/swarm-panel.html`），在 Antigravity 内提供两种入口：

1. **右侧辅助面板（`aux_pane`）**：调用 `gemini_swarm_panel`（`/gemini-swarm` 启动与合并时自动触发）会自动在右侧分栏弹出，也可随时从右上角 `+` 面板菜单手动打开。
2. **左侧全局边栏全屏看板（`global`）**：点击 Antigravity 左侧边栏的 **Gemini Swarm** 入口即可进入全屏多 Swarm 总控台。

### 面板核心能力
- **多 Swarm 切换、并发总览与会话复用徽章**：顶部 Swarm 切换器、实时并发槽位指示器、会话策略胶囊，以及 Worker 卡片上的 `Fresh` / `Reused #N` / `Rotated` 与 `slot:<name>` 状态标签。
- **Workers / Board / Sessions 三大视图**：
  - **Workers**：实时查看各 Worker 的角色、模型、槽位/分支、状态徽章与最新执行步骤。
  - **Board**：按参与者与事件类型（含 `session_rotated`）筛选 `board.jsonl` 实时时间线。
  - **Sessions（v3.2.0 新增）**：可视化检视当前仓库所有持久化会话槽位（`Idle` / `Busy`、绑定对话、磁盘缓存状态、`tasks / cap` 用量条），支持一键在 `Gemini.app` 打开绑定对话、**Reset Chat**、**Delete Slot** 与 **Prune Expired**。
- **完整产出与语法着色 Git Diff 检查器**：点开任意 Worker 即可检视完整 Markdown 回复与语法高亮的 `git diff` 变更明细（已合入的持久化槽位自动精准锁定历史 `merge_commit` Diff，绝不串入后续波次改动）。
- **文件直达 Antigravity `fileView`**：点击变更文件列表中的任意文件路径，直接在 Antigravity 原生编辑器 `fileView` 中打开审阅。
- **面板内一键交互控制**：无需回到聊天框输入命令，直接在 UI 中执行 **Poll**、**Deep Check**、**Send**、**Merge**、**Reset Slot Chat**、**Kill** 以及 **Open in Gemini App**。
- **原生主题同步 & 零闪烁 2.5s 磁盘自刷新**：自动同步 Antigravity 亮色/暗色（Light / Dark）主题，每 ~2.5 秒通过内部 `gemini_swarm_app_state` 零闪烁读取本地持久化状态（不额外消耗模型推理额度，也不会导致 `Gemini.app` 窗口闪烁）。

> **UI 开发热更新提示**：开发调试面板前端时，可设置环境变量 `ANTI2GEMINI_SWARM_PANEL_HTML=/abs/path/to/swarm-panel.html`，MCP Server 读取 `ui://anti2gemini/swarm-panel.html` 时将实时加载指定 HTML 文件，无需重启 MCP Server。

---

## 工作原理（无私有接口逆向 / 无 Cookie 窃取）

`anti2gemini` **不打开浏览器网页，也不逆向抓包、不读取 Cookie、不注入进程内存**。它完全基于 Apple 官方的 macOS **辅助功能（Accessibility / `AXUIElement`）** API 与你本机已登录的 `/Applications/Gemini.app` 交互：

```text
Antigravity (Coordinator / Skill: gemini-bridge & gemini-swarm + MCP App Host)
  │  Stdio MCP (26 tools: 23 model-visible + 3 app-only, plus ui://anti2gemini/swarm-panel.html)
  ▼
Node.js MCP Server (index.mjs + lib.mjs + session-pool.mjs + swarm.mjs + panel.mjs)
  │  JSON stdin/stdout + session pool & persistent slot worktrees + ui/dist/swarm-panel.html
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

> 安装脚本会自动根据你本机的 `node` 路径和仓库目录生成 `~/.gemini/config/plugins/anti2gemini/mcp_config.json`。若升级前已在 Antigravity 中运行旧版插件，请在 MCP Servers 设置中重启 `anti2gemini_bridge`（或重载窗口）以加载全新的 v3.2.0 会话池工具与可视化面板。

---

## 使用示例

安装完成后，在 Antigravity 的任意项目对话中直接使用自然语言即可触发：

- **多 Worker 多波次并行开发（自动复用会话池与持久化槽位缓存）**：
  > `/gemini-swarm 把当前项目的 backend、frontend 和 tests 拆给 3 个固定槽位的 Gemini App Worker 多波次并行开发，Antigravity 定时盯盘、验收测试通过后自动合并`
- **随时唤起 Swarm 可视化监控面板与 Sessions 会话池**：
  > `打开 Gemini-Swarm 可视化监控面板，查看各并行 Worker 的实时进度、Git Diff 与 Sessions 会话池状态`
- **管理或清理项目持久化会话槽位**：
  > `查看当前项目的 Gemini Swarm 会话池槽位，重置 frontend 槽位的对话但保留 worktree 里的 node_modules 缓存`
- **单任务本地项目委派**：
  > `把 ~/my-project 挂给 Mac 版 Gemini App，让它实现分页功能并跑通单测，完成后帮我用 git diff 验收`
- **长文总结（省 Antigravity 上下文）**：
  > `让 Gemini App 帮我总结 ~/Downloads/spec.md 的核心要点，并保存到 ~/Desktop/summary.md`
- **第二大脑历史检索**：
  > `搜一下我在 Gemini App 历史对话里讨论过的架构方案，拉取最后 4 轮结论`

---

## MCP 工具与资源一览（26 个工具 + 1 个 MCP App 资源）

共注册 **26 个 MCP 工具**（**23 个模型可见工具** + **3 个仅供 MCP App 面板内部调用的 UI 工具**）以及 **1 个 MCP App 界面资源**（`ui://anti2gemini/swarm-panel.html`，MIME `text/html;profile=mcp-app`）。

### 模式 C：Gemini-Swarm 多 Worker 编排、项目会话池与可视化面板（9 个模型可见 + 3 个面板专用）
| 工具 | 可见性 | 说明 |
| :--- | :--- | :--- |
| `gemini_swarm_create` | Model & App | 创建 Swarm（目标目录、并发上限默认 `3`、默认模型 `Carbon 高`、自动审批、会话策略 `default_session_policy: "auto"`、`max_session_tasks: 6`、`session_ttl_hours: 24`、`persistent_worktrees: true`） |
| `gemini_swarm_add` | Model & App | 添加 1 个或多个 Worker（支持指定领域 `slot` 与 `session_policy`；`author` 自动分配持久化/独立 `git worktree`；`reader`/`reviewer` 共享目录；超并发自动排队） |
| `gemini_swarm_panel` | Model & App | 在 Antigravity 右侧边栏（`aux_pane`）或左侧全局看板（`global`）打开/刷新交互式 Gemini-Swarm 可视化监控面板 |
| `gemini_swarm_poll` | Model & App | 低闪烁轮询所有活跃 Worker、自动审批、回收结果与 `git diff`、检测卡死并自动将排队 Worker 顶上派发 |
| `gemini_swarm_send` | Model & App | 向指定 Worker 的 Gemini 对话追发评审意见、修复要求或上游产出 |
| `gemini_swarm_merge` | Model & App | 自动提交 worktree 改动并 `--no-ff` 合入当前分支（遇冲突立即中止不强覆），保留持久化槽位依赖缓存并释放槽位锁 |
| `gemini_swarm_status` | Model & App | 查看 Swarm 持久化状态、Worker 汇总与共享消息板日志（省略 `swarm_id` 则列出所有 Swarm） |
| `gemini_swarm_kill` | Model & App | 中止单个或全部 Worker，重置未合入改动并释放槽位锁 |
| `gemini_swarm_sessions` | Model & App | 查看或管理项目级会话池与持久化 Worktree 槽位（`list` 列出槽位、`reset_slot` 重置对话或删除槽位目录、`prune` 清理过期空闲槽位） |
| `gemini_swarm_app_state` | App-only | 供可视化面板每 ~2.5s 从本地磁盘零闪烁拉取 Swarm 列表、Worker 状态、消息板与 `session_pool` 快照 |
| `gemini_swarm_app_worker_detail` | App-only | 供可视化面板按需加载指定 Worker 的完整 Markdown 回复与隔离安全的 `git diff` 详情 |
| `gemini_swarm_app_open_gemini` | App-only | 供可视化面板一键激活 `Gemini.app` 并跳转定位到指定 Worker 或槽位的对话窗口 |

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
│   ├── index.mjs                     # Stdio MCP Server (26 个工具 + MCP App UI 资源)
│   ├── lib.mjs                       # 路径展开、限长读文件、动态 Markdown 围栏、Git 检查
│   ├── session-pool.mjs              # 项目级会话池、槽位锁、复用评估与持久化槽位清理
│   ├── swarm.mjs                     # Gemini-Swarm 状态机、并发队列、持久化 Worktree 与安全合并
│   ├── panel.mjs                     # MCP App 面板资源读取、磁盘快照聚合与隔离式 Worker Diff 接口
│   └── test/                         # 单元测试 (lib / swarm / session-pool / panel)
├── ui/
│   ├── src/                          # Gemini-Swarm 交互式可视化面板前端源码 (Workers / Board / Sessions)
│   └── dist/swarm-panel.html         # 预构建单文件 MCP App 面板产物（开箱即用）
├── plugin/
│   ├── plugin.json                   # Antigravity 插件清单 (v3.2.0)
│   ├── mcp_config.json               # MCP 配置模板（install-plugin.sh 会生成本机绝对路径）
│   ├── assets/logo.svg               # 插件图标
│   └── skills/
│       ├── gemini-bridge/SKILL.md    # 日常问答、长文总结、单任务委派 Skill
│       └── gemini-swarm/SKILL.md     # /gemini-swarm 多 Worker 编排、会话池复用与看板总控 Skill
└── scripts/
    ├── build.sh                      # 编译 Swift 原生程序、安装依赖并构建 MCP App 面板
    ├── install-plugin.sh             # 安装全局 Antigravity 插件
    └── test.sh                       # 4 套单元测试 + 在线 MCP 回归测试 (26 工具 + UI 资源校验)
```

## 注意事项

- 本项目依赖 macOS 版 `/Applications/Gemini.app` 的辅助功能组件树结构；如未来 `Gemini.app` 发生大幅 UI 改版，可能需要微调 [main.swift](native/Sources/main.swift) 中的控件标识符。
- `Gemini.app` 内置 Shell 的默认 `PATH` 可能不含 `/opt/homebrew/bin`；如果任务涉及 `node`/`npm`/`python3`/`uv` 等命令，建议在提示词中注明 `export PATH="/opt/homebrew/bin:$PATH"`（`gemini-swarm` 已自动附带该提示）。
- `auto_approve` 默认为 `true`（仅自动点击 Gemini App 对话内的确认卡片，绝不触碰 macOS 系统弹窗，并严格过滤拒绝/取消类按钮）；如需手动审核某次任务，传 `auto_approve: false` 即可。


[![M8ven Score](https://m8ven.ai/badge/mcp/leixyou-anti2gemini-h42cey?v=9537de8334341c6ac53c918bb58087e6)](https://m8ven.ai/mcp/leixyou-anti2gemini-h42cey?s=readme)
## License

[MIT](LICENSE) © 2026 [Francis (leixyou)](https://github.com/leixyou)
