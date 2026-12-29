<!-- Translated from README.md at 7a3cc78a73ec0524e0f5d4bd6a7a4e4ee73f0cc1 on 2026-12-27. -->

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/logo-dark.png">
    <img src="assets/readme/logo-light.png" width="380" alt="Ordewell">
  </picture>
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.id.md">Bahasa Indonesia</a> · <a href="README.bn.md">বাংলা</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.ru.md">Русский</a> · <a href="README.uk.md">Українська</a> · <a href="README.pl.md">Polski</a>
</p>

Это русский перевод файла README.md. При расхождениях приоритет имеет английская версия.

<p align="center">
  <a href="https://ordewell.ai"><strong>Сайт</strong></a> ·
  <a href="https://ordewell.ai/docs">Документация</a> ·
  <a href="https://ordewell.ai/news">Новости</a>
  <br>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" alt="Лицензия: Apache 2.0"></a>
  <a href="https://www.npmjs.com/package/@ordewell/cli"><img src="https://img.shields.io/npm/v/@ordewell/cli" alt="npm"></a>
  <a href="https://github.com/ordewell/ordewell/actions/workflows/ci.yml"><img src="https://github.com/ordewell/ordewell/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/ordewell/ordewell/stargazers"><img src="https://img.shields.io/github/stars/ordewell/ordewell?style=flat" alt="Звёзды на GitHub"></a>
  <a href="https://glama.ai/mcp/servers/ordewell/ordewell"><img src="https://glama.ai/mcp/servers/ordewell/ordewell/badges/score.svg" alt="MCP-сервер Ordewell на Glama"></a>
</p>

<p align="center">
  Ordewell — оркестратор агентов с открытым исходным кодом для компьютера, терминала
  и VS Code. Задайте одну большую цель. Planner составит план, а Claude Code, Codex и
  другие агенты для разработки параллельно выполнят отдельные задачи, каждую задачу
  с кодом в своём git worktree. Вы проверите результат и сольёте изменения.
</p>

<p align="center">
  Правьте план, назначайте каждой задаче своего агента или поручите крупную задачу отдельному Planner.
</p>

<p align="center">
  <a href="https://ordewell.ai/terminal#watch"><img src="assets/readme/hero-plan-to-run.webp" width="800" alt="Ordewell в терминале. Из одной цели получаются четыре задачи для Claude Code, Codex и OpenCode. Агенты работают параллельно и исправляют ошибку, выявленную проверкой. После слияния веб-страница готова."></a>
</p>

| Интерфейс | Установка |
|---|---|
| Настольное приложение | [Скачать для macOS, Windows или Linux](https://ordewell.ai/download) |
| Терминал | `curl -fsSL https://ordewell.ai/install.sh \| sh` (macOS и Linux, для Windows [используйте npm](#установка-в-терминале)) |
| VS Code | `code --install-extension ordewell.ordewell` |
| Nix / NixOS | `nix profile install github:ordewell/ordewell` — [настольное приложение и CLI](#nix-и-nixos) |
| iPhone | [App Store](https://apps.apple.com/app/id6852482132): следите за агентами на своём компьютере и управляйте ими |

**Для работы нужен** установленный агент, например Claude Code или Codex, с активным
входом в учётную запись либо API-ключ провайдера. Учётная запись и ключ Ordewell не нужны.

Ещё нет агента? Команда `npx ordewell demo` покажет весь процесс в терминале без агента и авторизации.

## Первый запуск

1. Откройте проект в Ordewell. Вы увидите, какие агенты найдены и где вы уже вошли
   в учётную запись. Выберите Planner и Runner для задач, затем введите цель.
2. Planner изучит репозиторий в режиме чтения, задаст уточняющие вопросы и составит
   план с зависимостями, агентом и моделью для каждой задачи.
3. Отредактируйте и запустите план. Независимые задачи выполняются параллельно.
   В репозитории Git у каждой задачи своя ветка и свой Worktree.
4. Для успешного завершения нужен отчёт агента или нулевой код выхода скрипта.
   Проверьте diff и решите, влить ли изменения в свою ветку или отбросить их.

[Настольное приложение](#настольное-приложение), [терминал](#установка-в-терминале),
[VS Code](#vs-code) и командная строка используют одни и те же планы, Runner и настройки.
Доступные версии и списки изменений см. в
[опубликованных релизах](https://github.com/ordewell/ordewell/releases).

## Почему Ordewell

1. **План можно изменить.** До запуска задачи можно изменить её Prompt, зависимости,
   агента, модель, глубину рассуждений и режим. В настольном приложении план можно
   представить в виде списка или графа.
2. **У каждой задачи свой агент.** В одном плане можно совместить Claude Code, Codex,
   OpenCode и ещё 11 агентов. Если вы уже вошли в учётную запись агента, дополнительный
   API-ключ не нужен. См. [поддерживаемые агенты](docs/planners-and-runners.md#supported-agents).
3. **Параллельная работа с учётом зависимостей.** Задачи ждут нужных им результатов.
   При конфликте слияния Ordewell сначала попробует разрешить его сам.
   Вне репозитория Git все задачи работают в общей папке.
4. **Результат нужно подтвердить.** Даже при нулевом коде выхода отсутствие отчёта
   агента означает сбой. Вторую модель для оценки не вызывают. Цикл проверки и
   исправления продолжается до успеха или исчерпания числа попыток.
5. **Вы решаете, что автоматизировать.** По умолчанию вы запускаете план, отвечаете
   в контрольных точках и выполняете слияние. Включите автозапуск, автоматическое
   слияние и Supervisor в режиме Act, чтобы Ordewell сам запускал план и сливал
   изменения. При конфликте он оставит рабочее дерево как есть и дождётся вас.

## Возможности

<table>
  <tr><td><b>Помимо кода</b></td><td>Добавляйте в план исследования в режиме чтения, операции и скрипты, на запуск которых вы дали согласие.</td></tr>
  <tr><td><b>Управление запуском</b></td><td>Следите за работой в реальном времени, читайте отчёты и выбирайте, автоматизировать ли выполнение и слияние.</td></tr>
  <tr><td><b>Изоляция через Worktree</b></td><td>Запускайте задачи разработки в отдельных Worktree Git, затем проверяйте и сливайте изменения. Worktree разделяет изменения, но не ограничивает доступ. Подробнее о <a href="SECURITY.md#what-a-tasks-agent-can-reach">правах агента</a> и <a href="https://ordewell.ai/docs#isolation">изоляции и передаче результатов</a>.</td></tr>
  <tr><td><b>Лимиты</b></td><td>Когда агент исчерпывает лимит учётной записи, задачи приостанавливаются. Продолжите позже или передайте оставшуюся работу другому агенту.</td></tr>
  <tr><td><b>Выбор Planner</b></td><td>Планируйте с помощью поддерживаемого агента без дополнительного API-ключа или через API провайдера. Planner читает репозиторий. Изменения вносят задачи плана.</td></tr>
  <tr><td><b>Интерфейсы</b></td><td>Настольное приложение, терминал, расширение VS Code, CLI и локальный API.</td></tr>
  <tr><td><b>Skills</b></td><td>Храните инструкции команды в Skills репозитория. Planner прикрепит их к задачам для разных Runner.</td></tr>
</table>

## Настольное приложение

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/desktop-own-plan-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/desktop-own-plan-light.webp">
    <img src="assets/readme/desktop-own-plan-light.webp" width="900" alt="В настольном приложении Ordewell выполняются четыре из семи задач. У первой задачи по построению карты маршрутов есть свой план. Claude Code, Codex и OpenCode последовательно завершают четыре задачи. Карточка сворачивается, весь план выполнен.">
  </picture>
  <br>
  <sub>У крупной задачи может быть собственный Planner. Откройте задачу, чтобы увидеть её план.</sub>
</p>

Скачайте установщик с [ordewell.ai/download](https://ordewell.ai/download)
или напрямую из последнего релиза.

| ОС | Скачать |
|---|---|
| macOS, Apple silicon | [Ordewell-mac-arm64.dmg](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-mac-arm64.dmg) |
| macOS, Intel | [Ordewell-mac-x64.dmg](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-mac-x64.dmg) |
| Windows | [Ordewell-win-x64.exe](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-win-x64.exe) |
| Linux | [Ordewell-linux-x64.AppImage](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-linux-x64.AppImage) или [Ordewell-linux-x64.deb](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-linux-x64.deb) |
| Контрольные суммы | [SHA256SUMS](https://github.com/ordewell/ordewell/releases/latest/download/SHA256SUMS) |

Установка одной командой, Homebrew, winget, подписи и обновления описаны в
[руководстве по настольному приложению](docs/desktop/README.md#install).

## Установка в терминале

```bash
# macOS и Linux, отдельный исполняемый файл без зависимости от Node.js
curl -fsSL https://ordewell.ai/install.sh | sh

# Homebrew
brew install ordewell/tap/ordewell

# npm для Windows, Alpine Linux и других систем по желанию (Node.js 20.3 или новее)
npm install -g ordewell
```

`ordewell update` обновляет Ordewell при любом способе установки. Список параметров
установщика, включая выбор папки и удаление, доступен по команде
`curl -fsSL https://ordewell.ai/install.sh | sh -s -- --help`.

**В Windows** установите приложение через npm. Понадобится [Git для Windows](https://gitforwindows.org/).
Терминальный интерфейс работает в самой Windows. Для поддержки мыши и вставки нужен
Node.js 22.17 или новее. См. [особенности платформ](https://ordewell.ai/docs#platforms).

### Nix и NixOS

В репозитории есть `flake.nix`, который собирает настольное приложение
(Electron) и терминальное приложение (CLI и TUI) из исходников для
`x86_64-linux` и `aarch64-linux`.

```bash
# Установить настольное приложение (пакет по умолчанию)
nix profile install github:ordewell/ordewell
# или из локальной копии репозитория:
nix profile install .#ordewell-desktop

# Установить CLI/TUI:
nix profile install github:ordewell/ordewell#ordewell

# Запустить настольное приложение или CLI без установки:
nix run github:ordewell/ordewell
nix run github:ordewell/ordewell#ordewell -- demo
```

Чтобы добавить Ordewell в конфигурацию NixOS, подключите этот репозиторий как
flake-вход и добавьте пакет в `environment.systemPackages`:

```nix
{
  inputs.ordewell.url = "github:ordewell/ordewell";

  outputs = { self, nixpkgs, ordewell, ... }:
    let system = "x86_64-linux"; # или aarch64-linux
    in {
      nixosConfigurations.your-host = nixpkgs.lib.nixosSystem {
        inherit system;
        modules = [
          ({ pkgs, ... }: {
            environment.systemPackages = [
              ordewell.packages.${system}.default # настольное приложение
              # или ordewell.packages.${system}.ordewell для CLI/TUI
            ];
          })
        ];
      };
    };
}
```

Настольный пакет использует Electron из nixpkgs и включает локальный демон,
пакет CLI включает Node.js 22. Оба добавляют `bubblewrap` (`bwrap`) в `PATH`
для песочницы read-only задач. `ordewell update` не может заменить копию,
управляемую Nix, в store только для чтения: обновляйте через
`nix profile upgrade` или обновляя flake-вход и пересобирая конфигурацию.
На Wayland запуск настольного приложения с `NIXOS_OZONE_WL=1` включает
нативный backend Wayland.

### VS Code

Установите Ordewell из [Marketplace](https://marketplace.visualstudio.com/items?itemName=ordewell.ordewell).
Для Cursor, Windsurf и VSCodium используйте [Open VSX](https://open-vsx.org/extension/ordewell/ordewell).

### Требования

Установите [поддерживаемого агента](https://ordewell.ai/docs#runners) и войдите в
учётную запись или укажите API-ключ провайдера для встроенного Runner. Git необязателен.
Рекомендуем версию 2.38 или новее, чтобы задачи выполнялись в отдельных Worktree.
Без Git они работают прямо в вашей папке. По умолчанию Ordewell добавляет строку
`Planned-with: Ordewell` в конец своих коммитов. Команда `ordewell trailer off`
отключает её, а `ordewell trailer on` включает обратно. При первом слиянии, которое
добавит эту строку, вы увидите предупреждение в окне подтверждения. В коммиты
самого агента строка не добавляется.

## Быстрый старт

**Настольное приложение.** Запустите Ordewell, выберите **Open folder…** или
перетащите папку проекта в окно. Введите цель в Planner. На начальном экране
видны найденные агенты и состояние входа в учётную запись для каждого.
См. [руководство](docs/desktop/README.md).

**Терминал.** Выполните `ordewell` в папке проекта, чтобы открыть терминальный
интерфейс, и введите цель. Ordewell найдёт установленных агентов и поручит
планирование первому из тех, где вы уже авторизованы. Ничего настраивать не нужно.
Изменить выбор можно командами `/planner` и `/runners`.

**VS Code.** Откройте папку проекта и панель Ordewell, затем введите цель.
Настройка описана в [руководстве по расширению](packages/vscode/README.md).

Для скриптов доступны [команды CLI](https://ordewell.ai/docs#first-plan).
О работе с MCP-клиентами, например Cursor и Zed, читайте в разделе
[Ordewell через MCP](docs/mcp.md). О запуске и наблюдении за выполнением на другой
машине по SSH см. [удалённое управление](docs/remote.md).

Уже попробовали? [Расскажите о первом запуске](https://github.com/ordewell/ordewell/discussions/115).

## Как это работает

Этапы работы описаны в разделе [Первый запуск](#первый-запуск).
Автозапуск и автоматическое слияние по умолчанию отключены. Исследовательские
задачи могут начаться ещё во время планирования, а скрипты могут выполняться с
вашего согласия в соответствии с [настройками запуска](https://ordewell.ai/docs#run-settings).

Planner имеет доступ только для чтения. Задачи выполняются от вашего имени в
режиме, указанном в плане. В режимах Full и Guarded агенту доступно всё, что
доступно вам, включая Daemon Ordewell. Задачи в режиме чтения выполняются в
изолированной среде. Подробнее об [ограничениях компонентов](SECURITY.md#what-each-part-can-touch)
и [правах агента](SECURITY.md#what-a-tasks-agent-can-reach).
Без репозитория Git или при отключённой изоляции задачи работают в общем Workspace.
Некоторые файлы могут быть общими для нескольких Worktree. Подробнее об
[изоляции и передаче результатов](https://ordewell.ai/docs#isolation).

## Документация

В [документации](https://ordewell.ai/docs) описаны параметры Planner, Skills,
команды, настройки и особенности платформ. Установка настольного приложения,
его окно и настройки разобраны в [руководстве](docs/desktop/README.md).
[Архитектурные решения](docs/adr/) включают и отклонённые варианты.
[CONTEXT.md](CONTEXT.md) содержит словарь проекта. О том, как Planner и Runner
получают модели и учётные данные, читайте в разделе [Planner и Runner](docs/planners-and-runners.md).
Для создания своих Skills для Planner или задач см. [руководство по Skills](docs/skills.md).
Если на вашем компьютере не запускается Sandbox Codex, см. [устранение неполадок](docs/troubleshooting.md).
[Запуск задач в контейнерах](docs/containers.md) пока экспериментальный
и отключён в опубликованных версиях.

## Как помочь проекту

Будем рады вашему участию. Порядок сборки и структура проекта описаны в
[CONTRIBUTING.md](CONTRIBUTING.md). Об уязвимостях сообщайте по инструкции
в [SECURITY.md](SECURITY.md), не публикуйте их в открытом трекере.

Для начала подойдут задачи с меткой
[good first issue](https://github.com/ordewell/ordewell/issues?q=is%3Aopen+label%3A%22good+first+issue%22)
и открытые для участия [интеграции Runner](https://github.com/ordewell/ordewell/issues?q=is%3Aopen+label%3A%22runner+integration%22).

## Благодарности

Skills для уточняющих вопросов, спецификаций, архитектуры и TDD созданы на основе
[Skills Мэтта Покока](https://github.com/mattpocock/skills) (MIT).

## Какие данные отправляет Ordewell

[Список сетевых запросов Ordewell](docs/what-ordewell-sends.md) объясняет, как отключить каждый из них.

До версии 1.0 даже минорные релизы могут нарушать совместимость.
Перед обновлением прочитайте [список изменений](CHANGELOG.md).

## Лицензия

Ordewell распространяется по [лицензии Apache 2.0](LICENSE).
На название и логотипы Ordewell эта лицензия не распространяется. См. [NOTICE](NOTICE).
