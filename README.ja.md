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

このドキュメントは README.md の日本語訳です。内容に相違がある場合は、英語版の README が優先されます。

<p align="center">
  Ordewell は、1つの目標をタスクの計画に変えるオープンソースツールです。タスクはコーディングエージェントが並列で実行し、あなたがレビューしてマージします。
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/how-it-works-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/how-it-works-light.svg">
    <img src="assets/readme/how-it-works-light.svg" width="800" alt="One goal becomes a plan you can edit. Its tasks run in parallel, each on its own agent, such as Claude Code, Codex or OpenCode, and its own git branch, and each passes only on evidence. Then you review and merge.">
  </picture>
</p>

| 使う場所 | インストール |
|---|---|
| デスクトップアプリ | [macOS、Windows、Linux 版をダウンロード](https://ordewell.ai/download) |
| ターミナル | `curl -fsSL https://ordewell.ai/install.sh \| sh`（macOS と Linux。Windows では [npm を使用](#ターミナルアプリのインストール)） |
| VS Code | `code --install-extension ordewell.ordewell` |

**必要なもの**：普段使っているコーディングエージェント（Claude Code や Codex など）がインストール済みでサインインしていること、またはプロバイダーの API キー。Ordewell のアカウントやキーは不要です。

コーディングエージェントをまだ使っていない場合は、`npx ordewell demo` を実行すると、Ordewell の一連の実行がターミナルで再生されます。エージェントもサインインも不要です。

## 初回実行で起きること

1. Ordewell でプロジェクトを開きます。見つかったコーディングエージェントと、それぞれがサインイン済みかどうかが表示されます。プランナーとランナーを選び、目標を入力します。
2. プランナーはリポジトリを変更せずに読み、曖昧な点を質問してから計画を書きます。計画は依存関係を持つタスクで構成され、タスクごとにエージェントとモデルが決まっています。
3. 計画を編集してから実行します。独立したタスクは並行して実行されます。git リポジトリでは、各タスクが専用の worktree の専用ブランチで動きます。
4. タスクは証拠があるときだけ合格します。証拠とは、エージェントの報告か、スクリプトの正常終了です。diff を読み、この実行を自分のブランチにマージするか、破棄します。

[デスクトップアプリ](#デスクトップアプリのダウンロード)、[ターミナル](#ターミナルアプリのインストール)、[VS Code](#vs-code)、コマンドラインのいずれでも使えます。どれも同じ計画、ランナー、設定を操作します。この README は 0.15.7 について説明しています。インストールできるバージョンとそのリリースノートは、[公開済みのリリース](https://github.com/ordewell/ordewell/releases)を参照してください。

<p align="center">
  <a href="https://ordewell.ai"><strong>ウェブサイト</strong></a> ·
  <a href="https://ordewell.ai/docs">ドキュメント</a> ·
  <a href="https://ordewell.ai/news">ニュース</a>
  <br>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" alt="License: Apache 2.0"></a>
  <a href="https://www.npmjs.com/package/@ordewell/cli"><img src="https://img.shields.io/npm/v/@ordewell/cli" alt="npm"></a>
  <a href="https://github.com/ordewell/ordewell/actions/workflows/ci.yml"><img src="https://github.com/ordewell/ordewell/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
</p>

## Ordewell を使う理由

1. **編集できる計画**。実行前に、どのタスクについてもプロンプト、依存関係、エージェント、モデル、推論の強さ、モードを変更できます。デスクトップアプリは計画をリストまたはグラフで表示します。
2. **タスクごとにエージェントを選べる**。Claude Code、Codex、OpenCode、Pi、GitHub Copilot CLI、Qwen Code、Cline、Gemini CLI、Cursor、goose、Antigravity CLI、DeepSeek Harness、Grok Build、Kimi Code を1つの計画の中で自由に組み合わせられ、サインイン済みのエージェントには追加の API キーは不要です。プロバイダーの API キーがあれば組み込みランナーが加わり、こちらはコーディングエージェントのインストールが不要です（[プランナーとランナー](docs/planners-and-runners.md#the-built-in-runner)）。
   Gemini CLI には、有料の Gemini API キー、Vertex AI、または Gemini Code Assist Standard か Enterprise のライセンスが必要です。Google は 2026-06-18 に無料、AI Pro、AI Ultra の各アカウントへの提供を終了しました。
   DeepSeek Harness は、Ordewell に保存した DeepSeek または OpenRouter の API キーで動きます（`/key-set`）。
3. **並列でも、混乱しない**。依存するタスクは必要な作業が終わるのを待ちます。マージでコンフリクトが起きたら、あなたに確認する前に修復を試みます。git リポジトリがない場合、タスクはあなたのフォルダを共有します。
4. **完了には証拠が必要**。報告のないまま正常終了したタスクは失敗扱いになり、別のモデルが判定することはありません。チェックと修正のループは、チェックが通るかラウンドの上限に達するまで、チェックとその修正を繰り返します。
5. **どこまで任せるかはあなた次第**。デフォルトでは、計画の実行、チェックポイントへの回答、マージはあなたが行います。自動実行、自動マージ、Act supervisor をオンにすると、実行からマージまで自動で進みます。マージでコンフリクトが起きた場合は、作業ツリーには手を付けずにあなたを待ちます。

## 機能

<table>
  <tr><td><b>コード以外も</b></td><td>読み取り専用の調査、運用作業、同意を得たスクリプトを、コードのタスクと一緒に計画できます。</td></tr>
  <tr><td><b>実行の管理</b></td><td>タスクをリアルタイムで確認し、その報告をレビューし、実行やマージを自動化するかどうかを選べます。</td></tr>
  <tr><td><b>worktree による分離</b></td><td>コードのタスクを別々の git worktree で実行し、その変更をレビューしてマージします。worktree が分けるのは変更であり、アクセスではありません。<a href="SECURITY.md#what-a-tasks-agent-can-reach">タスクのエージェントがアクセスできる範囲</a>と<a href="https://ordewell.ai/docs#isolation">分離と引き継ぎ</a>を参照してください。</td></tr>
  <tr><td><b>使用量の上限</b></td><td>エージェントがアカウントの上限に達すると、タスクは一時停止します。後で再開するか、未完了の作業を別のエージェントに移せます。</td></tr>
  <tr><td><b>プランナーの選択肢</b></td><td>追加の API キーなしで、対応しているコーディングエージェントを使って計画することも、API プロバイダーを使うこともできます。プランナーはリポジトリを読みます。変更は計画内のタスクを通じて行われます。</td></tr>
  <tr><td><b>インターフェース</b></td><td>デスクトップアプリ、ターミナル UI、VS Code 拡張機能、CLI、ローカル API を使えます。</td></tr>
  <tr><td><b>スキル</b></td><td>チームの指示をリポジトリのスキルとして共有できます。プランナーはそれを、ランナーを問わずタスクに付けます。</td></tr>
</table>

## デスクトップアプリのダウンロード

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/desktop-run-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/desktop-run-light.png">
    <img src="assets/readme/desktop-run-light.png" width="900" alt="The Ordewell desktop app showing a plan graph of six tasks in three stages. The three stage 1 tasks are running side by side, on Claude Code, Codex and GitHub Copilot CLI, each with its own model and effort; the later stages wait for them. The plan list sits on the right.">
  </picture>
  <br>
  <sub>Ordewell デスクトップアプリ。</sub>
</p>

お使いのコンピューター用のインストーラーは、[ordewell.ai/download](https://ordewell.ai/download) から、または最新リリースから直接入手できます。

| OS | ダウンロード |
|---|---|
| macOS、Apple シリコン | [Ordewell-mac-arm64.dmg](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-mac-arm64.dmg) |
| macOS、Intel | [Ordewell-mac-x64.dmg](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-mac-x64.dmg) |
| Windows | [Ordewell-win-x64.exe](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-win-x64.exe) |
| Linux | [Ordewell-linux-x64.AppImage](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-linux-x64.AppImage) または [Ordewell-linux-x64.deb](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-linux-x64.deb) |
| チェックサム | [SHA256SUMS](https://github.com/ordewell/ordewell/releases/latest/download/SHA256SUMS) |

1つのコマンドでインストールすることもできます。このコマンドは適切なインストーラーを選び、インストール前にリリースのチェックサムと照合します。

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

パッケージマネージャーを使う場合（そのパッケージマネージャーでリリースが公開された後）：

```bash
brew install --cask ordewell/tap/ordewell-desktop   # macOS
winget install Ordewell.Ordewell                    # Windows
```

公式の macOS インストーラーは Developer ID で署名され、Apple の公証を受けています。Windows インストーラーは **Alessandro Costanzo Ciano** が署名しています。macOS と Windows のビルドはアプリ内アップデートに対応しています。Linux では次のリリースをインストールしてアップデートします。新しい証明書の評価が蓄積されるまでの間は、Windows SmartScreen が警告を表示することがあります。各プラットフォーム、チェックサム、アップデートについては[デスクトップガイド](docs/desktop/README.md#install)で説明しています。

winget への最初の申請は Microsoft の審査待ちです。利用できるようになるまでは、上記のインストーラーを使ってください。デスクトップアプリに Node.js は不要です。

## ターミナルアプリのインストール

```bash
# macOS and Linux: a standalone binary, no Node.js needed
curl -fsSL https://ordewell.ai/install.sh | sh

# Homebrew
brew install ordewell/tap/ordewell

# npm: Windows, Alpine Linux, or if you prefer it (Node.js 20.3 or newer)
npm install -g ordewell
```

`ordewell update` は、どの方法でインストールした場合でも Ordewell をアップグレードします。別のフォルダへのインストールやアンインストールなど、インストーラーのオプションを確認するには、`curl -fsSL https://ordewell.ai/install.sh | sh -s -- --help` を実行してください。

**Windows では**、npm でインストールしてください。[Git for Windows](https://gitforwindows.org/) が必要です。ターミナル UI はネイティブに動作します。マウス操作と貼り付けには Node.js 22.17 以上が必要です。[プラットフォームに関する注意事項](https://ordewell.ai/docs#platforms)を参照してください。

### VS Code

[Marketplace](https://marketplace.visualstudio.com/items?itemName=ordewell.ordewell) から Ordewell をインストールしてください。Cursor、Windsurf、VSCodium では [Open VSX](https://open-vsx.org/extension/ordewell/ordewell) から入手できます。

### 動作要件

インストール済みでサインインしている[対応コーディングエージェント](https://ordewell.ai/docs#runners)、または組み込みランナー用のプロバイダーの API キーが必要です。git は任意ですが、2.38 以上を推奨します。その場合、タスクはそれぞれ専用の worktree で実行されます。git がない場合は、あなたのフォルダ内で直接実行されます。Ordewell が書く各コミットの末尾には `Planned-with: Ordewell` トレーラーが付きます。これはデフォルトで有効で、`ordewell trailer off` でオフに、`ordewell trailer on` でオンに戻せます。このトレーラーを書き込む最初のマージでは、その確認画面で一度だけそのことが通知されます。エージェント自身が作成したコミットには付きません。

## クイックスタート

**デスクトップアプリ**：Ordewell を開き、**Open folder…** を選び（またはプロジェクトのフォルダをウィンドウにドロップし）、プランナーに目標を入力します。ウェルカムウィンドウには、見つかったエージェントと、それぞれがサインイン済みかどうかが表示されます。[デスクトップガイド](docs/desktop/README.md)を参照してください。

**ターミナル**：プロジェクトで `ordewell` を実行してターミナル UI を開き、目標を入力します。インストール済みのコーディングエージェントを見つけ、その中で最初にサインイン済みのエージェントで計画するので、設定は不要です。`/planner` と `/runners` で選択を変更できます。

**VS Code**：プロジェクトのフォルダと Ordewell パネルを開き、目標を入力します。セットアップについては[拡張機能ガイド](packages/vscode/README.md)を参照してください。

Ordewell は、スクリプトから使うための[コマンドラインのワークフロー](https://ordewell.ai/docs#first-plan)にも対応しています。

Cursor や Zed などの MCP クライアントから使うには、[Ordewell over MCP](docs/mcp.md) を参照してください。

試してみましたか？[初回実行がどうだったか教えてください](https://github.com/ordewell/ordewell/discussions/115)。

## 仕組み

実行は[初回実行](#初回実行で起きること)の手順に従います。自動実行と自動マージはデフォルトでオフです。計画中に、調査タスクは計画を実行する前に開始でき、スクリプトタスクは実行設定に従って同意のもとで実行できます。[実行設定](https://ordewell.ai/docs#run-settings)を参照してください。

プランナーは読み取りだけを行います。タスクはあなたの権限で、計画が割り当てたモードで実行されます。Full と Guarded では、タスクのエージェントは Ordewell 自身のデーモンを含め、あなたがアクセスできるものすべてにアクセスできます。読み取り専用のタスクは隔離された状態で実行されます。各部分が何に触れられるかは [SECURITY.md](SECURITY.md#what-each-part-can-touch) を、あわせて[タスクのエージェントがアクセスできる範囲](SECURITY.md#what-a-tasks-agent-can-reach)を参照してください。git リポジトリがない場合や分離を無効にした場合、タスクはワークスペースを共有します。一部のファイルは worktree 間で共有することもできます。詳しくは[分離と引き継ぎ](https://ordewell.ai/docs#isolation)を参照してください。

## ドキュメント

[ドキュメント](https://ordewell.ai/docs)では、プランナーのオプション、スキル、コマンド、設定、プラットフォームに関する注意事項を扱っています。[デスクトップガイド](docs/desktop/README.md)では、アプリのインストール、ウィンドウ、設定について説明しています。設計上の決定は、却下された選択肢も含めて[アーキテクチャ決定記録](docs/adr/)に記録されており、[CONTEXT.md](CONTEXT.md) がプロジェクトの用語を定義しています。プランナーとランナーがそれぞれモデルと認証情報をどう取得するかは、[プランナーとランナー](docs/planners-and-runners.md)を参照してください。独自のプランナースキルやタスクスキルを書くには、[スキルガイド](docs/skills.md)を参照してください。Codex のサンドボックスがお使いのマシンで起動しない場合は、[トラブルシューティング](docs/troubleshooting.md)を参照してください。公開版ではオフになっている実験的なコンテナモードについては、[コンテナでのタスク実行](docs/containers.md)を参照してください。

## コントリビューション

コントリビューションを歓迎します。ビルドの順序とプロジェクトの構成については [CONTRIBUTING.md](CONTRIBUTING.md) をお読みください。セキュリティの問題は、公開のトラッカーではなく [SECURITY.md](SECURITY.md) を通じて報告してください。

始めるのに適しているのは、[good first issue](https://github.com/ordewell/ordewell/issues?q=is%3Aopen+label%3A%22good+first+issue%22) ラベルの付いた issue と、協力を募集している[ランナー連携](https://github.com/ordewell/ordewell/issues?q=is%3Aopen+label%3A%22runner+integration%22)です。

## 謝辞

grilling、spec、architecture、TDD の各スキルは、[Matt Pocock のスキル](https://github.com/mattpocock/skills)（MIT）を改変したものです。

## Ordewell が送信するもの

Ordewell は毎日アップデートを確認します。一度だけ通知を表示した後、バージョンとランダムなインストール ID を ordewell.ai に送信し、それ以外は何も送信しません。デスクトップアプリも同じ毎日の確認を送信します。応答に新しいリリースが含まれている場合、デスクトップアプリ、ターミナル UI、VS Code、ターミナルのコマンドは、アップデートするまでそのことを表示します。`ordewell update` と `/update` はアップデートを実行します。これらは ordewell.ai に何も送信しません。確認をオフにするには、`ORDEWELL_NO_VERSION_CHECK=1` または `DO_NOT_TRACK=1` を設定するか、デスクトップアプリの Settings で **Check for new versions** をオフにするか、VS Code でこの拡張機能のテレメトリーをオフにしてください。[バージョン確認の詳細](https://ordewell.ai/docs#version-check)を参照してください。

あなたのマシンで、ある実行がすべてのタスクの合格で初めて終わったとき、ターミナル UI、デスクトップアプリ、または VS Code が、どうだったかを一度だけ尋ねます。その際、[フィードバック用のディスカッション](https://github.com/ordewell/ordewell/discussions/115)とリポジトリへのリンクが表示されます。これは何も送信しません。ブラウザーが開くのはリンクを選んだときだけです。このことは `~/.ordewell/first-run-feedback.json` に記録されるため、そのマシンで再び表示されることはなく、CI やヘッドレスのコマンドでも表示されません。オフにするには `ORDEWELL_NO_FEEDBACK_NOTICE=1` を設定してください。

署名済みのデスクトップビルドは GitHub Releases から自身のアップデートをダウンロードし、GitHub に接続するのはあなたが求めたとき、つまり **Update** を押すか **Check for updates…** を選んだときだけです。デスクトップガイドの[アップデート](docs/desktop/README.md#updates)を参照してください。

各モデルのコンテキストサイズ、料金、機能を表示するために、Ordewell は [models.dev](https://models.dev) から公開のモデルカタログを取得します。これはあなたやあなたの作業に関するデータを含まない、単純なリクエストです。`ORDEWELL_NO_MODELS_DEV=1` を設定するとオフになり、代わりに Ordewell に同梱されたスナップショットが使われます。

Ordewell は 1.0 より前の段階にあるため、マイナーリリースにも破壊的変更が含まれることがあります。アップグレードの前に[変更履歴](CHANGELOG.md)をお読みください。

## ライセンス

Ordewell は [Apache License 2.0](LICENSE) の下でライセンスされています。Ordewell の名称とロゴはこのライセンスの対象外です。[NOTICE](NOTICE) を参照してください。
