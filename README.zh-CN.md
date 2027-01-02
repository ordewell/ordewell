<!-- Translated from README.md at f7cf9d8135a0bc7b1f427f8b40c4a9ce46e3b7e4 on 2026-12-02. -->

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/logo-dark.png">
    <img src="assets/readme/logo-light.png" width="380" alt="Ordewell">
  </picture>
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.id.md">Bahasa Indonesia</a> · <a href="README.bn.md">বাংলা</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.ru.md">Русский</a> · <a href="README.uk.md">Українська</a> · <a href="README.pl.md">Polski</a>
</p>

本文是 README.md 的中文翻译；如与英文 README 有出入，以英文 README 为准。

<p align="center">
  <a href="https://ordewell.ai"><strong>官网</strong></a> ·
  <a href="https://ordewell.ai/docs">文档</a> ·
  <a href="https://ordewell.ai/news">新闻</a>
  <br>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" alt="License: Apache 2.0"></a>
  <a href="https://www.npmjs.com/package/@ordewell/cli"><img src="https://img.shields.io/npm/v/@ordewell/cli" alt="npm"></a>
  <a href="https://github.com/ordewell/ordewell/actions/workflows/ci.yml"><img src="https://github.com/ordewell/ordewell/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/ordewell/ordewell/stargazers"><img src="https://img.shields.io/github/stars/ordewell/ordewell?style=flat" alt="GitHub stars"></a>
</p>

<p align="center">
  Ordewell 是一个开源的 Agent 编排器（orchestrator），可在桌面、终端和 VS Code 中使用。交给它一个大目标：Planner 把它拆成一份计划，Claude Code、Codex 等编程 Agent 并行完成各个部分，每个代码任务都在自己的 git worktree 中运行，最后由你审查和合并结果。
</p>

<p align="center">
  编辑计划，让每个任务使用自己的 Agent，或者把大任务交给它自己的 Planner。
</p>

<p align="center">
  <a href="https://ordewell.ai/terminal#watch"><img src="assets/readme/hero-plan-to-run.webp" width="800" alt="Ordewell in the terminal: one goal becomes four tasks run by Claude Code, Codex and OpenCode at once; a failing check is fixed; the merged result is a finished web page."></a>
</p>

| 使用方式 | 安装 |
|---|---|
| 桌面应用 | [下载 macOS、Windows 或 Linux 版](https://ordewell.ai/download) |
| 终端 | `curl -fsSL https://ordewell.ai/install.sh \| sh`（macOS 和 Linux；Windows 上请[使用 npm](#安装终端应用)） |
| VS Code | `code --install-extension ordewell.ordewell` |
| iPhone | [App Store](https://apps.apple.com/app/id6852482132)：查看并指挥你自己电脑上的 Agent |

**你需要**：一个你已经在用的编程 Agent（例如 Claude Code 或 Codex），并已安装和登录；或者一个服务商 API Key。不需要 Ordewell 账号或密钥。

还没有编程 Agent？`npx ordewell demo` 会在你的终端里播放一次完整的 Ordewell 运行，无需 Agent，也无需登录。

## 首次运行时会发生什么

1. 在 Ordewell 中打开你的项目。它会列出找到的编程 Agent 以及各自是否已登录；选择 Planner 和 Runner，然后输入目标。
2. Planner 读取你的仓库但不做任何修改，对含糊之处提出问题，然后写出计划：带依赖关系的任务，每个任务有自己的 Agent 和模型。
3. 你编辑计划，然后运行它。互不依赖的任务同时运行；在 git 仓库中，每个任务在自己的 worktree 里、自己的分支上运行。
4. 任务只有凭证据才能通过：它的 Agent 的报告，或者脚本的正常退出。你阅读 diff，然后把这次运行合并到你的分支，或者丢弃它。

你可以在[桌面应用](#下载桌面应用)、[终端](#安装终端应用)、[VS Code](#vs-code) 或命令行中使用它。它们驱动的都是同一套计划、Runner 和设置。可安装的版本及其发布说明请见[已发布的版本](https://github.com/ordewell/ordewell/releases)。

## 为什么选择 Ordewell

1. **计划可以编辑**。在任务运行之前，你可以修改任何任务的提示词、依赖、Agent、模型、推理强度或模式。桌面应用以列表或图的形式展示计划。
2. **每个任务自选 Agent**。Claude Code、Codex、OpenCode 以及另外 11 个 Agent 可以在同一个计划中自由混用，已登录的 Agent 不需要额外的 API Key。参见[支持的 Agent](docs/planners-and-runners.md#supported-agents)。
3. **并行，但不会乱成一团**。依赖其他任务的任务会等待它所需的工作完成；出现合并冲突时，会先尝试修复，再来询问你。没有 git 仓库时，任务共用你的文件夹。
4. **完成要有证据**。正常退出但没有报告算作失败，也不会由第二个模型来裁定。检查与修复循环会反复执行检查和对应的修复，直到通过或达到轮数上限。
5. **自主程度由你决定**。默认情况下，由你运行计划、回答 checkpoint 并合并。打开自动运行、自动合并和 Act supervisor 后，它会自行运行和合并；遇到它无法修复的合并冲突时，它不会动你的工作树，而是等你处理。

## 功能

<table>
  <tr><td><b>大目标</b></td><td>Planner 可以把目标中较大的一部分交给另一个 Planner，它有自己的计划，你可以随时打开。默认开启；每个这样的 Planner 达到自己的 token 上限时会停下来询问你。参见<a href="https://ordewell.ai/docs#nested-plans">嵌套计划</a>。</td></tr>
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
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/desktop-own-plan-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/desktop-own-plan-light.webp">
    <img src="assets/readme/desktop-own-plan-light.webp" width="900" alt="The Ordewell desktop app with a plan of seven tasks, four of them running. The first task, Build the trail map, is opened and shows a plan of its own: four tasks on Claude Code, Codex and OpenCode, which pass one after another. It closes back into its card, and the whole plan has passed.">
  </picture>
  <br>
  <sub>大任务可以有自己的 Planner。打开它就能看到它的计划。</sub>
</p>

从 [ordewell.ai/download](https://ordewell.ai/download) 获取适合你电脑的安装包，或者直接从最新版本下载：

| 操作系统 | 下载 |
|---|---|
| macOS，Apple 芯片 | [Ordewell-mac-arm64.dmg](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-mac-arm64.dmg) |
| macOS，Intel | [Ordewell-mac-x64.dmg](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-mac-x64.dmg) |
| Windows | [Ordewell-win-x64.exe](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-win-x64.exe) · `winget install ordewell` |
| Linux | [Ordewell-linux-x64.AppImage](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-linux-x64.AppImage) 或 [Ordewell-linux-x64.deb](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-linux-x64.deb) |
| 校验和 | [SHA256SUMS](https://github.com/ordewell/ordewell/releases/latest/download/SHA256SUMS) |

一条命令安装、Homebrew、winget、签名和更新，请见[桌面指南](docs/desktop/README.md#install)。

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

**在 Windows 上**，请用 npm 安装。如果 PowerShell 提示禁止运行脚本，请输入 `npm.cmd` 和 `ordewell.cmd`，或使用命令提示符。需要 [Git for Windows](https://gitforwindows.org/)。终端 UI 原生运行；其鼠标和粘贴功能需要 Node.js 22.17 或更高版本。参见[平台说明](https://ordewell.ai/docs#platforms)。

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

在用 Ordewell 吗？[告诉我们你用它运行什么](https://github.com/ordewell/ordewell/discussions/987)。

## 工作原理

一次运行遵循[首次运行](#首次运行时会发生什么)中的步骤。自动运行和自动合并默认关闭。在规划阶段，调研任务可以在你运行计划之前就开始，脚本任务也可以按照你的运行设置在征得同意后运行。参见[运行设置](https://ordewell.ai/docs#run-settings)。

Planner 只读；任务以你的身份、按计划分配的模式运行。在 Full 和 Guarded 模式下，任务的 Agent 能访问你能访问的一切，包括 Ordewell 自己的守护进程；只读任务在封闭环境中运行。各部分能接触到什么，参见 [SECURITY.md](SECURITY.md#what-each-part-can-touch)，另见[任务的 Agent 能访问什么](SECURITY.md#what-a-tasks-agent-can-reach)。没有 git 仓库或禁用隔离时，任务共用工作区；某些文件也可以在 worktree 之间共享。详情参见[隔离与交接](https://ordewell.ai/docs#isolation)。

## 文档

[文档](https://ordewell.ai/docs)涵盖 Planner 选项、skill、命令、配置和平台说明。[桌面指南](docs/desktop/README.md)介绍应用的安装、窗口和设置。设计决策（包括被否决的方案）记录在[架构决策记录](docs/adr/)中，[CONTEXT.md](CONTEXT.md) 定义了项目的术语。关于 Planner 和各个 Runner 如何获取模型和凭据，参见 [Planner 和 Runner](docs/planners-and-runners.md)。要编写你自己的 Planner skill 或任务 skill，参见 [skill 指南](docs/skills.md)。如果 Codex 的沙箱无法在你的机器上启动，参见[故障排除](docs/troubleshooting.md)。关于实验性的容器模式（在已发布的版本中处于关闭状态），参见[在容器中运行任务](docs/containers.md)。
要让代理在常开的服务器上持续工作，参见[在小型服务器上运行 Ordewell](docs/server.md)。

## 参与贡献

欢迎贡献。请阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 了解构建顺序和项目结构；安全问题请通过 [SECURITY.md](SECURITY.md) 报告，而不是提交到公开的 issue 跟踪器。

适合入手的是标有 [good first issue](https://github.com/ordewell/ordewell/issues?q=is%3Aopen+label%3A%22good+first+issue%22) 的 issue，以及正在寻求帮助的 [Runner 集成](https://github.com/ordewell/ordewell/issues?q=is%3Aopen+label%3A%22runner+integration%22)。

## 致谢

grilling、spec、architecture 和 TDD 这几个 skill 改编自 [Matt Pocock 的 skills](https://github.com/mattpocock/skills)（MIT）。

## Ordewell 会发送什么

Ordewell 发出的每一个网络请求，以及如何分别关闭：[Ordewell 会发送什么](docs/what-ordewell-sends.md)。

Ordewell 尚未到 1.0，因此次版本更新可能包含破坏性变更。升级前请阅读[更新日志](CHANGELOG.md)。

## 许可证

Ordewell 采用 [Apache License 2.0](LICENSE) 许可。Ordewell 名称和标志不在此许可范围内；参见 [NOTICE](NOTICE)。
