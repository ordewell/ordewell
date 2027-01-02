<!-- Translated from README.md at ac25f155f6de8bb9f9cf893d8bc231179eeced74 on 2026-12-21. -->

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/logo-dark.png">
    <img src="assets/readme/logo-light.png" width="380" alt="Ordewell">
  </picture>
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.id.md">Bahasa Indonesia</a> · <a href="README.bn.md">বাংলা</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.ru.md">Русский</a> · <a href="README.uk.md">Українська</a> · <a href="README.pl.md">Polski</a>
</p>

Dokumen ini adalah terjemahan Bahasa Indonesia dari README.md. Jika terdapat perbedaan isi, README.md versi bahasa Inggris tetap menjadi acuan utama.

<p align="center">
  <a href="https://ordewell.ai"><strong>Situs Web</strong></a> ·
  <a href="https://ordewell.ai/docs">Dokumentasi</a> ·
  <a href="https://ordewell.ai/news">Berita</a>
  <br>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" alt="License: Apache 2.0"></a>
  <a href="https://www.npmjs.com/package/@ordewell/cli"><img src="https://img.shields.io/npm/v/@ordewell/cli" alt="npm"></a>
  <a href="https://github.com/ordewell/ordewell/actions/workflows/ci.yml"><img src="https://github.com/ordewell/ordewell/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/ordewell/ordewell/stargazers"><img src="https://img.shields.io/github/stars/ordewell/ordewell?style=flat" alt="GitHub stars"></a>
  <a href="https://glama.ai/mcp/servers/ordewell/ordewell"><img src="https://glama.ai/mcp/servers/ordewell/ordewell/badges/score.svg" alt="Ordewell MCP server on Glama"></a>
</p>

<p align="center">
  Ordewell adalah orkestrator agen (agent orchestrator) open source untuk desktop,
  terminal, dan VS Code. Berikan satu tujuan besar: planner memecahnya menjadi
  rencana, lalu Claude Code, Codex, dan agen coding lain mengerjakan
  bagian-bagiannya secara paralel, setiap tugas kode di git worktree-nya sendiri.
  Anda meninjau dan me-merge hasilnya.
</p>

<p align="center">
  Edit rencananya, pilih agen tersendiri untuk setiap tugas, atau serahkan tugas besar kepada planner tersendiri.
</p>

<p align="center">
  <a href="https://ordewell.ai/terminal#watch"><img src="assets/readme/hero-plan-to-run.webp" width="800" alt="Ordewell di terminal: satu tujuan menjadi empat tugas yang dijalankan sekaligus oleh Claude Code, Codex, dan OpenCode; pemeriksaan yang gagal diperbaiki; hasil akhirnya setelah di-merge adalah halaman web yang selesai."></a>
</p>

| Gunakan di | Instal |
|---|---|
| Aplikasi desktop | [Unduh untuk macOS, Windows, atau Linux](https://ordewell.ai/download) |
| Terminal | `curl -fsSL https://ordewell.ai/install.sh \| sh` (macOS dan Linux; di Windows, [gunakan npm](#instal-aplikasi-terminal)) |
| VS Code | `code --install-extension ordewell.ordewell` |
| iPhone | [App Store](https://apps.apple.com/app/id6852482132): pantau dan arahkan agen di komputer Anda sendiri |

**Yang Anda perlukan** adalah agen coding yang sudah Anda gunakan, seperti Claude Code
atau Codex, yang telah terinstal dan masuk (signed in), atau API key dari penyedia
layanan. Tidak diperlukan akun atau kunci Ordewell.

Belum memiliki agen coding? `npx ordewell demo` memutar satu eksekusi Ordewell lengkap di terminal Anda, tanpa perlu agen atau sign-in.

## Apa yang terjadi pada eksekusi pertama Anda

1. Buka proyek Anda di Ordewell. Ordewell menampilkan agen coding yang ditemukan
   beserta status sign-in masing-masing; pilih planner dan runner, lalu ketikkan
   tujuan Anda.
2. Planner membaca repositori Anda tanpa mengubahnya, menanyakan hal yang belum
   jelas, lalu menyusun rencana: daftar tugas beserta dependensinya, masing-masing
   dengan agen dan modelnya sendiri.
3. Anda mengedit rencana tersebut, lalu menjalankannya. Tugas yang independen
   berjalan berdampingan secara paralel; di dalam repositori git, masing-masing
   berjalan di branch dan worktree terpisah.
4. Sebuah tugas hanya lulus berdasarkan bukti: laporan dari agennya, atau status
   keluar (exit) bersih dari sebuah skrip. Anda membaca diff-nya, lalu melakukan
   merge ke branch Anda atau membuangnya.

Gunakan di [aplikasi desktop](#unduh-aplikasi-desktop),
[terminal](#instal-aplikasi-terminal), [VS Code](#vs-code), atau baris perintah (CLI).
Semuanya menggerakkan rencana, runner, dan pengaturan yang sama. Lihat
[rilis yang diterbitkan](https://github.com/ordewell/ordewell/releases)
untuk versi yang dapat diinstal beserta catatan rilisnya.

## Mengapa Ordewell

1. **Rencana yang dapat Anda edit.** Ubah prompt, dependensi, agen, model, tingkat
   usaha (effort), atau mode dari tugas mana pun sebelum dijalankan. Aplikasi desktop
   menampilkan rencana sebagai daftar atau grafik.
2. **Setiap tugas memilih agennya sendiri.** Claude Code, Codex, OpenCode, dan 11
   agen lainnya dapat dipadukan secara bebas dalam satu rencana, dan agen yang sudah
   signed in tidak memerlukan API key tambahan. Lihat
   [agen yang didukung](docs/planners-and-runners.md#supported-agents).
3. **Paralel, tanpa saling bertumpuk.** Tugas yang bergantung pada tugas lain akan
   menunggu pekerjaan yang diperlukannya selesai, dan konflik merge mendapat upaya
   perbaikan sebelum Anda dimintai tindakan. Tanpa repositori git, tugas berbagi
   folder yang sama.
4. **Selesai berarti ada bukti.** Exit yang bersih tanpa laporan dianggap gagal, dan
   tidak ada model kedua yang menjadi penentu. Loop periksa-dan-perbaiki mengulang
   pemeriksaan beserta perbaikannya hingga lulus atau mencapai batas putaran.
5. **Tingkat otonomi di tangan Anda.** Secara default Anda menjalankan rencana,
   menjawab checkpoint, dan melakukan merge sendiri. Aktifkan autorun, merge otomatis,
   dan Act supervisor agar semuanya berjalan dan di-merge secara otomatis; jika
   ada konflik merge yang tidak bisa diperbaikinya, working tree Anda dibiarkan utuh dan menunggu Anda.

## Fitur

<table>
  <tr><td><b>Tujuan besar</b></td><td>Planner Anda dapat menyerahkan bagian besar dari sebuah tujuan kepada planner tersendiri, dengan rencana yang bisa Anda buka. Aktif secara default; saat mencapai batas tokennya, masing-masing berhenti dan bertanya kepada Anda. Lihat <a href="https://ordewell.ai/docs#nested-plans">rencana bertingkat</a>.</td></tr>
  <tr><td><b>Lebih dari sekadar kode</b></td><td>Rencanakan riset read-only, tugas operasional, dan skrip yang telah disetujui berdampingan dengan tugas kode.</td></tr>
  <tr><td><b>Kontrol eksekusi</b></td><td>Pantau tugas secara langsung, tinjau laporannya, dan pilih apakah eksekusi atau merge ingin diotomatiskan.</td></tr>
  <tr><td><b>Isolasi worktree</b></td><td>Jalankan tugas kode di git worktree terpisah, lalu tinjau dan merge perubahannya. Worktree memisahkan perubahan, bukan akses: lihat <a href="SECURITY.md#what-a-tasks-agent-can-reach">apa yang dapat dijangkau agen tugas</a> dan <a href="https://ordewell.ai/docs#isolation">isolasi dan serah terima</a>.</td></tr>
  <tr><td><b>Batas penggunaan</b></td><td>Tugas dijeda saat agen mencapai batas akunnya. Lanjutkan nanti atau pindahkan pekerjaan yang belum selesai ke agen lain.</td></tr>
  <tr><td><b>Pilihan planner</b></td><td>Susun rencana dengan agen coding yang didukung tanpa API key tambahan, atau gunakan penyedia API. Planner hanya membaca repositori Anda; perubahan dijalankan melalui tugas di dalam rencana.</td></tr>
  <tr><td><b>Antarmuka</b></td><td>Gunakan aplikasi desktop, terminal UI, ekstensi VS Code, CLI, atau API lokal.</td></tr>
  <tr><td><b>Skills</b></td><td>Bagikan instruksi tim Anda dalam repository skills yang dilampirkan planner ke tugas di berbagai runner.</td></tr>
</table>

## Unduh aplikasi desktop

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/desktop-own-plan-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/desktop-own-plan-light.webp">
    <img src="assets/readme/desktop-own-plan-light.webp" width="900" alt="Aplikasi desktop Ordewell dengan rencana berisi tujuh tugas, empat di antaranya sedang berjalan. Tugas pertama, Build the trail map, dibuka dan menampilkan rencananya sendiri: empat tugas di Claude Code, Codex, dan OpenCode, yang lulus satu per satu. Tugas itu menutup kembali ke kartunya, dan seluruh rencana telah lulus.">
  </picture>
  <br>
  <sub>Tugas besar bisa memiliki planner tersendiri. Buka untuk melihat rencananya.</sub>
</p>

Dapatkan installer untuk komputer Anda dari [ordewell.ai/download](https://ordewell.ai/download),
atau langsung dari rilis terbaru:

| OS | Unduh |
|---|---|
| macOS, Apple silicon | [Ordewell-mac-arm64.dmg](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-mac-arm64.dmg) |
| macOS, Intel | [Ordewell-mac-x64.dmg](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-mac-x64.dmg) |
| Windows | [Ordewell-win-x64.exe](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-win-x64.exe) · `winget install ordewell` |
| Linux | [Ordewell-linux-x64.AppImage](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-linux-x64.AppImage) atau [Ordewell-linux-x64.deb](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-linux-x64.deb) |
| Checksum | [SHA256SUMS](https://github.com/ordewell/ordewell/releases/latest/download/SHA256SUMS) |

Instalasi satu perintah, Homebrew, winget, signing, dan pembaruan dijelaskan di
[panduan desktop](docs/desktop/README.md#install).

## Instal aplikasi terminal

```bash
# macOS dan Linux: binary mandiri, tidak memerlukan Node.js
curl -fsSL https://ordewell.ai/install.sh | sh

# Homebrew
brew install ordewell/tap/ordewell

# npm: Windows, Alpine Linux, atau jika Anda lebih memilihnya (Node.js 20.3 atau lebih baru)
npm install -g ordewell
```

`ordewell update` memperbarui Ordewell dengan cara instalasi apa pun yang Anda gunakan.
Untuk melihat opsi installer, seperti folder lain atau penghapusan instalasi, jalankan
`curl -fsSL https://ordewell.ai/install.sh | sh -s -- --help`.

**Di Windows**, instal menggunakan npm. Jika PowerShell menyatakan bahwa
menjalankan skrip dinonaktifkan, ketik `npm.cmd` dan `ordewell.cmd`, atau gunakan Command Prompt. [Git for Windows](https://gitforwindows.org/)
diperlukan. Terminal UI berjalan secara native; dukungan mouse dan tempel (paste)
memerlukan Node.js 22.17 atau lebih baru. Lihat
[catatan platform](https://ordewell.ai/docs#platforms).

### VS Code

Instal Ordewell dari [Marketplace](https://marketplace.visualstudio.com/items?itemName=ordewell.ordewell).
Di Cursor, Windsurf, atau VSCodium, dapatkan dari [Open VSX](https://open-vsx.org/extension/ordewell/ordewell).

### Persyaratan

Sebuah [agen coding yang didukung](https://ordewell.ai/docs#runners) yang terinstal
dan sudah signed in, atau API key penyedia untuk built-in runner. git bersifat
opsional; versi 2.38 atau lebih baru direkomendasikan agar setiap tugas berjalan di
worktree-nya sendiri. Tanpa git, tugas dijalankan langsung di folder Anda. Setiap
commit yang ditulis Ordewell diakhiri dengan trailer `Planned-with: Ordewell` yang
aktif secara default: `ordewell trailer off` mematikannya dan `ordewell trailer on`
mengaktifkannya kembali. Merge pertama yang akan menuliskannya akan memberi tahu hal
tersebut sekali pada konfirmasinya. Commit yang dibuat sendiri oleh agen tidak
mendapat trailer ini.

## Mulai cepat

**Aplikasi desktop:** buka Ordewell, pilih **Open folder…** (atau seret folder proyek
Anda ke jendela aplikasi), lalu ketikkan tujuan di planner. Jendela sambutan
menampilkan agen yang ditemukan serta status sign-in masing-masing. Lihat
[panduan desktop](docs/desktop/README.md).

**Terminal:** jalankan `ordewell` di folder proyek Anda untuk membuka terminal UI,
lalu ketikkan tujuan. Ordewell mendeteksi agen coding yang terinstal dan menyusun
rencana menggunakan agen pertama yang sudah signed in sehingga tidak perlu pengaturan
awal; `/planner` dan `/runners` digunakan untuk mengubah pilihan tersebut.

**VS Code:** buka folder proyek Anda beserta panel Ordewell, lalu ketikkan tujuan.
Lihat [panduan ekstensi](packages/vscode/README.md) untuk pengaturannya.

Ordewell juga mendukung [alur kerja baris perintah](https://ordewell.ai/docs#first-plan)
untuk scripting.
Dari klien MCP seperti Cursor atau Zed, lihat [Ordewell melalui MCP](docs/mcp.md).
Untuk memulai atau memantau eksekusi di mesin lain melalui SSH, lihat
[kontrol jarak jauh](docs/remote.md).

Menggunakan Ordewell? [Ceritakan apa yang Anda jalankan dengannya](https://github.com/ordewell/ordewell/discussions/987).

## Cara kerja

Sebuah eksekusi mengikuti langkah-langkah pada
[eksekusi pertama Anda](#apa-yang-terjadi-pada-eksekusi-pertama-anda).
Autorun dan merge otomatis mati secara default. Selama perencanaan, tugas riset dapat
mulai berjalan sebelum Anda menjalankan rencana, dan tugas skrip dapat berjalan
dengan persetujuan sesuai pengaturan eksekusi Anda. Lihat
[pengaturan eksekusi](https://ordewell.ai/docs#run-settings).

Planner hanya membaca; tugas berjalan sebagai pengguna Anda, dalam mode yang
ditetapkan rencana. Pada mode Full dan Guarded, agen tugas dapat menjangkau apa pun
yang dapat Anda jangkau, termasuk daemon Ordewell sendiri; tugas read-only berjalan
secara tertutup (sealed). Lihat [SECURITY.md](SECURITY.md#what-each-part-can-touch)
untuk mengetahui apa yang dapat disentuh setiap bagian dan
[apa yang dapat dijangkau agen tugas](SECURITY.md#what-a-tasks-agent-can-reach).
Tanpa repositori git atau saat isolasi dinonaktifkan, tugas berbagi workspace yang
sama; beberapa file juga dapat dibagikan antar-worktree. Lihat
[isolasi dan serah terima](https://ordewell.ai/docs#isolation) untuk detailnya.

## Dokumentasi

[Dokumentasi](https://ordewell.ai/docs) mencakup opsi planner, skills, perintah,
konfigurasi, dan catatan platform. [Panduan desktop](docs/desktop/README.md) membahas
instalasi aplikasi, jendela, dan pengaturannya. Keputusan desain, termasuk opsi yang
ditolak, dicatat sebagai [catatan keputusan arsitektur](docs/adr/), dan
[CONTEXT.md](CONTEXT.md) mendefinisikan kosakata proyek ini. Untuk mengetahui cara
planner dan runner masing-masing memperoleh model serta kredensialnya, lihat
[planner dan runner](docs/planners-and-runners.md). Untuk menulis skill planner atau
skill tugas sendiri, lihat [panduan skills](docs/skills.md). Jika sandbox Codex tidak
dapat dijalankan di mesin Anda, lihat [pemecahan masalah](docs/troubleshooting.md).
Untuk mode kontainer eksperimental yang nonaktif pada versi terbitan, lihat
[menjalankan tugas di dalam kontainer](docs/containers.md).
Agar agen tetap bekerja di server yang selalu menyala, lihat [menjalankan Ordewell di server kecil](docs/server.md).

## Berkontribusi

Kontribusi sangat diterima. Silakan baca [CONTRIBUTING.md](CONTRIBUTING.md) untuk
urutan build dan struktur proyek, serta laporkan masalah keamanan melalui
[SECURITY.md](SECURITY.md) dan bukan melalui issue tracker publik.

Tempat yang baik untuk memulai adalah issue berlabel
[good first issue](https://github.com/ordewell/ordewell/issues?q=is%3Aopen+label%3A%22good+first+issue%22)
serta [integrasi runner](https://github.com/ordewell/ordewell/issues?q=is%3Aopen+label%3A%22runner+integration%22)
yang terbuka untuk dibantu.

## Ucapan terima kasih

Skill grilling, spec, architecture, dan TDD diadaptasi dari
[skill milik Matt Pocock](https://github.com/mattpocock/skills) (MIT).

## Apa yang dikirim Ordewell

Setiap permintaan jaringan yang dilakukan Ordewell, beserta cara mematikan
masing-masing: [apa yang dikirim Ordewell](docs/what-ordewell-sends.md).

Ordewell masih berada pada tahap pra-1.0, sehingga rilis minor dapat menyertakan
perubahan yang tidak kompatibel mundur (breaking changes). Baca
[changelog](CHANGELOG.md) sebelum Anda melakukan upgrade.

## Lisensi

Ordewell dilisensikan di bawah [Apache License 2.0](LICENSE). Nama dan logo Ordewell
tidak tercakup dalam lisensi ini; lihat [NOTICE](NOTICE).
