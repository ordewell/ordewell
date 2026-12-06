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

이 문서는 README.md의 한국어 번역본이며, 두 문서의 내용이 다르면 영어 README가 우선합니다.

<p align="center">
  Ordewell은 하나의 목표를 작업 계획으로 바꾸는 오픈소스 도구입니다. 계획의 작업은 사용하는 코딩 에이전트가 병렬로 실행하고, 사용자가 검토하고 병합합니다.
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/how-it-works-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/how-it-works-light.svg">
    <img src="assets/readme/how-it-works-light.svg" width="800" alt="One goal becomes a plan you can edit. Its tasks run in parallel, each on its own agent, such as Claude Code, Codex or OpenCode, and its own git branch, and each passes only on evidence. Then you review and merge.">
  </picture>
</p>

| 사용 환경 | 설치 |
|---|---|
| 데스크톱 앱 | [macOS, Windows, Linux용 다운로드](https://ordewell.ai/download) |
| 터미널 | `curl -fsSL https://ordewell.ai/install.sh \| sh` (macOS 및 Linux. Windows에서는 [npm 사용](#터미널-앱-설치)) |
| VS Code | `code --install-extension ordewell.ordewell` |

**필요한 것:** 이미 쓰고 있는 코딩 에이전트(Claude Code나 Codex 등)를 설치하고 로그인한 상태, 또는 제공업체 API 키. Ordewell 계정이나 키는 필요 없습니다.

아직 코딩 에이전트가 없나요? `npx ordewell demo`를 실행하면 Ordewell의 전체 실행 과정이 터미널에서 재생됩니다. 에이전트도 로그인도 필요 없습니다.

## 첫 실행에서 일어나는 일

1. Ordewell에서 프로젝트를 엽니다. 찾은 코딩 에이전트와 각 에이전트의 로그인 여부가 표시됩니다. 플래너와 러너를 고른 다음 목표를 입력합니다.
2. 플래너는 저장소를 수정하지 않고 읽은 뒤, 모호한 점을 묻고 계획을 작성합니다. 계획은 의존 관계가 있는 작업들로 이루어지며, 작업마다 에이전트와 모델이 정해져 있습니다.
3. 계획을 편집한 다음 실행합니다. 독립적인 작업은 나란히 실행되며, git 저장소에서는 각 작업이 자체 worktree의 자체 브랜치에서 실행됩니다.
4. 작업은 증거가 있어야만 통과합니다. 증거는 에이전트의 보고 또는 스크립트의 정상 종료입니다. diff를 읽은 다음, 이 실행을 자신의 브랜치에 병합하거나 폐기합니다.

[데스크톱 앱](#데스크톱-앱-다운로드), [터미널](#터미널-앱-설치), [VS Code](#vs-code) 또는 명령줄에서 사용할 수 있습니다. 모두 같은 계획, 러너, 설정을 다룹니다. 이 README는 0.15.8을 기준으로 합니다. 설치할 수 있는 버전과 릴리스 노트는 [게시된 릴리스](https://github.com/ordewell/ordewell/releases)를 참고하세요.

<p align="center">
  <a href="https://ordewell.ai"><strong>웹사이트</strong></a> ·
  <a href="https://ordewell.ai/docs">문서</a> ·
  <a href="https://ordewell.ai/news">뉴스</a>
  <br>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" alt="License: Apache 2.0"></a>
  <a href="https://www.npmjs.com/package/@ordewell/cli"><img src="https://img.shields.io/npm/v/@ordewell/cli" alt="npm"></a>
  <a href="https://github.com/ordewell/ordewell/actions/workflows/ci.yml"><img src="https://github.com/ordewell/ordewell/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
</p>

## Ordewell을 쓰는 이유

1. **편집할 수 있는 계획.** 실행 전에 어떤 작업이든 프롬프트, 의존 관계, 에이전트, 모델, 추론 강도, 모드를 바꿀 수 있습니다. 데스크톱 앱은 계획을 목록이나 그래프로 보여 줍니다.
2. **작업마다 에이전트를 고릅니다.** Claude Code, Codex, OpenCode, Pi, GitHub Copilot CLI, Qwen Code, Cline, Gemini CLI, Cursor, goose, Antigravity CLI, DeepSeek Harness, Grok Build, Kimi Code를 한 계획 안에서 자유롭게 섞어 쓸 수 있고, 로그인한 에이전트는 따로 API 키가 필요 없습니다. 제공업체 API 키를 넣으면 내장 러너가 추가되며, 내장 러너는 코딩 에이전트를 설치하지 않아도 됩니다([플래너와 러너](docs/planners-and-runners.md#the-built-in-runner)).
   Gemini CLI를 쓰려면 유료 Gemini API 키, Vertex AI, 또는 Gemini Code Assist Standard나 Enterprise 라이선스가 필요합니다. Google은 2026-06-18에 무료, AI Pro, AI Ultra 계정에 대한 지원을 중단했습니다.
   DeepSeek Harness는 Ordewell에 저장한 DeepSeek 또는 OpenRouter API 키로 실행됩니다(`/key-set`).
3. **병렬로, 엉키지 않게.** 의존하는 작업은 필요한 작업이 끝날 때까지 기다리고, 병합 충돌이 생기면 사용자에게 묻기 전에 먼저 복구를 시도합니다. git 저장소가 없으면 작업들이 사용자의 폴더를 함께 씁니다.
4. **완료는 증거로 판단합니다.** 보고 없이 정상 종료하면 실패로 처리하며, 다른 모델이 판정하지 않습니다. 검사-수정 루프는 검사를 통과하거나 라운드 한도에 이를 때까지 검사와 수정을 반복합니다.
5. **자율성은 사용자가 정합니다.** 기본적으로는 사용자가 계획을 실행하고, 체크포인트에 답하고, 병합합니다. 자동 실행, 자동 병합, Act supervisor를 켜면 알아서 실행하고 병합합니다. 병합 충돌이 생기면 작업 트리를 건드리지 않고 사용자를 기다립니다.

## 기능

<table>
  <tr><td><b>코드 그 이상</b></td><td>코드 작업과 함께 읽기 전용 조사, 운영 작업, 동의한 스크립트도 계획할 수 있습니다.</td></tr>
  <tr><td><b>실행 제어</b></td><td>작업을 실시간으로 지켜보고, 작업의 보고를 검토하고, 실행이나 병합을 자동화할지 정할 수 있습니다.</td></tr>
  <tr><td><b>Worktree 격리</b></td><td>코드 작업을 별도의 git worktree에서 실행한 다음, 변경 사항을 검토하고 병합합니다. worktree가 분리하는 것은 변경 사항이지 접근 권한이 아닙니다. <a href="SECURITY.md#what-a-tasks-agent-can-reach">작업의 에이전트가 접근할 수 있는 범위</a>와 <a href="https://ordewell.ai/docs#isolation">격리와 인계</a>를 참고하세요.</td></tr>
  <tr><td><b>사용량 한도</b></td><td>에이전트가 계정 한도에 도달하면 작업이 일시 중지됩니다. 나중에 재개하거나, 끝나지 않은 작업을 다른 에이전트로 옮길 수 있습니다.</td></tr>
  <tr><td><b>플래너 선택</b></td><td>추가 API 키 없이 지원되는 코딩 에이전트로 계획하거나, API 제공업체를 사용할 수 있습니다. 플래너는 저장소를 읽고, 변경은 계획 안의 작업을 통해 이루어집니다.</td></tr>
  <tr><td><b>인터페이스</b></td><td>데스크톱 앱, 터미널 UI, VS Code 확장, CLI, 로컬 API를 사용할 수 있습니다.</td></tr>
  <tr><td><b>스킬</b></td><td>팀의 지침을 저장소 스킬로 공유하면, 플래너가 러너와 관계없이 작업에 붙여 줍니다.</td></tr>
</table>

## 데스크톱 앱 다운로드

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/desktop-run-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/desktop-run-light.png">
    <img src="assets/readme/desktop-run-light.png" width="900" alt="The Ordewell desktop app showing a plan graph of six tasks in three stages. The three stage 1 tasks are running side by side, on Claude Code, Codex and GitHub Copilot CLI, each with its own model and effort; the later stages wait for them. The plan list sits on the right.">
  </picture>
  <br>
  <sub>Ordewell 데스크톱 앱.</sub>
</p>

사용하는 컴퓨터에 맞는 설치 파일을 [ordewell.ai/download](https://ordewell.ai/download)에서 받거나, 최신 릴리스에서 바로 받을 수 있습니다.

| OS | 다운로드 |
|---|---|
| macOS, Apple 실리콘 | [Ordewell-mac-arm64.dmg](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-mac-arm64.dmg) |
| macOS, Intel | [Ordewell-mac-x64.dmg](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-mac-x64.dmg) |
| Windows | [Ordewell-win-x64.exe](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-win-x64.exe) |
| Linux | [Ordewell-linux-x64.AppImage](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-linux-x64.AppImage) 또는 [Ordewell-linux-x64.deb](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-linux-x64.deb) |
| 체크섬 | [SHA256SUMS](https://github.com/ordewell/ordewell/releases/latest/download/SHA256SUMS) |

또는 명령 하나로 설치할 수도 있습니다. 이 명령은 알맞은 설치 파일을 고르고, 설치 전에 릴리스의 체크섬과 대조합니다.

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

패키지 관리자를 쓰는 경우(해당 패키지 관리자에 릴리스가 게시된 뒤):

```bash
brew install --cask ordewell/tap/ordewell-desktop   # macOS
winget install Ordewell.Ordewell                    # Windows
```

공식 macOS 설치 파일은 Developer ID로 서명되고 Apple의 공증을 받았습니다. Windows 설치 파일은 **Alessandro Costanzo Ciano**가 서명했습니다. macOS와 Windows 빌드는 앱 내 업데이트를 지원하며, Linux는 다음 릴리스를 설치해 업데이트합니다. 새 인증서가 평판을 쌓는 동안에는 Windows SmartScreen이 여전히 경고를 표시할 수 있습니다. 플랫폼별 설치, 체크섬, 업데이트는 [데스크톱 가이드](docs/desktop/README.md#install)에서 다룹니다.

winget 첫 제출은 Microsoft의 검토를 기다리고 있습니다. 사용할 수 있게 될 때까지는 위의 설치 방법을 이용하세요. 데스크톱 앱에는 Node.js가 필요 없습니다.

## 터미널 앱 설치

```bash
# macOS and Linux: a standalone binary, no Node.js needed
curl -fsSL https://ordewell.ai/install.sh | sh

# Homebrew
brew install ordewell/tap/ordewell

# npm: Windows, Alpine Linux, or if you prefer it (Node.js 20.3 or newer)
npm install -g ordewell
```

`ordewell update`는 설치 방법과 관계없이 Ordewell을 업그레이드합니다. 다른 폴더에 설치하거나 제거하는 등 설치 프로그램의 옵션을 보려면 `curl -fsSL https://ordewell.ai/install.sh | sh -s -- --help`를 실행하세요.

**Windows에서는** npm으로 설치하세요. [Git for Windows](https://gitforwindows.org/)가 필요합니다. 터미널 UI는 네이티브로 실행되며, 마우스와 붙여넣기에는 Node.js 22.17 이상이 필요합니다. [플랫폼 참고 사항](https://ordewell.ai/docs#platforms)을 확인하세요.

### VS Code

[Marketplace](https://marketplace.visualstudio.com/items?itemName=ordewell.ordewell)에서 Ordewell을 설치하세요. Cursor, Windsurf, VSCodium에서는 [Open VSX](https://open-vsx.org/extension/ordewell/ordewell)에서 받을 수 있습니다.

### 요구 사항

설치하고 로그인한 [지원 코딩 에이전트](https://ordewell.ai/docs#runners), 또는 내장 러너용 제공업체 API 키가 필요합니다. git은 선택 사항이며 2.38 이상을 권장합니다. 그러면 작업이 각자의 worktree에서 실행됩니다. git이 없으면 작업은 사용자의 폴더에서 바로 실행됩니다. Ordewell이 작성하는 모든 커밋 끝에는 `Planned-with: Ordewell` 트레일러가 붙으며, 기본으로 켜져 있습니다. `ordewell trailer off`로 끄고 `ordewell trailer on`으로 다시 켤 수 있습니다. 이 트레일러를 처음 기록하게 되는 병합은 확인 단계에서 한 번 그 사실을 알립니다. 에이전트가 직접 만든 커밋에는 붙지 않습니다.

## 빠른 시작

**데스크톱 앱:** Ordewell을 열고 **Open folder…** 선택(또는 프로젝트 폴더를 창에 끌어다 놓기) 후, 플래너에 목표를 입력합니다. 시작 창에 찾은 에이전트와 각 에이전트의 로그인 여부가 표시됩니다. [데스크톱 가이드](docs/desktop/README.md)를 참고하세요.

**터미널:** 프로젝트에서 `ordewell`을 실행해 터미널 UI를 연 다음 목표를 입력합니다. 설치된 코딩 에이전트를 찾아 그중 로그인된 첫 번째 에이전트로 계획하므로 따로 설정할 것이 없습니다. `/planner`와 `/runners`로 선택을 바꿀 수 있습니다.

**VS Code:** 프로젝트 폴더와 Ordewell 패널을 연 다음 목표를 입력합니다. 설정 방법은 [확장 가이드](packages/vscode/README.md)를 참고하세요.

Ordewell은 스크립트 작성을 위한 [명령줄 워크플로](https://ordewell.ai/docs#first-plan)도 지원합니다.

Cursor나 Zed 같은 MCP 클라이언트에서 쓰려면 [Ordewell over MCP](docs/mcp.md)를 참고하세요.

써 보셨나요? [첫 실행이 어땠는지 알려 주세요](https://github.com/ordewell/ordewell/discussions/115).

## 작동 방식

실행은 [첫 실행](#첫-실행에서-일어나는-일)의 단계를 따릅니다. 자동 실행과 자동 병합은 기본으로 꺼져 있습니다. 계획하는 동안 조사 작업은 계획을 실행하기 전에 시작될 수 있고, 스크립트 작업은 실행 설정에 따라 동의를 받아 실행될 수 있습니다. [실행 설정](https://ordewell.ai/docs#run-settings)을 참고하세요.

플래너는 읽기만 합니다. 작업은 사용자 권한으로, 계획이 지정한 모드에서 실행됩니다. Full과 Guarded 모드에서는 작업의 에이전트가 Ordewell 자체 데몬을 포함해 사용자가 접근할 수 있는 모든 것에 접근할 수 있습니다. 읽기 전용 작업은 접근이 제한된 환경에서 실행됩니다. 각 부분이 무엇에 접근할 수 있는지는 [SECURITY.md](SECURITY.md#what-each-part-can-touch)를 참고하고, [작업의 에이전트가 접근할 수 있는 범위](SECURITY.md#what-a-tasks-agent-can-reach)도 확인하세요. git 저장소가 없거나 격리를 끄면 작업들이 작업 공간을 공유합니다. 일부 파일은 worktree 간에 공유될 수도 있습니다. 자세한 내용은 [격리와 인계](https://ordewell.ai/docs#isolation)를 참고하세요.

## 문서

[문서](https://ordewell.ai/docs)에서는 플래너 옵션, 스킬, 명령, 설정, 플랫폼 참고 사항을 다룹니다. [데스크톱 가이드](docs/desktop/README.md)에서는 앱 설치, 창, 설정을 다룹니다. 설계 결정은 기각된 대안까지 포함해 [아키텍처 결정 기록](docs/adr/)으로 남겨 두었고, [CONTEXT.md](CONTEXT.md)에서 프로젝트 용어를 정의합니다. 플래너와 러너가 각각 모델과 자격 증명을 어떻게 얻는지는 [플래너와 러너](docs/planners-and-runners.md)를 참고하세요. 플래너 스킬이나 작업 스킬을 직접 작성하려면 [스킬 가이드](docs/skills.md)를 참고하세요. Codex의 샌드박스가 사용하는 컴퓨터에서 시작되지 않으면 [문제 해결](docs/troubleshooting.md)을 참고하세요. 게시된 버전에서는 꺼져 있는 실험적 컨테이너 모드는 [컨테이너에서 작업 실행하기](docs/containers.md)를 참고하세요.

## 기여하기

기여를 환영합니다. 빌드 순서와 프로젝트 구조는 [CONTRIBUTING.md](CONTRIBUTING.md)를 읽어 주세요. 보안 문제는 공개 이슈 트래커가 아니라 [SECURITY.md](SECURITY.md)를 통해 보고해 주세요.

처음 시작하기 좋은 곳은 [good first issue](https://github.com/ordewell/ordewell/issues?q=is%3Aopen+label%3A%22good+first+issue%22) 라벨이 붙은 이슈와, 도움을 기다리는 [러너 연동](https://github.com/ordewell/ordewell/issues?q=is%3Aopen+label%3A%22runner+integration%22) 이슈입니다.

## 감사의 말

grilling, spec, architecture, TDD 스킬은 [Matt Pocock의 스킬](https://github.com/mattpocock/skills)(MIT)을 바탕으로 수정한 것입니다.

## Ordewell이 보내는 정보

Ordewell은 매일 업데이트를 확인합니다. 처음 한 번 안내한 뒤 버전과 무작위 설치 ID를 ordewell.ai로 보내며, 그 밖에는 아무것도 보내지 않습니다. 데스크톱 앱도 같은 일일 확인을 보냅니다. 응답에 더 새로운 릴리스가 있으면 데스크톱 앱, 터미널 UI, VS Code, 터미널 명령이 업데이트할 때까지 그 사실을 알려 줍니다. `ordewell update`와 `/update`는 업데이트를 실행하며, ordewell.ai로 아무것도 보내지 않습니다. 확인을 끄려면 `ORDEWELL_NO_VERSION_CHECK=1` 또는 `DO_NOT_TRACK=1`을 설정하거나, 데스크톱 앱의 Settings에서 **Check for new versions**를 끄거나, VS Code에서 이 확장의 텔레메트리를 끄세요. [버전 확인 상세 정보](https://ordewell.ai/docs#version-check)를 참고하세요.

사용자의 컴퓨터에서 모든 작업이 통과한 채로 끝나는 실행이 처음 나오면, 터미널 UI, 데스크톱 앱 또는 VS Code가 어땠는지 한 번 묻고 [피드백 토론](https://github.com/ordewell/ordewell/discussions/115)과 저장소 링크를 보여 줍니다. 이 질문은 아무것도 보내지 않으며, 링크를 골랐을 때만 브라우저가 열립니다. 이 사실은 `~/.ordewell/first-run-feedback.json`에 기록되므로 그 컴퓨터에서는 다시 나타나지 않고, CI나 헤드리스 명령에서도 나타나지 않습니다. 끄려면 `ORDEWELL_NO_FEEDBACK_NOTICE=1`을 설정하세요.

서명된 데스크톱 빌드는 GitHub Releases에서 자체 업데이트를 내려받으며, 사용자가 요청할 때만 GitHub에 연결합니다. 즉 **Update**를 누르거나 **Check for updates…** 항목을 고를 때입니다. 데스크톱 가이드의 [업데이트](docs/desktop/README.md#updates)를 참고하세요.

각 모델의 컨텍스트 크기, 가격, 기능을 보여 주기 위해 Ordewell은 [models.dev](https://models.dev)에서 공개 모델 카탈로그를 가져옵니다. 이는 사용자나 사용자의 작업에 관한 데이터를 담지 않은 일반 요청입니다. `ORDEWELL_NO_MODELS_DEV=1`을 설정하면 끌 수 있으며, 그 경우 Ordewell에 포함된 스냅샷을 대신 사용합니다.

Ordewell은 아직 1.0 이전이므로 마이너 릴리스에도 호환되지 않는 변경이 포함될 수 있습니다. 업그레이드하기 전에 [변경 로그](CHANGELOG.md)를 읽어 주세요.

## 라이선스

Ordewell은 [Apache License 2.0](LICENSE)에 따라 라이선스가 부여됩니다. Ordewell 이름과 로고는 이 라이선스에 포함되지 않습니다. [NOTICE](NOTICE)를 참고하세요.
