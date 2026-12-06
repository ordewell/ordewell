<!-- Translated from README.md at f7cf9d8135a0bc7b1f427f8b40c4a9ce46e3b7e4 on 2026-12-02. -->

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/logo-dark.png">
    <img src="assets/readme/logo-light.png" width="380" alt="Ordewell">
  </picture>
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a>
</p>

本文是 README.md 的中文翻译；如与英文 README 有出入，以英文 README 为准。

<p align="center">
  Ordewell 是一个开源工具：它把一个目标变成一份任务计划，由你的编程 Agent 并行执行，再交给你审查和合并。
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/how-it-works-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/how-it-works-light.svg">
    <img src="assets/readme/how-it-works-light.svg" width="800" alt="One goal becomes a plan you can edit. Its tasks run in parallel, each on its own agent, such as Claude Code, Codex or OpenCode, and its own git branch, and each passes only on evidence. Then you review and merge.">
  </picture>
</p>

| 使用方式 | 安装 |
|---|---|
| 桌面应用 | [下载 macOS、Windows 或 Linux 版](https://ordewell.ai/download) |
| 终端 | `curl -fsSL https://ordewell.ai/install.sh \| sh`（macOS 和 Linux；Windows 上请[使用 npm](#安装终端应用)） |
| VS Code | `code --install-extension ordewell.ordewell` |

**你需要**：一个你已经在用的编程 Agent（例如 Claude Code 或 Codex），并已安装和登录；或者一个服务商 API Key。不需要 Ordewell 账号或密钥。

还没有编程 Agent？`npx ordewell demo` 会在你的终端里播放一次完整的 Ordewell 运行，无需 Agent，也无需登录。

## 首次运行时会发生什么

1. 在 Ordewell 中打开你的项目。它会列出找到的编程 Agent 以及各自是否已登录；选择 Planner 和 Runner，然后输入目标。
2. Planner 读取你的仓库但不做任何修改，对含糊之处提出问题，然后写出计划：带依赖关系的任务，每个任务有自己的 Agent 和模型。
3. 你编辑计划，然后运行它。互不依赖的任务同时运行；在 git 仓库中，每个任务在自己的 worktree 里、自己的分支上运行。
4. 任务只有凭证据才能通过：它的 Agent 的报告，或者脚本的正常退出。你阅读 diff，然后把这次运行合并到你的分支，或者丢弃它。

你可以在[桌面应用](#下载桌面应用)、[终端](#安装终端应用)、[VS Code](#vs-code) 或命令行中使用它。它们驱动的都是同一套计划、Runner 和设置。本 README 描述的是 0.15.8；可安装的版本及其发布说明请见[已发布的版本](https://github.com/ordewell/ordewell/releases)。

<p align="center">
  <a href="https://ordewell.ai"><strong>官网</strong></a> ·
  <a href="https://ordewell.ai/docs">文档</a> ·
  <a href="https://ordewell.ai/news">新闻</a>
  <br>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" alt="License: Apache 2.0"></a>
  <a href="https://www.npmjs.com/package/@ordewell/cli"><img src="https://img.shields.io/npm/v/@ordewell/cli" alt="npm"></a>
  <a href="https://github.com/ordewell/ordewell/actions/workflows/ci.yml"><img src="https://github.com/ordewell/ordewell/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
</p>

## 为什么选择 Ordewell

1. **计划可以编辑**。在任务运行之前，你可以修改任何任务的提示词、依赖、Agent、模型、推理强度或模式。桌面应用以列表或图的形式展示计划。
2. **每个任务自选 Agent**。Claude Code、Codex、OpenCode、Pi、GitHub Copilot CLI、Qwen Code、Cline、Gemini CLI、Cursor、goose、Antigravity CLI、DeepSeek Harness、Grok Build 和 Kimi Code 可以在同一个计划中自由混用，已登录的 Agent 不需要额外的 API Key。服务商 API Key 会增加内置 Runner，它不需要安装任何编程 Agent（[Planner 和 Runner](docs/planners-and-runners.md#the-built-in-runner)）。
   Gemini CLI 需要付费的 Gemini API Key、Vertex AI，或 Gemini Code Assist Standard 或 Enterprise 许可证；Google 已于 2026-06-18 停止为免费版、AI Pro 和 AI Ultra 账号提供服务。
   DeepSeek Harness 使用保存在 Ordewell 中的 DeepSeek 或 OpenRouter API Key 运行（`/key-set`）。
3. **并行，但不会乱成一团**。依赖其他任务的任务会等待它所需的工作完成；出现合并冲突时，会先尝试修复，再来询问你。没有 git 仓库时，任务共用你的文件夹。
4. **完成要有证据**。正常退出但没有报告算作失败，也不会由第二个模型来裁定。检查与修复循环会反复执行检查和对应的修复，直到通过或达到轮数上限。
5. **自主程度由你决定**。默认情况下，由你运行计划、回答 checkpoint 并合并。打开自动运行、自动合并和 Act supervisor 后，它会自行运行和合并；遇到合并冲突时，它不会动你的工作树，而是等你处理。

## 功能

<table>
  <tr><td><b>不只是代码</b></td><td>除了代码任务，还可以在计划中安排只读调研、运维操作和经你同意的脚本。</td></tr>
  <tr><td><b>运行控制</b></td><td>实时查看任务，审阅它们的报告，并选择是否自动执行或自动合并。</td></tr>
  <tr><td><b>Worktree 隔离</b></td><td>在独立的 git worktree 中运行代码任务，然后审阅并合并它们的改动。worktree 隔离的是改动，而不是访问权限：参见<a href="SECURITY.md#what-a-tasks-agent-can-reach">任务的 Agent 能访问什么</a>和<a href="https://ordewell.ai/docs#isolation">隔离与交接</a>。</td></tr>
  <tr><td><b>用量限制</b></td><td>当 Agent 达到其账号的用量上限时，任务会暂停。之后可以继续，或者把未完成的工作转给另一个 Agent。</td></tr>
  <tr><td><b>Planner 选择</b></td><td>使用受支持的编程 Agent 进行规划，无需额外的 API Key；也可以使用 API 服务商。Planner 会读取你的仓库；改动通过计划中的任务进行。</td></tr>
  <tr><td><b>界面</b></td><td>可以使用桌面应用、终端 UI、VS Code 扩展、CLI 或本地 API。</td></tr>
  <tr><td><b>Skills</b></td><td>把团队的指令写进仓库的 skill 中共享，Planner 会把它们附加到各个 Runner 的任务上。</td></tr>
</table>

## 下载桌面应用

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/desktop-run-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/desktop-run-light.png">
    <img src="assets/readme/desktop-run-light.png" width="900" alt="The Ordewell desktop app showing a plan graph of six tasks in three stages. The three stage 1 tasks are running side by side, on Claude Code, Codex and GitHub Copilot CLI, each with its own model and effort; the later stages wait for them. The plan list sits on the right.">
  </picture>
  <br>
  <sub>Ordewell 桌面应用。</sub>
</p>

从 [ordewell.ai/download](https://ordewell.ai/download) 获取适合你电脑的安装包，或者直接从最新版本下载：

| 操作系统 | 下载 |
|---|---|
| macOS，Apple 芯片 | [Ordewell-mac-arm64.dmg](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-mac-arm64.dmg) |
| macOS，Intel | [Ordewell-mac-x64.dmg](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-mac-x64.dmg) |
| Windows | [Ordewell-win-x64.exe](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-win-x64.exe) |
| Linux | [Ordewell-linux-x64.AppImage](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-linux-x64.AppImage) 或 [Ordewell-linux-x64.deb](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-linux-x64.deb) |
| 校验和 | [SHA256SUMS](https://github.com/ordewell/ordewell/releases/latest/download/SHA256SUMS) |

也可以用一条命令安装：它会选择合适的安装包，并在安装前用该版本的校验和进行校验：

```bash
# macOS and Linux
curl -fsSL https://raw.githubusercontent.com/ordewell/ordewell/main/scripts/install/desktop.sh | sh

# the terminal app and the desktop app together
curl -fsSL https://ordewell.ai/install.sh | sh -s -- --desktop
```

```powershell
# Windows (PowerShell 5.1 or 7)
irm https://raw.githubusercontent.com/ordewell/ordewell/main/scripts/install/desktop.ps1 | iex
```

使用包管理器（需等该版本在包管理器中发布之后）：

```bash
brew install --cask ordewell/tap/ordewell-desktop   # macOS
winget install Ordewell.Ordewell                    # Windows
```

官方 macOS 安装包使用 Developer ID 签名，并经过 Apple 公证。Windows 安装包由 **Alessandro Costanzo Ciano** 签名。macOS 和 Windows 版本支持应用内更新；Linux 需要安装下一个版本来更新。在新证书积累信誉期间，Windows SmartScreen 仍可能发出警告。[桌面指南](docs/desktop/README.md#install)介绍了各平台的安装、校验和与更新。

winget 的首次提交正在等待 Microsoft 审核；在它可用之前，可以使用上面的安装方式。桌面应用不需要 Node.js。

## 安装终端应用

```bash
# macOS and Linux: a standalone binary, no Node.js needed
curl -fsSL https://ordewell.ai/install.sh | sh

# Homebrew
brew install ordewell/tap/ordewell

# npm: Windows, Alpine Linux, or if you prefer it (Node.js 20.3 or newer)
npm install -g ordewell
```

无论你用哪种方式安装，`ordewell update` 都能升级 Ordewell。要查看安装脚本的选项（例如安装到其他文件夹或卸载），请运行 `curl -fsSL https://ordewell.ai/install.sh | sh -s -- --help`。

**在 Windows 上**，请用 npm 安装。需要 [Git for Windows](https://gitforwindows.org/)。终端 UI 原生运行；其鼠标和粘贴功能需要 Node.js 22.17 或更高版本。参见[平台说明](https://ordewell.ai/docs#platforms)。

### VS Code

从 [Marketplace](https://marketplace.visualstudio.com/items?itemName=ordewell.ordewell) 安装 Ordewell。在 Cursor、Windsurf 或 VSCodium 中，请从 [Open VSX](https://open-vsx.org/extension/ordewell/ordewell) 获取。

### 系统要求

一个已安装并登录的[受支持的编程 Agent](https://ordewell.ai/docs#runners)，或者一个用于内置 Runner 的服务商 API Key。git 是可选的；推荐 2.38 或更高版本：这样任务会在各自的 worktree 中运行。没有它时，任务直接在你的文件夹中运行。Ordewell 写入的每个提交末尾都带有 `Planned-with: Ordewell` trailer，默认开启：`ordewell trailer off` 将其关闭，`ordewell trailer on` 重新开启。第一次会写入它的合并会在确认提示中说明一次。Agent 自己创建的提交不会带有它。

## 快速开始

**桌面应用**：打开 Ordewell，选择 **Open folder…**（或者把项目文件夹拖到窗口上），然后在 Planner 中输入目标。欢迎窗口会显示它找到了哪些 Agent 以及各自是否已登录。参见[桌面指南](docs/desktop/README.md)。

**终端**：在你的项目中运行 `ordewell` 打开终端 UI，然后输入目标。它会找到你已安装的编程 Agent，并用第一个已登录的 Agent 进行规划，所以无需任何设置；`/planner` 和 `/runners` 可以更改选择。

**VS Code**：打开你的项目文件夹和 Ordewell 面板，然后输入目标。设置方法见[扩展指南](packages/vscode/README.md)。

Ordewell 还支持用于编写脚本的[命令行工作流](https://ordewell.ai/docs#first-plan)。

在 Cursor、Zed 等 MCP 客户端中使用，参见 [Ordewell over MCP](docs/mcp.md)。

试过了吗？[告诉我们你的首次运行情况](https://github.com/ordewell/ordewell/discussions/115)。

## 工作原理

一次运行遵循[首次运行](#首次运行时会发生什么)中的步骤。自动运行和自动合并默认关闭。在规划阶段，调研任务可以在你运行计划之前就开始，脚本任务也可以按照你的运行设置在征得同意后运行。参见[运行设置](https://ordewell.ai/docs#run-settings)。

Planner 只读；任务以你的身份、按计划分配的模式运行。在 Full 和 Guarded 模式下，任务的 Agent 能访问你能访问的一切，包括 Ordewell 自己的守护进程；只读任务在封闭环境中运行。各部分能接触到什么，参见 [SECURITY.md](SECURITY.md#what-each-part-can-touch)，另见[任务的 Agent 能访问什么](SECURITY.md#what-a-tasks-agent-can-reach)。没有 git 仓库或禁用隔离时，任务共用工作区；某些文件也可以在 worktree 之间共享。详情参见[隔离与交接](https://ordewell.ai/docs#isolation)。

## 文档

[文档](https://ordewell.ai/docs)涵盖 Planner 选项、skill、命令、配置和平台说明。[桌面指南](docs/desktop/README.md)介绍应用的安装、窗口和设置。设计决策（包括被否决的方案）记录在[架构决策记录](docs/adr/)中，[CONTEXT.md](CONTEXT.md) 定义了项目的术语。关于 Planner 和各个 Runner 如何获取模型和凭据，参见 [Planner 和 Runner](docs/planners-and-runners.md)。要编写你自己的 Planner skill 或任务 skill，参见 [skill 指南](docs/skills.md)。如果 Codex 的沙箱无法在你的机器上启动，参见[故障排除](docs/troubleshooting.md)。关于实验性的容器模式（在已发布的版本中处于关闭状态），参见[在容器中运行任务](docs/containers.md)。

## 参与贡献

欢迎贡献。请阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 了解构建顺序和项目结构；安全问题请通过 [SECURITY.md](SECURITY.md) 报告，而不是提交到公开的 issue 跟踪器。

适合入手的是标有 [good first issue](https://github.com/ordewell/ordewell/issues?q=is%3Aopen+label%3A%22good+first+issue%22) 的 issue，以及正在寻求帮助的 [Runner 集成](https://github.com/ordewell/ordewell/issues?q=is%3Aopen+label%3A%22runner+integration%22)。

## 致谢

grilling、spec、architecture 和 TDD 这几个 skill 改编自 [Matt Pocock 的 skills](https://github.com/mattpocock/skills)（MIT）。

## Ordewell 会发送什么

Ordewell 每天检查一次更新：在一次性提示之后，向 ordewell.ai 发送其版本号和一个随机安装 ID，除此之外不发送任何内容。桌面应用也发送同样的每日检查。当返回结果中有更新的版本时，桌面应用、终端 UI、VS Code 和终端命令会一直提示，直到你更新为止。`ordewell update` 和 `/update` 会执行更新；它们不会向 ordewell.ai 发送任何内容。要关闭检查，请设置 `ORDEWELL_NO_VERSION_CHECK=1` 或 `DO_NOT_TRACK=1`，或在桌面应用的 Settings 中关闭 **Check for new versions**，或关闭 VS Code 针对该扩展的遥测。参见[版本检查详情](https://ordewell.ai/docs#version-check)。

当你机器上的某次运行第一次以所有任务通过而结束时，终端 UI、桌面应用或 VS Code 会询问一次运行情况如何，并附上[反馈讨论](https://github.com/ordewell/ordewell/discussions/115)和仓库的链接。它不发送任何内容：只有当你点击链接时才会打开浏览器。这次询问会记录在 `~/.ordewell/first-run-feedback.json` 中，因此在那台机器上不会再出现，在 CI 或 headless 命令中也从不出现。设置 `ORDEWELL_NO_FEEDBACK_NOTICE=1` 可以关闭它。

经过签名的桌面版本会从 GitHub Releases 下载自己的更新，并且只在你要求时才连接 GitHub：即你按下 **Update** 或选择 **Check for updates…** 的时候。参见桌面指南中的[更新](docs/desktop/README.md#updates)。

为了显示每个模型的上下文大小、价格和能力，Ordewell 会从 [models.dev](https://models.dev) 获取公开的模型目录，这是一个普通请求，不携带任何关于你或你的工作的数据。设置 `ORDEWELL_NO_MODELS_DEV=1` 可以关闭它；此时会改用 Ordewell 自带的快照。

Ordewell 尚未到 1.0，因此次版本更新可能包含破坏性变更。升级前请阅读[更新日志](CHANGELOG.md)。

## 许可证

Ordewell 采用 [Apache License 2.0](LICENSE) 许可。Ordewell 名称和标志不在此许可范围内；参见 [NOTICE](NOTICE)。
