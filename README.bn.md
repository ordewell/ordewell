<!-- Translated from README.md at f293c5d4cd9968e477c30132889600b79d2d247d on 2026-12-23. -->

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/logo-dark.png">
    <img src="assets/readme/logo-light.png" width="380" alt="Ordewell">
  </picture>
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.id.md">Bahasa Indonesia</a> · <a href="README.bn.md">বাংলা</a> · <a href="README.hi.md">हिन्दी</a> · <a href="README.ru.md">Русский</a> · <a href="README.uk.md">Українська</a> · <a href="README.pl.md">Polski</a>
</p>

এটি README.md-এর বাংলা অনুবাদ। কোথাও অমিল থাকলে ইংরেজি README.md-ই চূড়ান্ত।

<p align="center">
  <a href="https://ordewell.ai"><strong>ওয়েবসাইট</strong></a> ·
  <a href="https://ordewell.ai/docs">ডকুমেন্টেশন</a> ·
  <a href="https://ordewell.ai/news">খবর</a>
  <br>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" alt="License: Apache 2.0"></a>
  <a href="https://www.npmjs.com/package/@ordewell/cli"><img src="https://img.shields.io/npm/v/@ordewell/cli" alt="npm"></a>
  <a href="https://github.com/ordewell/ordewell/actions/workflows/ci.yml"><img src="https://github.com/ordewell/ordewell/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/ordewell/ordewell/stargazers"><img src="https://img.shields.io/github/stars/ordewell/ordewell?style=flat" alt="GitHub stars"></a>
  <a href="https://glama.ai/mcp/servers/ordewell/ordewell"><img src="https://glama.ai/mcp/servers/ordewell/ordewell/badges/score.svg" alt="Ordewell MCP server on Glama"></a>
</p>

<p align="center">
  Ordewell ডেস্কটপ, টার্মিনাল ও VS Code-এর জন্য একটি ওপেন সোর্স এজেন্ট অর্কেস্ট্রেটর।
  একে একটি বড় লক্ষ্য দিন: প্ল্যানার সেটিকে একটি প্ল্যানে ভাগ করে, আর Claude Code, Codex ও
  অন্যান্য কোডিং এজেন্ট অংশগুলো নিয়ে একসঙ্গে কাজ করে, প্রতিটি কোডের টাস্ক নিজের git
  worktree-তে। ফলাফল দেখে মার্জ করেন আপনি।
</p>

<p align="center">
  প্ল্যান নিজের মতো বদলান, প্রতিটি টাস্কে আলাদা এজেন্ট দিন, অথবা বড় কোনো টাস্ক তার নিজস্ব
  প্ল্যানারের হাতে ছেড়ে দিন।
</p>

<p align="center">
  <a href="https://ordewell.ai/terminal#watch"><img src="assets/readme/hero-plan-to-run.webp" width="800" alt="টার্মিনালে Ordewell: একটি লক্ষ্য থেকে চারটি টাস্ক হয়, Claude Code, Codex ও OpenCode সেগুলো একসঙ্গে চালায়; ব্যর্থ একটি যাচাই ঠিক করা হয়; মার্জ করা ফলাফল হলো একটি সম্পূর্ণ ওয়েব পেজ।"></a>
</p>

| যেখানে ব্যবহার করবেন | ইনস্টল |
|---|---|
| ডেস্কটপ অ্যাপ | [macOS, Windows বা Linux-এর জন্য ডাউনলোড করুন](https://ordewell.ai/download) |
| টার্মিনাল | `curl -fsSL https://ordewell.ai/install.sh \| sh` (macOS ও Linux; Windows-এ [npm ব্যবহার করুন](#টার্মিনাল-অ্যাপ-ইনস্টল-করুন)) |
| VS Code | `code --install-extension ordewell.ordewell` |
| iPhone | [App Store](https://apps.apple.com/app/id6852482132): আপনার নিজের কম্পিউটারের এজেন্টদের অনুসরণ ও পরিচালনা করুন |

**যা লাগবে:** আপনি আগে থেকেই ব্যবহার করেন এমন একটি কোডিং এজেন্ট, যেমন Claude Code বা
Codex, ইনস্টল ও সাইন ইন করা অবস্থায়; অথবা কোনো প্রোভাইডারের API কী। Ordewell-এর কোনো
অ্যাকাউন্ট বা কী লাগে না।

এখনো কোনো কোডিং এজেন্ট নেই? `npx ordewell demo` আপনার টার্মিনালে Ordewell-এর একটি পুরো রান দেখাবে, এজেন্ট বা সাইন ইন ছাড়াই।

## প্রথম রানে যা হয়

1. Ordewell-এ আপনার প্রজেক্ট খুলুন। কোন কোন কোডিং এজেন্ট পাওয়া গেছে এবং প্রতিটিতে সাইন ইন
   করা আছে কি না, তা দেখানো হবে। একটি প্ল্যানার ও রানার বেছে নিয়ে আপনার লক্ষ্য লিখুন।
2. প্ল্যানার কোনো পরিবর্তন না করে আপনার রিপোজিটরি পড়ে, যা অস্পষ্ট তা জিজ্ঞেস করে, তারপর
   একটি প্ল্যান লেখে: নির্ভরতাসহ কয়েকটি টাস্ক, প্রতিটির নিজস্ব এজেন্ট ও মডেল।
3. আপনি প্ল্যানটি সম্পাদনা করে চালান। যেসব টাস্ক একে অন্যের ওপর নির্ভর করে না, সেগুলো
   পাশাপাশি চলে; git রিপোজিটরিতে প্রতিটি নিজের worktree-তে, নিজের ব্রাঞ্চে চলে।
4. প্রমাণ থাকলেই কেবল টাস্ক পাস হয়: এজেন্টের রিপোর্ট, অথবা স্ক্রিপ্টের ত্রুটিহীন সমাপ্তি।
   আপনি diff দেখেন, তারপর রানটি নিজের ব্রাঞ্চে মার্জ করেন বা বাতিল করেন।

এটি [ডেস্কটপ অ্যাপ](#ডেস্কটপ-অ্যাপ-ডাউনলোড-করুন), [টার্মিনাল](#টার্মিনাল-অ্যাপ-ইনস্টল-করুন),
[VS Code](#vs-code) বা কমান্ড লাইন থেকে ব্যবহার করুন। সবগুলোতেই প্ল্যান, রানার ও সেটিংস একই।
কোন কোন সংস্করণ ইনস্টল করা যায় ও সেগুলোর
রিলিজ নোট দেখতে [প্রকাশিত রিলিজগুলো](https://github.com/ordewell/ordewell/releases) দেখুন।

## কেন Ordewell

1. **যে প্ল্যান আপনি বদলাতে পারেন।** চালানোর আগে যেকোনো টাস্কের প্রম্পট, নির্ভরতা, এজেন্ট,
   মডেল, effort বা মোড বদলান। ডেস্কটপ অ্যাপে প্ল্যানটি তালিকা বা গ্রাফ হিসেবে দেখা যায়।
2. **প্রতিটি টাস্কের নিজের এজেন্ট।** Claude Code, Codex, OpenCode এবং আরও ১১টি এজেন্ট একই
   প্ল্যানে মিলিয়ে ব্যবহার করা যায়, আর সাইন ইন করা এজেন্টের জন্য বাড়তি API কী লাগে না।
   [সমর্থিত এজেন্টগুলো](docs/planners-and-runners.md#supported-agents) দেখুন।
3. **একসঙ্গে চলে, জট পাকায় না।** নির্ভরশীল টাস্ক তার দরকারি কাজ শেষ হওয়ার অপেক্ষা করে, আর
   মার্জ কনফ্লিক্ট হলে আপনাকে জিজ্ঞেস করার আগে একবার ঠিক করার চেষ্টা হয়।
   git রিপোজিটরি না থাকলে সব টাস্ক আপনার একই ফোল্ডারে কাজ করে।
4. **শেষ মানে প্রমাণ আছে।** রিপোর্ট ছাড়া ত্রুটিহীনভাবে শেষ হলেও তা ব্যর্থতা, আর দ্বিতীয় কোনো
   মডেল সিদ্ধান্ত দেয় না। যাচাই-ও-সংশোধন লুপ পাস না হওয়া বা নির্ধারিত সীমায় না পৌঁছানো
   পর্যন্ত যাচাই ও সংশোধন চালিয়ে যায়।
5. **কতটা নিজে থেকে চলবে, তা আপনার হাতে।** ডিফল্টভাবে প্ল্যান চালানো, চেকপয়েন্টের উত্তর
   দেওয়া ও মার্জ করা আপনার কাজ। autorun, স্বয়ংক্রিয় মার্জ ও Act সুপারভাইজার চালু করলে এটি
   নিজেই চালায় ও মার্জ করে; মার্জ কনফ্লিক্ট নিজে মেটাতে না পারলে আপনার ফাইলে হাত না দিয়ে আপনার অপেক্ষায় থাকে।

## ফিচার

<table>
  <tr><td><b>বড় লক্ষ্য</b></td><td>প্ল্যানার লক্ষ্যের বড় কোনো অংশ একটি নিজস্ব প্ল্যানারের হাতে দিতে পারে, যার প্ল্যান আপনি খুলে দেখতে পারেন। এটি ডিফল্টভাবে চালু; টোকেনের সীমায় পৌঁছালে প্রতিটি থেমে আপনাকে জিজ্ঞেস করে। <a href="https://ordewell.ai/docs#nested-plans">প্ল্যানের ভেতরে প্ল্যান</a> দেখুন।</td></tr>
  <tr><td><b>শুধু কোড নয়</b></td><td>কোডের টাস্কের পাশাপাশি শুধু-পড়ার গবেষণা, অপারেশন এবং আপনার সম্মতি পাওয়া স্ক্রিপ্টও প্ল্যানে রাখুন।</td></tr>
  <tr><td><b>রান নিয়ন্ত্রণ</b></td><td>টাস্ক লাইভ দেখুন, রিপোর্ট পড়ুন এবং চালানো বা মার্জ স্বয়ংক্রিয় হবে কি না ঠিক করুন।</td></tr>
  <tr><td><b>Worktree দিয়ে আলাদা রাখা</b></td><td>কোডের টাস্ক আলাদা git worktree-তে চালান, তারপর পরিবর্তন দেখে মার্জ করুন। worktree পরিবর্তনগুলো আলাদা রাখে, প্রবেশাধিকার নয়: <a href="SECURITY.md#what-a-tasks-agent-can-reach">টাস্কের এজেন্ট কোথায় পৌঁছাতে পারে</a> এবং <a href="https://ordewell.ai/docs#isolation">আলাদা রাখা ও হস্তান্তর</a> দেখুন।</td></tr>
  <tr><td><b>ব্যবহারের সীমা</b></td><td>এজেন্ট তার অ্যাকাউন্টের সীমায় পৌঁছালে টাস্ক থেমে থাকে। পরে আবার চালু করুন, অথবা বাকি কাজ অন্য এজেন্টকে দিন।</td></tr>
  <tr><td><b>প্ল্যানার বাছাই</b></td><td>বাড়তি API কী ছাড়াই সমর্থিত কোডিং এজেন্ট দিয়ে প্ল্যান করুন, অথবা কোনো API প্রোভাইডার ব্যবহার করুন। প্ল্যানার আপনার রিপোজিটরি পড়ে; পরিবর্তন হয় প্ল্যানের টাস্কের মাধ্যমে।</td></tr>
  <tr><td><b>ইন্টারফেস</b></td><td>ডেস্কটপ অ্যাপ, টার্মিনাল UI, VS Code এক্সটেনশন, CLI বা লোকাল API ব্যবহার করুন।</td></tr>
  <tr><td><b>স্কিল</b></td><td>দলের নির্দেশনা রিপোজিটরির স্কিলে রাখুন; প্ল্যানার সব রানারের টাস্কে সেগুলো জুড়ে দেয়।</td></tr>
</table>

## ডেস্কটপ অ্যাপ ডাউনলোড করুন

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/desktop-own-plan-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/desktop-own-plan-light.webp">
    <img src="assets/readme/desktop-own-plan-light.webp" width="900" alt="Ordewell ডেস্কটপ অ্যাপে সাতটি টাস্কের একটি প্ল্যান, যার চারটি চলছে। প্রথম টাস্ক Build the trail map খোলা হয়েছে এবং তার নিজস্ব একটি প্ল্যান দেখাচ্ছে: Claude Code, Codex ও OpenCode-এ চারটি টাস্ক, যেগুলো একটির পর একটি পাস হয়। এরপর সেটি আবার নিজের কার্ডে গুটিয়ে যায়, আর পুরো প্ল্যানটি পাস হয়ে গেছে।">
  </picture>
  <br>
  <sub>বড় কোনো টাস্কের নিজস্ব প্ল্যানার থাকতে পারে। তার প্ল্যান দেখতে টাস্কটি খুলুন।</sub>
</p>

[ordewell.ai/download](https://ordewell.ai/download) থেকে আপনার কম্পিউটারের ইনস্টলার নিন,
অথবা সরাসরি সর্বশেষ রিলিজ থেকে:

| অপারেটিং সিস্টেম | ডাউনলোড |
|---|---|
| macOS, Apple silicon | [Ordewell-mac-arm64.dmg](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-mac-arm64.dmg) |
| macOS, Intel | [Ordewell-mac-x64.dmg](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-mac-x64.dmg) |
| Windows | [Ordewell-win-x64.exe](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-win-x64.exe) · `winget install ordewell` |
| Linux | [Ordewell-linux-x64.AppImage](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-linux-x64.AppImage) বা [Ordewell-linux-x64.deb](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-linux-x64.deb) |
| চেকসাম | [SHA256SUMS](https://github.com/ordewell/ordewell/releases/latest/download/SHA256SUMS) |

এক কমান্ডে ইনস্টল, Homebrew, winget, সাইনিং ও আপডেটের কথা আছে
[ডেস্কটপ গাইডে](docs/desktop/README.md#install)।

## টার্মিনাল অ্যাপ ইনস্টল করুন

```bash
# macOS ও Linux: একক বাইনারি, Node.js লাগে না
curl -fsSL https://ordewell.ai/install.sh | sh

# Homebrew
brew install ordewell/tap/ordewell

# npm: Windows, Alpine Linux, অথবা আপনার পছন্দ হলে (Node.js 20.3 বা নতুন)
npm install -g ordewell
```

যেভাবেই ইনস্টল করুন, `ordewell update` দিয়ে Ordewell আপডেট হয়। অন্য ফোল্ডারে ইনস্টল বা
আনইনস্টলের মতো অপশন দেখতে চালান
`curl -fsSL https://ordewell.ai/install.sh | sh -s -- --help`।

**Windows-এ** npm দিয়ে ইনস্টল করুন। PowerShell যদি জানায় যে স্ক্রিপ্ট চালানো
নিষ্ক্রিয় আছে, তাহলে `npm.cmd` ও `ordewell.cmd` লিখুন, অথবা Command Prompt ব্যবহার করুন। [Git for Windows](https://gitforwindows.org/) লাগবে।
টার্মিনাল UI সরাসরি Windows-এ চলে; এতে মাউস ও পেস্ট ব্যবহারের জন্য Node.js 22.17 বা নতুন
সংস্করণ দরকার। [প্ল্যাটফর্ম নোট](https://ordewell.ai/docs#platforms) দেখুন।

### VS Code

[Marketplace](https://marketplace.visualstudio.com/items?itemName=ordewell.ordewell) থেকে Ordewell ইনস্টল করুন।
Cursor, Windsurf বা VSCodium হলে [Open VSX](https://open-vsx.org/extension/ordewell/ordewell) থেকে নিন।

### যা যা দরকার

ইনস্টল ও সাইন ইন করা একটি [সমর্থিত কোডিং এজেন্ট](https://ordewell.ai/docs#runners), অথবা
বিল্ট-ইন রানারের জন্য কোনো প্রোভাইডারের API কী। git ঐচ্ছিক; 2.38 বা নতুন সংস্করণ থাকলে ভালো:
তখন টাস্কগুলো নিজেদের worktree-তে চলে। git না থাকলে সরাসরি আপনার ফোল্ডারে চলে। Ordewell-এর
লেখা প্রতিটি কমিটের শেষে `Planned-with: Ordewell` ট্রেইলার থাকে, যা ডিফল্টভাবে চালু:
`ordewell trailer off` দিয়ে বন্ধ ও `ordewell trailer on` দিয়ে আবার চালু করা যায়। যে মার্জে
এটি প্রথমবার লেখা হবে, সেটির নিশ্চিতকরণে একবার জানানো হয়। এজেন্টের নিজের করা কমিটে এটি
যোগ হয় না।

## দ্রুত শুরু

**ডেস্কটপ অ্যাপ:** Ordewell খুলে **Open folder…** বেছে নিন (অথবা প্রজেক্টের ফোল্ডারটি
উইন্ডোতে টেনে আনুন), তারপর প্ল্যানারে লক্ষ্য লিখুন। কোন এজেন্ট পাওয়া গেছে এবং সাইন ইন করা
আছে কি না, তা স্বাগত উইন্ডোতে দেখা যায়। [ডেস্কটপ গাইড](docs/desktop/README.md) দেখুন।

**টার্মিনাল:** প্রজেক্টের ফোল্ডারে `ordewell` চালালে টার্মিনাল UI খুলবে, তারপর লক্ষ্য লিখুন।
এটি ইনস্টল করা কোডিং এজেন্ট খুঁজে নেয় এবং সাইন ইন করা প্রথমটি দিয়ে প্ল্যান করে, তাই আলাদা
সেটআপ লাগে না; `/planner` ও `/runners` দিয়ে পছন্দ বদলানো যায়।

**VS Code:** প্রজেক্টের ফোল্ডার ও Ordewell প্যানেল খুলে লক্ষ্য লিখুন।
সেটআপের জন্য [এক্সটেনশন গাইড](packages/vscode/README.md) দেখুন।

স্ক্রিপ্টে ব্যবহারের জন্য Ordewell-এ [কমান্ড লাইনের কাজের ধারাও](https://ordewell.ai/docs#first-plan)
আছে।
Cursor বা Zed-এর মতো MCP ক্লায়েন্ট থেকে ব্যবহার করতে [MCP দিয়ে Ordewell](docs/mcp.md) দেখুন।
SSH দিয়ে অন্য মেশিনে রান শুরু বা অনুসরণ করতে [রিমোট কন্ট্রোল](docs/remote.md) দেখুন।

Ordewell ব্যবহার করছেন? [আপনি এটি দিয়ে কী চালান, আমাদের জানান](https://github.com/ordewell/ordewell/discussions/987)।

## যেভাবে কাজ করে

একটি রান [আপনার প্রথম রানের](#প্রথম-রানে-যা-হয়) ধাপগুলোই অনুসরণ করে।
autorun ও স্বয়ংক্রিয় মার্জ ডিফল্টভাবে বন্ধ। প্ল্যান চালানোর আগেই, প্ল্যানিংয়ের সময় গবেষণার
টাস্ক শুরু হতে পারে, আর স্ক্রিপ্ট টাস্ক আপনার রান সেটিংস অনুযায়ী সম্মতি নিয়ে চলতে পারে।
[রান সেটিংস](https://ordewell.ai/docs#run-settings) দেখুন।

প্ল্যানার শুধু পড়ে; টাস্ক চলে আপনার হয়ে, প্ল্যানে দেওয়া মোডে। Full ও Guarded মোডে টাস্কের
এজেন্ট আপনার নাগালের সবকিছুতেই পৌঁছাতে পারে, Ordewell-এর নিজের daemon-সহ; শুধু-পড়ার টাস্ক
আবদ্ধ অবস্থায় চলে। কোন অংশ কী স্পর্শ করতে পারে তা জানতে
[SECURITY.md](SECURITY.md#what-each-part-can-touch) এবং
[টাস্কের এজেন্ট কোথায় পৌঁছাতে পারে](SECURITY.md#what-a-tasks-agent-can-reach) দেখুন।
git রিপোজিটরি না থাকলে বা আলাদা রাখা বন্ধ থাকলে টাস্কগুলো একই ওয়ার্কস্পেস ব্যবহার করে;
কিছু ফাইল worktree-গুলোর মধ্যেও ভাগ হতে পারে। বিস্তারিত জানতে
[আলাদা রাখা ও হস্তান্তর](https://ordewell.ai/docs#isolation) দেখুন।

## ডকুমেন্টেশন

[ডকুমেন্টেশনে](https://ordewell.ai/docs) প্ল্যানারের অপশন, স্কিল, কমান্ড, কনফিগারেশন ও
প্ল্যাটফর্ম নোট আছে। অ্যাপ ইনস্টল, এর উইন্ডো ও সেটিংসের কথা আছে
[ডেস্কটপ গাইডে](docs/desktop/README.md)। ডিজাইনের সিদ্ধান্তগুলো, বাতিল হওয়া বিকল্পসহ,
[আর্কিটেকচার ডিসিশন রেকর্ডে](docs/adr/) লেখা আছে, আর প্রজেক্টের শব্দগুলোর অর্থ আছে
[CONTEXT.md](CONTEXT.md)-তে। প্ল্যানার ও রানার কীভাবে তাদের মডেল ও ক্রেডেনশিয়াল পায়, তা
জানতে [প্ল্যানার ও রানার](docs/planners-and-runners.md) দেখুন। নিজের প্ল্যানার বা টাস্ক স্কিল
লিখতে [স্কিল গাইড](docs/skills.md) দেখুন। আপনার মেশিনে Codex-এর sandbox চালু না হলে
[সমস্যা সমাধান](docs/troubleshooting.md) দেখুন। পরীক্ষামূলক কন্টেইনার মোড প্রকাশিত সংস্করণে
বন্ধ থাকে; এর জন্য [কন্টেইনারে টাস্ক চালানো](docs/containers.md) দেখুন।
সবসময় চালু থাকা সার্ভারে এজেন্টদের কাজ চালিয়ে যেতে [ছোট সার্ভারে Ordewell চালানো](docs/server.md) দেখুন।

## অবদান রাখুন

আপনার অবদানকে স্বাগত জানাই। বিল্ডের ক্রম ও প্রজেক্টের গঠন জানতে
[CONTRIBUTING.md](CONTRIBUTING.md) পড়ুন, আর নিরাপত্তার সমস্যা পাবলিক ট্র্যাকারে না দিয়ে
[SECURITY.md](SECURITY.md) অনুযায়ী জানান।

শুরু করার ভালো জায়গা হলো
[good first issue](https://github.com/ordewell/ordewell/issues?q=is%3Aopen+label%3A%22good+first+issue%22)
লেবেলের ইস্যুগুলো এবং যেসব
[রানার ইন্টিগ্রেশনে](https://github.com/ordewell/ordewell/issues?q=is%3Aopen+label%3A%22runner+integration%22)
সাহায্য দরকার।

## কৃতজ্ঞতা

grilling, spec, architecture ও TDD স্কিলগুলো
[Matt Pocock-এর স্কিল](https://github.com/mattpocock/skills) (MIT) থেকে নিয়ে মানিয়ে নেওয়া।

## Ordewell যা পাঠায়

Ordewell যত নেটওয়ার্ক অনুরোধ পাঠায় এবং প্রতিটি কীভাবে বন্ধ করবেন:
[Ordewell যা পাঠায়](docs/what-ordewell-sends.md)।

Ordewell এখনো 1.0-এর আগের পর্যায়ে, তাই ছোট রিলিজেও এমন পরিবর্তন থাকতে পারে যাতে আগের কিছু
কাজ না করে। আপগ্রেডের আগে [চেঞ্জলগ](CHANGELOG.md) পড়ুন।

## লাইসেন্স

Ordewell [Apache License 2.0](LICENSE)-এর অধীনে প্রকাশিত। Ordewell নাম ও লোগো এই লাইসেন্সের
আওতায় পড়ে না; [NOTICE](NOTICE) দেখুন।
