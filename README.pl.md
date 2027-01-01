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

To polskie tłumaczenie pliku README.md. W razie rozbieżności obowiązuje wersja angielska.

<p align="center">
  <a href="https://ordewell.ai"><strong>Strona główna</strong></a> ·
  <a href="https://ordewell.ai/docs">Dokumentacja</a> ·
  <a href="https://ordewell.ai/news">Aktualności</a>
  <br>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" alt="Licencja: Apache 2.0"></a>
  <a href="https://www.npmjs.com/package/@ordewell/cli"><img src="https://img.shields.io/npm/v/@ordewell/cli" alt="npm"></a>
  <a href="https://github.com/ordewell/ordewell/actions/workflows/ci.yml"><img src="https://github.com/ordewell/ordewell/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/ordewell/ordewell/stargazers"><img src="https://img.shields.io/github/stars/ordewell/ordewell?style=flat" alt="Gwiazdki na GitHubie"></a>
  <a href="https://glama.ai/mcp/servers/ordewell/ordewell"><img src="https://glama.ai/mcp/servers/ordewell/ordewell/badges/score.svg" alt="Serwer MCP Ordewell w serwisie Glama"></a>
</p>

<p align="center">
  Ordewell to narzędzie open source do koordynowania pracy agentów na komputerze,
  w terminalu i w VS Code. Podaj jeden duży cel, a Planner rozpisze go na zadania.
  Claude Code, Codex i inni agenci programistyczni wykonają je równolegle, każde
  zadanie programistyczne we własnym git worktree. Ty przeglądasz i scalasz zmiany.
</p>

<p align="center">
  Możesz edytować plan, przypisać każdemu zadaniu osobnego agenta lub powierzyć
  duże zadanie osobnemu agentowi w roli Planner.
</p>

<p align="center">
  <a href="https://ordewell.ai/terminal#watch"><img src="assets/readme/hero-plan-to-run.webp" width="800" alt="Ordewell w terminalu. Z jednego celu powstają cztery zadania, które wykonują równocześnie Claude Code, Codex i OpenCode. Po naprawie błędu wykrytego przez test i scaleniu zmian strona internetowa jest gotowa."></a>
</p>

| Interfejs | Instalacja |
|---|---|
| Aplikacja desktopowa | [Pobierz na macOS, Windows lub Linux](https://ordewell.ai/download) |
| Terminal | `curl -fsSL https://ordewell.ai/install.sh \| sh` (macOS i Linux, w systemie Windows [użyj npm](#instalacja-aplikacji-terminalowej)) |
| VS Code | `code --install-extension ordewell.ordewell` |
| iPhone | [App Store](https://apps.apple.com/app/id6852482132): śledź i kieruj agentami na własnym komputerze |

**Potrzebujesz** zainstalowanego i zalogowanego agenta programistycznego, np.
Claude Code lub Codex, albo klucza API dostawcy. Ordewell nie wymaga
własnego konta ani klucza.

Nie masz jeszcze agenta? Polecenie `npx ordewell demo` odtwarza w terminalu
pełny przebieg pracy w Ordewell bez agenta i logowania.

## Pierwsze uruchomienie

1. Otwórz projekt w Ordewell. Zobaczysz wykrytych agentów i stan logowania
   każdego z nich. Wybierz, kto pełni rolę Planner, a kto rolę Runner, i wpisz cel.
2. Planner czyta repozytorium bez wprowadzania zmian, dopytuje o niejasności
   i tworzy plan zadań z zależnościami. Każde zadanie ma własnego agenta i model.
3. Edytujesz plan i uruchamiasz go. Niezależne zadania wykonują się równolegle.
   W repozytorium git każde ma osobną gałąź i własny Worktree.
4. Sukces zadania potwierdza raport agenta lub zakończenie skryptu bez błędu.
   Przeglądasz różnice i scalasz zmiany ze swoją gałęzią albo je odrzucasz.

Do wyboru masz [aplikację desktopową](#pobieranie-aplikacji-desktopowej),
[terminal](#instalacja-aplikacji-terminalowej), [VS Code](#vs-code) i wiersz
poleceń. Wszystkie interfejsy korzystają z tych samych planów, agentów w roli
Runner i ustawień. Na [liście wydań](https://github.com/ordewell/ordewell/releases)
znajdziesz dostępne wersje i opisy zmian.

## Dlaczego Ordewell

1. **Możesz edytować plan.** Przed rozpoczęciem zadania możesz zmienić Prompt,
   zależności, agenta, model, poziom wysiłku lub tryb. Aplikacja desktopowa
   wyświetla plan jako listę lub graf.
2. **Każde zadanie ma własnego agenta.** W jednym planie możesz dowolnie łączyć
   Claude Code, Codex, OpenCode i 11 innych agentów. Zalogowany agent nie wymaga
   dodatkowego klucza API. Zobacz [obsługiwanych agentów](docs/planners-and-runners.md#supported-agents).
3. **Praca równoległa z uwzględnieniem zależności.** Zadania czekają na potrzebne
   wyniki. W razie konfliktu przy scalaniu Ordewell próbuje go rozwiązać, zanim
   poprosi Cię o pomoc. Poza repozytorium git zadania korzystają z jednego folderu.
4. **Wynik wymaga potwierdzenia.** Zakończenie pracy agenta bez błędu, ale też
   bez raportu, oznacza niepowodzenie. Drugi model nie ocenia wyniku. Pętle
   kontroli i poprawek działają do uzyskania poprawnego wyniku lub wyczerpania
   limitu rund.
5. **Ty decydujesz o autonomii.** Domyślnie uruchamiasz plan, odpowiadasz
   w punktach kontrolnych i scalasz zmiany. Jeśli włączysz automatyczne
   uruchamianie i scalanie oraz Supervisor w trybie Act, Ordewell zrobi to sam.
   W razie konfliktu, którego nie zdoła naprawić, pozostawi Twoje drzewo robocze bez zmian i zaczeka na Ciebie.

## Funkcje

<table>
  <tr><td><b>Duże cele</b></td><td>Planner może przekazać dużą część celu osobnemu agentowi w roli Planner, z planem, który możesz otworzyć. Domyślnie włączone. Po osiągnięciu swojego limitu tokenów każdy taki agent zatrzymuje się i pyta Ciebie. Zobacz <a href="https://ordewell.ai/docs#nested-plans">plany zagnieżdżone</a>.</td></tr>
  <tr><td><b>Więcej niż kod</b></td><td>Oprócz programowania możesz zaplanować analizy w trybie tylko do odczytu, zadania operacyjne i skrypty uruchamiane za Twoją zgodą.</td></tr>
  <tr><td><b>Kontrola wykonania</b></td><td>Śledź zadania na żywo, przeglądaj raporty i decyduj, czy zautomatyzować wykonanie planu lub scalanie zmian.</td></tr>
  <tr><td><b>Izolacja przez Worktree</b></td><td>Uruchamiaj zadania programistyczne w osobnych drzewach roboczych git, a następnie przeglądaj i scalaj zmiany. Worktree oddziela zmiany, ale nie ogranicza dostępu. Zobacz, <a href="SECURITY.md#what-a-tasks-agent-can-reach">do czego ma dostęp agent</a> oraz <a href="https://ordewell.ai/docs#isolation">izolację i przekazanie wyników</a>.</td></tr>
  <tr><td><b>Limity użycia</b></td><td>Gdy agent osiągnie limit konta, zadania zostaną wstrzymane. Możesz wznowić je później lub przekazać niedokończoną pracę innemu agentowi.</td></tr>
  <tr><td><b>Wybór agenta w roli Planner</b></td><td>Do planowania użyj obsługiwanego agenta bez dodatkowego klucza API albo skorzystaj z API dostawcy. Planner czyta repozytorium. Zmiany powstają podczas wykonywania zadań z planu.</td></tr>
  <tr><td><b>Interfejsy</b></td><td>Korzystaj z aplikacji desktopowej, interfejsu terminalowego, rozszerzenia VS Code, CLI lub lokalnego API.</td></tr>
  <tr><td><b>Skills</b></td><td>Zapisz instrukcje zespołu w repozytorium jako Skills. Planner dołączy je do zadań wykonywanych przez różnych agentów w roli Runner.</td></tr>
</table>

## Pobieranie aplikacji desktopowej

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/desktop-own-plan-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/desktop-own-plan-light.webp">
    <img src="assets/readme/desktop-own-plan-light.webp" width="900" alt="Aplikacja desktopowa Ordewell z planem siedmiu zadań, w tym czterech w toku. Po otwarciu pierwszego zadania, Budowa mapy szlaków, widać osobny plan. Claude Code, Codex i OpenCode wykonują kolejno cztery zadania. Karta się zwija i cały plan kończy się powodzeniem.">
  </picture>
  <br>
  <sub>Duże zadanie może mieć osobnego agenta w roli Planner. Otwórz zadanie, by zobaczyć jego plan.</sub>
</p>

Pobierz instalator ze strony [ordewell.ai/download](https://ordewell.ai/download)
lub bezpośrednio z najnowszego wydania.

| System | Pobierz |
|---|---|
| macOS, Apple silicon | [Ordewell-mac-arm64.dmg](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-mac-arm64.dmg) |
| macOS, Intel | [Ordewell-mac-x64.dmg](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-mac-x64.dmg) |
| Windows | [Ordewell-win-x64.exe](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-win-x64.exe) · `winget install ordewell` |
| Linux | [Ordewell-linux-x64.AppImage](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-linux-x64.AppImage) lub [Ordewell-linux-x64.deb](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-linux-x64.deb) |
| Sumy kontrolne | [SHA256SUMS](https://github.com/ordewell/ordewell/releases/latest/download/SHA256SUMS) |

[Przewodnik po aplikacji desktopowej](docs/desktop/README.md#install) opisuje
instalację jednym poleceniem, Homebrew, winget, podpisywanie i aktualizacje.

## Instalacja aplikacji terminalowej

```bash
# macOS i Linux — samodzielny plik wykonywalny, bez Node.js
curl -fsSL https://ordewell.ai/install.sh | sh

# Homebrew
brew install ordewell/tap/ordewell

# npm — Windows, Alpine Linux lub dowolny inny system z Node.js 20.3 lub nowszym
npm install -g ordewell
```

`ordewell update` aktualizuje Ordewell niezależnie od sposobu instalacji.
Aby zobaczyć opcje instalatora, w tym wybór folderu i odinstalowanie, uruchom
`curl -fsSL https://ordewell.ai/install.sh | sh -s -- --help`.

**W systemie Windows** użyj npm. Jeśli PowerShell zgłasza, że uruchamianie skryptów jest
wyłączone, wpisuj `npm.cmd` i `ordewell.cmd` albo użyj wiersza polecenia. Wymagany jest [Git for Windows](https://gitforwindows.org/).
Interfejs terminalowy działa natywnie. Obsługa myszy i wklejanie wymagają
Node.js 22.17 lub nowszego. Zobacz [uwagi o platformach](https://ordewell.ai/docs#platforms).

### VS Code

Zainstaluj Ordewell z [Marketplace](https://marketplace.visualstudio.com/items?itemName=ordewell.ordewell).
W edytorach Cursor, Windsurf i VSCodium skorzystaj z [Open VSX](https://open-vsx.org/extension/ordewell/ordewell).

### Wymagania

Zainstaluj [obsługiwanego agenta programistycznego](https://ordewell.ai/docs#runners)
i zaloguj się albo podaj klucz API dostawcy dla wbudowanego modułu Runner.
Git jest opcjonalny. Zalecamy wersję 2.38 lub nowszą, aby każde zadanie miało
własny Worktree. Bez git zadania działają bezpośrednio w Twoim folderze.
Domyślnie Ordewell dodaje na końcu każdego tworzonego przez siebie commitu
wiersz `Planned-with: Ordewell`. Polecenie `ordewell trailer off` wyłącza
tę funkcję, a `ordewell trailer on` włącza ją ponownie. Przy pierwszym scalaniu,
które doda taki wpis, zobaczysz o tym informację w prośbie o potwierdzenie.
Commity utworzone samodzielnie przez agenta nie dostają tego wpisu.

## Szybki start

**Aplikacja desktopowa** — otwórz Ordewell, wybierz **Open folder…**
(lub przeciągnij folder projektu na okno) i wpisz cel w panelu Planner.
Okno powitalne pokazuje wykrytych agentów i stan logowania każdego z nich.
Zobacz [przewodnik po aplikacji desktopowej](docs/desktop/README.md).

**Terminal** — w folderze projektu uruchom `ordewell`, aby otworzyć interfejs
terminalowy, i wpisz cel. Ordewell wykryje zainstalowanych agentów i do
planowania wybierze pierwszego zalogowanego. Nie musisz nic konfigurować.
Wybór możesz zmienić poleceniami `/planner` i `/runners`.

**VS Code** — otwórz folder projektu i panel Ordewell, a następnie wpisz cel.
Konfigurację opisuje [przewodnik po rozszerzeniu](packages/vscode/README.md).

W skryptach możesz sterować Ordewell [z wiersza poleceń](https://ordewell.ai/docs#first-plan).
Jeśli korzystasz z klienta MCP, np. Cursor lub Zed, zobacz [Ordewell przez MCP](docs/mcp.md).
Aby uruchamiać lub śledzić pracę na innym komputerze przez SSH, zobacz
[zdalne sterowanie](docs/remote.md).

Korzystasz z Ordewell? [Opowiedz, co w nim uruchamiasz](https://github.com/ordewell/ordewell/discussions/987).

## Jak to działa

Każdy przebieg obejmuje etapy opisane w sekcji [Pierwsze uruchomienie](#pierwsze-uruchomienie).
Automatyczne uruchamianie i scalanie są domyślnie wyłączone. Już podczas planowania,
zanim uruchomisz plan, mogą rozpocząć się zadania badawcze. Za Twoją zgodą mogą
też ruszyć skrypty zgodnie z [ustawieniami wykonania](https://ordewell.ai/docs#run-settings).

Planner ma dostęp tylko do odczytu. Zadania działają z Twoimi uprawnieniami
w trybie wskazanym w planie. W trybach Full i Guarded agent ma dostęp do tego
samego co Ty, w tym do procesu Daemon programu Ordewell. Zadania tylko do odczytu
działają w zamkniętym środowisku. W [SECURITY.md](SECURITY.md#what-each-part-can-touch)
sprawdzisz uprawnienia poszczególnych komponentów oraz
[zakres dostępu agenta](SECURITY.md#what-a-tasks-agent-can-reach).
Bez repozytorium git lub po wyłączeniu izolacji zadania współdzielą Workspace.
Niektóre pliki mogą być wspólne także dla różnych drzew Worktree.
Szczegóły opisuje sekcja o [izolacji i przekazaniu wyników](https://ordewell.ai/docs#isolation).

## Dokumentacja

[Dokumentacja](https://ordewell.ai/docs) opisuje opcje modułu Planner, Skills,
polecenia, konfigurację i różnice między platformami.
[Przewodnik po aplikacji desktopowej](docs/desktop/README.md) omawia instalację,
okno aplikacji oraz ustawienia. Decyzje projektowe wraz z odrzuconymi wariantami
znajdziesz w [rejestrze decyzji architektonicznych](docs/adr/), a słownik projektu
w [CONTEXT.md](CONTEXT.md). O tym, skąd pochodzą modele i dane logowania dla obu
ról, przeczytasz w [Planner i Runner](docs/planners-and-runners.md).
[Przewodnik po Skills](docs/skills.md) pomoże Ci napisać własne instrukcje
dla modułu Planner lub zadań. Jeżeli Sandbox narzędzia Codex nie uruchamia się,
zobacz [rozwiązywanie problemów](docs/troubleshooting.md). Eksperymentalny tryb
kontenerowy, wyłączony w opublikowanych wersjach, opisuje
[uruchamianie zadań w kontenerach](docs/containers.md).
Aby agenci pracowali dalej na stale włączonym serwerze, zobacz [uruchamianie Ordewell na małym serwerze](docs/server.md).

## Współpraca

Zapraszamy do współpracy. W [CONTRIBUTING.md](CONTRIBUTING.md) znajdziesz
kolejność budowania pakietów i strukturę projektu. Problemy z bezpieczeństwem
zgłaszaj zgodnie z [SECURITY.md](SECURITY.md), z pominięciem publicznego rejestru.

Na początek sprawdź zgłoszenia z etykietą
[good first issue](https://github.com/ordewell/ordewell/issues?q=is%3Aopen+label%3A%22good+first+issue%22)
i otwarte [integracje Runner](https://github.com/ordewell/ordewell/issues?q=is%3Aopen+label%3A%22runner+integration%22),
przy których przyda się pomoc.

## Podziękowania

Skills dotyczące pytań pogłębiających, specyfikacji, architektury i TDD
powstały na podstawie [Skills Matta Pococka](https://github.com/mattpocock/skills) (MIT).

## Co wysyła Ordewell

[Co wysyła Ordewell](docs/what-ordewell-sends.md) zawiera listę wszystkich
żądań sieciowych programu wraz z instrukcją wyłączania każdego z nich.

Ordewell nie osiągnął jeszcze wersji 1.0, więc wydania z nowym numerem minor
mogą naruszać zgodność wsteczną. Przed aktualizacją przeczytaj
[historię zmian](CHANGELOG.md).

## Licencja

Ordewell jest dostępny na [licencji Apache 2.0](LICENSE).
Licencja nie obejmuje nazwy ani logo Ordewell. Zobacz [NOTICE](NOTICE).
