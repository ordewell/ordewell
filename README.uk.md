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

Це український переклад файлу README.md. У разі розбіжностей чинною є англійська версія.

<p align="center">
  <a href="https://ordewell.ai"><strong>Сайт</strong></a> ·
  <a href="https://ordewell.ai/docs">Документація</a> ·
  <a href="https://ordewell.ai/news">Новини</a>
  <br>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" alt="License: Apache 2.0"></a>
  <a href="https://www.npmjs.com/package/@ordewell/cli"><img src="https://img.shields.io/npm/v/@ordewell/cli" alt="npm"></a>
  <a href="https://github.com/ordewell/ordewell/actions/workflows/ci.yml"><img src="https://github.com/ordewell/ordewell/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/ordewell/ordewell/stargazers"><img src="https://img.shields.io/github/stars/ordewell/ordewell?style=flat" alt="GitHub stars"></a>
  <a href="https://glama.ai/mcp/servers/ordewell/ordewell"><img src="https://glama.ai/mcp/servers/ordewell/ordewell/badges/score.svg" alt="Ordewell MCP server on Glama"></a>
</p>

<p align="center">
  Ordewell — оркестратор агентів із відкритим кодом для комп’ютера, термінала
  та VS Code. Сформулюйте велику мету. Planner складе план, а Claude Code, Codex та
  інші агенти програмування паралельно виконають окремі завдання, кожне завдання
  з кодом у власному git worktree. Ви перевірите й об’єднаєте зміни.
</p>

<p align="center">
  Редагуйте план, призначайте кожному завданню свого агента або доручіть
  окремому Planner скласти план для великого завдання.
</p>

<p align="center">
  <a href="https://ordewell.ai/terminal#watch"><img src="assets/readme/hero-plan-to-run.webp" width="800" alt="Ordewell у терміналі. Claude Code, Codex та OpenCode одночасно виконують чотири завдання для однієї мети. Після виправлення помилки перевірка проходить успішно. Результат об’єднання змін — готова вебсторінка."></a>
</p>

| Де працювати | Як установити |
|---|---|
| Настільний застосунок | [Завантажити для macOS, Windows або Linux](https://ordewell.ai/download) |
| Термінал | `curl -fsSL https://ordewell.ai/install.sh \| sh` (macOS і Linux, у Windows [скористайтеся npm](#установлення-в-терміналі)) |
| VS Code | `code --install-extension ordewell.ordewell` |
| iPhone | [App Store](https://apps.apple.com/app/id6852482132): стежте за агентами на власному комп’ютері та керуйте ними |

**Вам знадобиться** встановлений агент програмування, наприклад Claude Code чи Codex,
з активним входом в обліковий запис або API-ключ провайдера. Обліковий запис і ключ Ordewell не потрібні.

Ще не маєте агента? `npx ordewell demo` покаже в терміналі повний цикл роботи Ordewell без агента й авторизації.

## Перший запуск

1. Відкрийте проєкт в Ordewell. У списку знайдених агентів видно, де ви вже ввійшли в обліковий запис.
   Виберіть Planner і потрібні Runner, потім введіть мету.
2. Planner читає репозиторій, не змінюючи його, ставить уточнювальні запитання та складає план.
   У ньому кожне завдання має залежності, агента й модель.
3. Відредагуйте та запустіть план. Незалежні завдання виконуються паралельно.
   У репозиторії git кожне має свою гілку й окремий Worktree.
4. Успіх завдання має підтвердити звіт агента або успішне завершення скрипту.
   Перегляньте diff і об’єднайте зміни зі своєю гілкою або відкиньте їх.

Працюйте в [настільному застосунку](#завантаження-настільного-застосунку),
[терміналі](#установлення-в-терміналі), [VS Code](#vs-code) чи командному рядку.
Усі інтерфейси мають спільні плани, Runner та налаштування.
Доступні для встановлення версії та опис змін див. у [релізах](https://github.com/ordewell/ordewell/releases).

## Чому Ordewell

1. **План можна редагувати.** До запуску змініть Prompt, залежності, агента, модель,
   рівень зусиль або режим будь-якого завдання. Настільний застосунок показує план списком або графом.
2. **Кожному завданню свій агент.** Поєднуйте в одному плані Claude Code, Codex, OpenCode
   та ще 11 агентів. Після входу в обліковий запис агента додатковий API-ключ не потрібен.
   Див. [список агентів](docs/planners-and-runners.md#supported-agents).
3. **Узгоджена паралельна робота.** Завдання чекають на виконання своїх залежностей.
   Якщо під час злиття виникне конфлікт, Ordewell спробує розв’язати його, перш ніж звертатися до вас.
   Без репозиторію git усі завдання працюють в одній папці.
4. **Підтверджений результат.** Якщо агент завершив роботу без звіту, завдання провалено навіть за нульового коду виходу.
   Інша модель цього не оцінює. Цикли перевірки й виправлення тривають до успіху або до вичерпання спроб.
5. **Ви обираєте ступінь автономності.** За замовчуванням ви запускаєте план, відповідаєте в контрольних точках
   та об’єднуєте зміни. Увімкніть автозапуск, автоматичне злиття й режим Act для Supervisor,
   щоб Ordewell робив це самостійно. Якщо конфлікт злиття не вдасться усунути, він залишить робоче дерево без змін і зачекає на вас.

## Можливості

<table>
  <tr><td><b>Великі цілі</b></td><td>Planner може передати велику частину мети окремому Planner із власним планом, який можна відкрити. Увімкнено за замовчуванням. Досягнувши свого ліміту токенів, кожен такий Planner зупиняється й запитує вас. Див. <a href="https://ordewell.ai/docs#nested-plans">вкладені плани</a>.</td></tr>
  <tr><td><b>Поза межами коду</b></td><td>Поряд із програмуванням плануйте дослідження лише для читання, операційні завдання та скрипти, які потребують вашої згоди.</td></tr>
  <tr><td><b>Керування запуском</b></td><td>Стежте за завданнями наживо, читайте звіти й вирішуйте, чи автоматизувати виконання та злиття.</td></tr>
  <tr><td><b>Ізоляція через Worktree</b></td><td>Виконуйте завдання програмування в окремих git Worktree, а потім перевіряйте й об’єднуйте зміни. Worktree розділяє зміни, але не обмежує доступ. Див. <a href="SECURITY.md#what-a-tasks-agent-can-reach">до чого має доступ агент</a> та <a href="https://ordewell.ai/docs#isolation">ізоляцію й передавання результатів</a>.</td></tr>
  <tr><td><b>Ліміти використання</b></td><td>Коли агент вичерпає ліміт облікового запису, завдання призупиняться. Відновіть роботу пізніше або передайте її іншому агенту.</td></tr>
  <tr><td><b>Вибір Planner</b></td><td>Виберіть підтримуваного агента без додаткового API-ключа або провайдера API. Planner читає репозиторій. Зміни вносять виконавці завдань плану.</td></tr>
  <tr><td><b>Інтерфейси</b></td><td>Настільний застосунок, термінальний інтерфейс, розширення VS Code, CLI чи локальний API.</td></tr>
  <tr><td><b>Skills</b></td><td>Зберігайте інструкції команди як Skills у репозиторії. Planner додає їх до завдань для різних Runner.</td></tr>
</table>

## Завантаження настільного застосунку

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/desktop-own-plan-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/desktop-own-plan-light.webp">
    <img src="assets/readme/desktop-own-plan-light.webp" width="900" alt="У настільному застосунку Ordewell чотири із семи завдань виконуються. Перше завдання «Створити мапу стежок» відкривається з власним планом. Claude Code, Codex та OpenCode послідовно виконують чотири завдання. Картка згортається, увесь план виконано.">
  </picture>
  <br>
  <sub>Велике завдання може мати власний Planner. Відкрийте завдання, щоб побачити його план.</sub>
</p>

Завантажте інсталятор для свого комп’ютера з [ordewell.ai/download](https://ordewell.ai/download)
або безпосередньо з останнього релізу.

| ОС | Завантажити |
|---|---|
| macOS, Apple silicon | [Ordewell-mac-arm64.dmg](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-mac-arm64.dmg) |
| macOS, Intel | [Ordewell-mac-x64.dmg](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-mac-x64.dmg) |
| Windows | [Ordewell-win-x64.exe](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-win-x64.exe) · `winget install ordewell` |
| Linux | [Ordewell-linux-x64.AppImage](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-linux-x64.AppImage) або [Ordewell-linux-x64.deb](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-linux-x64.deb) |
| Контрольні суми | [SHA256SUMS](https://github.com/ordewell/ordewell/releases/latest/download/SHA256SUMS) |

Встановлення однією командою, Homebrew, winget, підписування й оновлення описано в
[посібнику для настільного застосунку](docs/desktop/README.md#install).

## Установлення в терміналі

```bash
# macOS і Linux — автономний виконуваний файл, Node.js не потрібен
curl -fsSL https://ordewell.ai/install.sh | sh

# Homebrew
brew install ordewell/tap/ordewell

# npm для Windows, Alpine Linux або за бажанням (Node.js 20.3 чи новіша версія)
npm install -g ordewell
```

Команда `ordewell update` оновить Ordewell незалежно від способу встановлення.
Щоб дізнатися про параметри інсталятора, зокрема вибір іншої папки чи видалення, виконайте
`curl -fsSL https://ordewell.ai/install.sh | sh -s -- --help`.

**У Windows** установіть через npm. Якщо PowerShell повідомляє, що виконання сценаріїв
вимкнено, вводьте `npm.cmd` і `ordewell.cmd` або скористайтеся командним рядком. Потрібен [Git for Windows](https://gitforwindows.org/).
Термінальний інтерфейс працює безпосередньо у Windows. Для миші й вставлення з буфера обміну
потрібен Node.js 22.17 або новіший. Див. [особливості платформ](https://ordewell.ai/docs#platforms).

### VS Code

Установіть Ordewell із [Marketplace](https://marketplace.visualstudio.com/items?itemName=ordewell.ordewell).
Для Cursor, Windsurf чи VSCodium завантажте його з [Open VSX](https://open-vsx.org/extension/ordewell/ordewell).

### Вимоги

Потрібен установлений [підтримуваний агент](https://ordewell.ai/docs#runners) з активним входом
або API-ключ провайдера для вбудованого Runner. git необов’язковий. Рекомендуємо версію 2.38
або новішу, щоб кожне завдання мало свій Worktree. Без git завдання виконуються прямо у вашій папці.
За замовчуванням Ordewell додає в кінець кожного власного коміту рядок `Planned-with: Ordewell`.
Команда `ordewell trailer off` вимикає цю функцію, а `ordewell trailer on` вмикає її знову.
Повідомлення про це з’явиться один раз під час підтвердження першого злиття з таким рядком.
До комітів самих агентів рядок не додається.

## Швидкий старт

**Настільний застосунок.** Відкрийте Ordewell, виберіть **Open folder…** або перетягніть папку проєкту
у вікно й введіть мету в Planner. На екрані привітання видно знайдених агентів і стан входу в облікові записи.
Див. [посібник для настільного застосунку](docs/desktop/README.md).

**Термінал.** Виконайте `ordewell` у папці проєкту й введіть мету в термінальному інтерфейсі.
Ordewell знаходить установлених агентів і доручає планування першому, для якого ви вже ввійшли в обліковий запис.
Додаткових налаштувань не потрібно. Команди `/planner` і `/runners` змінюють цей вибір.

**VS Code.** Відкрийте папку проєкту та панель Ordewell, потім введіть мету.
Налаштування описано в [посібнику для розширення](packages/vscode/README.md).

Для скриптів Ordewell також підтримує [роботу з командного рядка](https://ordewell.ai/docs#first-plan).
Для клієнтів MCP, зокрема Cursor і Zed, див. [Ordewell через MCP](docs/mcp.md).
Щоб запускати завдання на іншому комп’ютері через SSH або стежити за ними, див. [віддалене керування](docs/remote.md).

Користуєтеся Ordewell? [Розкажіть, що ви з ним запускаєте](https://github.com/ordewell/ordewell/discussions/987).

## Як це працює

Кожен запуск повторює [етапи першого запуску](#перший-запуск).
Автозапуск і автоматичне злиття за замовчуванням вимкнені. Ще під час планування
можуть почати роботу дослідницькі завдання, а за вашою згодою й відповідно до налаштувань — також скрипти.
Див. [налаштування запуску](https://ordewell.ai/docs#run-settings).

Planner має доступ лише для читання. Завдання виконуються від вашого імені в режимі, визначеному планом.
У режимах Full і Guarded агент має такий самий доступ, як ви, зокрема до Daemon Ordewell.
Завдання лише для читання виконуються в ізольованому середовищі.
Див. [права кожного компонента](SECURITY.md#what-each-part-can-touch)
і [доступ агента завдання](SECURITY.md#what-a-tasks-agent-can-reach).
Без репозиторію git або з вимкненою ізоляцією завдання використовують спільний Workspace.
Деякі файли також можуть бути спільними для кількох Worktree.
Докладніше про [ізоляцію й передавання результатів](https://ordewell.ai/docs#isolation).

## Документація

[Документація](https://ordewell.ai/docs) описує вибір Planner, Skills, команди, конфігурацію та особливості платформ.
[Посібник для настільного застосунку](docs/desktop/README.md) пояснює встановлення, будову вікна й налаштування.
Прийняті й відхилені варіанти задокументовано в [архітектурних рішеннях](docs/adr/).
У [CONTEXT.md](CONTEXT.md) зібрано терміни проєкту.
Як Planner і Runner отримують моделі та облікові дані, пояснює [окремий посібник](docs/planners-and-runners.md).
Щоб створювати власні Skills для Planner або завдань, див. [посібник зі Skills](docs/skills.md).
Якщо Sandbox Codex не запускається, див. [усунення несправностей](docs/troubleshooting.md).
Про експериментальний режим, вимкнений в опублікованих версіях, див. [запуск завдань у контейнерах](docs/containers.md).
Щоб агенти працювали далі на постійно ввімкненому сервері, див. [запуск Ordewell на невеликому сервері](docs/server.md).

## Як долучитися

Будемо раді вашим внескам. Порядок збирання та структуру проєкту описано в [CONTRIBUTING.md](CONTRIBUTING.md).
Про проблеми безпеки повідомляйте за [інструкцією](SECURITY.md), уникаючи публічного обговорення в трекері.

Для початку підійдуть завдання з позначкою
[good first issue](https://github.com/ordewell/ordewell/issues?q=is%3Aopen+label%3A%22good+first+issue%22)
та [інтеграції Runner](https://github.com/ordewell/ordewell/issues?q=is%3Aopen+label%3A%22runner+integration%22),
де потрібна допомога.

## Подяки

Skills для уточнювальних запитань, специфікацій, архітектури та TDD адаптовано з
[колекції Метта Покока](https://github.com/mattpocock/skills) (MIT).

## Що надсилає Ordewell

Перелік усіх мережевих запитів Ordewell і способи вимкнути кожен наведено в документі
[«Що надсилає Ordewell»](docs/what-ordewell-sends.md).

Ordewell ще не досяг версії 1.0, тому навіть мінорні релізи можуть порушити сумісність.
Перед оновленням перегляньте [журнал змін](CHANGELOG.md).

## Ліцензія

Ordewell поширюється за [ліцензією Apache 2.0](LICENSE).
Назва й логотипи Ordewell не підпадають під цю ліцензію. Див. [NOTICE](NOTICE).
