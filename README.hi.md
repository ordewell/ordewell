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

यह README.md का हिन्दी अनुवाद है। अगर दोनों में कोई अंतर हो, तो मूल अंग्रेज़ी README.md को आधार मानें।

<p align="center">
  <a href="https://ordewell.ai"><strong>वेबसाइट</strong></a> ·
  <a href="https://ordewell.ai/docs">दस्तावेज़</a> ·
  <a href="https://ordewell.ai/news">समाचार</a>
  <br>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" alt="Apache 2.0 लाइसेंस"></a>
  <a href="https://www.npmjs.com/package/@ordewell/cli"><img src="https://img.shields.io/npm/v/@ordewell/cli" alt="npm"></a>
  <a href="https://github.com/ordewell/ordewell/actions/workflows/ci.yml"><img src="https://github.com/ordewell/ordewell/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/ordewell/ordewell/stargazers"><img src="https://img.shields.io/github/stars/ordewell/ordewell?style=flat" alt="GitHub पर स्टार"></a>
  <a href="https://glama.ai/mcp/servers/ordewell/ordewell"><img src="https://glama.ai/mcp/servers/ordewell/ordewell/badges/score.svg" alt="Glama पर Ordewell का MCP सर्वर"></a>
</p>

<p align="center">
  Ordewell डेस्कटॉप, टर्मिनल और VS Code के लिए एक ओपन सोर्स एजेंट ऑर्केस्ट्रेटर है।
  इसे एक बड़ा लक्ष्य दीजिए: प्लानर उसे एक प्लान में बाँटता है, और Claude Code, Codex तथा
  दूसरे कोडिंग एजेंट उसके हिस्सों पर एक साथ काम करते हैं, कोड का हर टास्क अपने अलग
  git worktree में। नतीजे की समीक्षा करके उसे आप मर्ज करते हैं।
</p>

<p align="center">
  आप प्लान बदल सकते हैं, हर टास्क के लिए अलग एजेंट चुन सकते हैं, या किसी बड़े
  टास्क को उसके अपने प्लानर को सौंप सकते हैं।
</p>

<p align="center">
  <a href="https://ordewell.ai/terminal#watch"><img src="assets/readme/hero-plan-to-run.webp" width="800" alt="टर्मिनल में Ordewell: एक लक्ष्य से चार टास्क बनते हैं, जिन्हें Claude Code, Codex और OpenCode एक साथ चलाते हैं; एक फ़ेल हुई जाँच ठीक की जाती है; मर्ज होने पर जो नतीजा मिलता है, वह एक तैयार वेब पेज है।"></a>
</p>

| कहाँ इस्तेमाल करें | कैसे इंस्टॉल करें |
|---|---|
| डेस्कटॉप ऐप | [macOS, Windows या Linux के लिए डाउनलोड करें](https://ordewell.ai/download) |
| टर्मिनल | `curl -fsSL https://ordewell.ai/install.sh \| sh` (macOS और Linux के लिए। Windows पर [npm इस्तेमाल करें](#टर्मिनल-ऐप-इंस्टॉल-करें)) |
| VS Code | `code --install-extension ordewell.ordewell` |
| iPhone | [App Store](https://apps.apple.com/app/id6852482132): अपने कंप्यूटर के एजेंटों का काम देखें और उन्हें निर्देश दें |

**शुरू करने के लिए** Claude Code या Codex जैसा कोई कोडिंग एजेंट इंस्टॉल करके
उसमें साइन इन करें। आप किसी प्रोवाइडर की API कुंजी भी इस्तेमाल कर सकते हैं।
Ordewell के लिए अलग अकाउंट या कुंजी की ज़रूरत नहीं है।

अभी कोई कोडिंग एजेंट नहीं है? `npx ordewell demo` चलाकर टर्मिनल में शुरू से
अंत तक एक पूरा रन देखें। डेमो देखने के लिए न तो एजेंट चाहिए और न ही साइन इन करना पड़ता है।

## पहली बार चलाने पर क्या होता है

1. Ordewell में अपना प्रोजेक्ट खोलें। यहाँ आपको दिखेगा कि कौन-कौन से कोडिंग
   एजेंट इंस्टॉल हैं और किनमें आपने साइन इन किया है। एक प्लानर और अपने रनर
   चुनें, फिर अपना लक्ष्य लिखें।
2. प्लानर आपकी रिपॉज़िटरी को बिना किसी बदलाव के पढ़ता है। जहाँ बात साफ़
   नहीं होती, वहाँ वह आपसे सवाल पूछता है। फिर वह प्लान बनाता है जिसमें हर
   टास्क का एजेंट, मॉडल और यह जानकारी होती है कि वह किन टास्क पर निर्भर है।
3. प्लान में ज़रूरी बदलाव करें और उसे चलाएँ। जो टास्क एक-दूसरे पर निर्भर
   नहीं हैं, वे एक साथ चलते हैं। Git रिपॉज़िटरी में हर टास्क की अपनी ब्रांच
   और अपना वर्कट्री होता है।
4. टास्क को पास होने के लिए एजेंट की रिपोर्ट या स्क्रिप्ट के सफलतापूर्वक
   चलने का प्रमाण चाहिए। बदलावों का डिफ़ देखें। फिर आप उन्हें अपनी ब्रांच
   में मर्ज कर सकते हैं या हटा सकते हैं।

Ordewell को [डेस्कटॉप ऐप](#डेस्कटॉप-ऐप-डाउनलोड-करें),
[टर्मिनल](#टर्मिनल-ऐप-इंस्टॉल-करें), [VS Code](#vs-code) या कमांड लाइन से
इस्तेमाल करें। इन सभी में वही प्लान, रनर और सेटिंग्स काम करते हैं।
इंस्टॉल करने के लिए उपलब्ध वर्शन और
उनके रिलीज़ नोट्स [यहाँ देखें](https://github.com/ordewell/ordewell/releases)।

## Ordewell क्यों चुनें

1. **प्लान अपने हिसाब से बदलें।** टास्क शुरू होने से पहले आप उसका प्रॉम्प्ट,
   डिपेंडेंसी, एजेंट, मॉडल, एफर्ट लेवल या मोड बदल सकते हैं।
   डेस्कटॉप ऐप में प्लान को सूची या ग्राफ़ के रूप में देखें।
2. **हर टास्क के लिए एजेंट चुनें।** एक ही प्लान में Claude Code, Codex,
   OpenCode और 11 अन्य एजेंटों का इस्तेमाल कर सकते हैं। जिस एजेंट में आप
   साइन इन कर चुके हैं, उसके लिए अलग API कुंजी की ज़रूरत नहीं है।
   [सभी समर्थित एजेंट देखें](docs/planners-and-runners.md#supported-agents)।
3. **कई टास्क एक साथ चलाएँ।** अगर कोई टास्क दूसरे टास्क पर निर्भर है, तो
   वह उसके पूरा होने तक इंतज़ार करता है। मर्ज कॉन्फ़्लिक्ट होने पर Ordewell
   आपसे मदद माँगने से पहले उसे ख़ुद सुलझाने की कोशिश करता है। Git रिपॉज़िटरी
   के बिना सभी टास्क एक ही फ़ोल्डर में चलते हैं।
4. **काम पूरा होने का प्रमाण पाएँ।** अगर एजेंट बिना किसी त्रुटि के बंद हो जाए
   लेकिन रिपोर्ट न दे, तो टास्क फ़ेल हो जाता है। इस फ़ैसले के लिए किसी दूसरे
   मॉडल का इस्तेमाल नहीं होता। जाँच और सुधार के लूप में हर बार जाँच फ़ेल होने पर
   एजेंट गड़बड़ी ठीक करता है और फिर से जाँच चलाता है। जाँच पास होने या कोशिशों की
   तय सीमा पूरी होने पर लूप रुक जाता है।
5. **कितना काम अपने आप हो, यह आप तय करें।** डिफ़ॉल्ट रूप से आप प्लान चलाते
   हैं, चेकपॉइंट पर जवाब देते हैं और बदलाव मर्ज करते हैं। ऑटोरन, ऑटोमैटिक
   मर्ज और Act सुपरवाइज़र चालू करने पर Ordewell प्लान चलाकर बदलाव ख़ुद मर्ज
   कर देता है। जो मर्ज कॉन्फ़्लिक्ट वह ख़ुद न सुलझा सके, उस पर वह आपके वर्किंग ट्री में कोई बदलाव
   किए बिना आपके फ़ैसले का इंतज़ार करता है।

## सुविधाएँ

<table>
  <tr><td><b>बड़े लक्ष्य</b></td><td>प्लानर लक्ष्य का कोई बड़ा हिस्सा एक अलग प्लानर को सौंप सकता है, जिसका प्लान आप खोलकर देख सकते हैं। यह डिफ़ॉल्ट रूप से चालू है; अपनी टोकन सीमा पर पहुँचकर हर ऐसा प्लानर रुकता है और आपसे पूछता है। <a href="https://ordewell.ai/docs#nested-plans">प्लान के अंदर प्लान</a> देखें।</td></tr>
  <tr><td><b>कोड के साथ दूसरे काम</b></td><td>कोडिंग के साथ-साथ प्लान में रीड-ओनली रिसर्च, ऑपरेशंस और आपकी अनुमति से चलने वाली स्क्रिप्ट भी शामिल करें।</td></tr>
  <tr><td><b>रन पर नियंत्रण</b></td><td>चलते हुए टास्क देखें, उनकी रिपोर्ट पढ़ें और तय करें कि Ordewell टास्क चलाने और बदलाव मर्ज करने का काम अपने आप करे या नहीं।</td></tr>
  <tr><td><b>अलग-अलग वर्कट्री</b></td><td>कोडिंग टास्क अलग-अलग Git वर्कट्री में चलाएँ, फिर बदलावों की समीक्षा करके उन्हें मर्ज करें। वर्कट्री हर टास्क के बदलाव अलग रखता है। इससे एजेंट की पहुँच सीमित नहीं होती। पढ़ें कि <a href="SECURITY.md#what-a-tasks-agent-can-reach">एजेंट की पहुँच कहाँ तक है</a> और <a href="https://ordewell.ai/docs#isolation">टास्क अलग कैसे रखे जाते हैं और काम कैसे सौंपा जाता है</a>।</td></tr>
  <tr><td><b>इस्तेमाल की सीमा</b></td><td>एजेंट के अकाउंट की सीमा पूरी होने पर टास्क रुक जाते हैं। बाद में वहीं से शुरू करें या बचा हुआ काम किसी दूसरे एजेंट को सौंप दें।</td></tr>
  <tr><td><b>प्लानर का चुनाव</b></td><td>बिना किसी अतिरिक्त API कुंजी के समर्थित कोडिंग एजेंट से प्लान बनवाएँ या किसी API प्रोवाइडर को चुनें। प्लानर रिपॉज़िटरी को सिर्फ़ पढ़ता है। बदलाव प्लान के टास्क चलने पर होते हैं।</td></tr>
  <tr><td><b>इंटरफ़ेस</b></td><td>डेस्कटॉप ऐप, टर्मिनल UI, VS Code एक्सटेंशन, CLI या लोकल API इस्तेमाल करें।</td></tr>
  <tr><td><b>स्किल्स</b></td><td>अपनी टीम के निर्देश रिपॉज़िटरी में स्किल्स के रूप में साझा करें। प्लानर इन्हें अलग-अलग रनर के टास्क से जोड़ता है।</td></tr>
</table>

## डेस्कटॉप ऐप डाउनलोड करें

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/desktop-own-plan-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/desktop-own-plan-light.webp">
    <img src="assets/readme/desktop-own-plan-light.webp" width="900" alt="Ordewell के डेस्कटॉप ऐप में सात टास्क का एक प्लान है, जिनमें से चार चल रहे हैं। पहला टास्क, Build the trail map, खोलने पर उसका अपना प्लान दिखता है: Claude Code, Codex और OpenCode पर चार टास्क, जो एक के बाद एक पास होते हैं। फिर वह वापस अपने कार्ड में बंद हो जाता है और पूरा प्लान पास हो चुका होता है।">
  </picture>
  <br>
  <sub>किसी बड़े टास्क का अपना प्लानर हो सकता है। उसका प्लान देखने के लिए टास्क खोलें।</sub>
</p>

अपने कंप्यूटर के लिए इंस्टॉलर [ordewell.ai/download](https://ordewell.ai/download)
से डाउनलोड करें या नीचे दिए गए लिंक से सीधे नवीनतम वर्शन डाउनलोड करें।

| ऑपरेटिंग सिस्टम | डाउनलोड |
|---|---|
| macOS, Apple silicon | [Ordewell-mac-arm64.dmg](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-mac-arm64.dmg) |
| macOS, Intel | [Ordewell-mac-x64.dmg](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-mac-x64.dmg) |
| Windows | [Ordewell-win-x64.exe](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-win-x64.exe) · `winget install ordewell` |
| Linux | [Ordewell-linux-x64.AppImage](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-linux-x64.AppImage) या [Ordewell-linux-x64.deb](https://github.com/ordewell/ordewell/releases/latest/download/Ordewell-linux-x64.deb) |
| चेकसम | [SHA256SUMS](https://github.com/ordewell/ordewell/releases/latest/download/SHA256SUMS) |

एक कमांड से ऐप इंस्टॉल करने, Homebrew, winget, कोड साइनिंग और अपडेट की
जानकारी [डेस्कटॉप गाइड](docs/desktop/README.md#install) में देखें।

## टर्मिनल ऐप इंस्टॉल करें

```bash
# macOS और Linux के लिए स्टैंडअलोन बाइनरी। Node.js की ज़रूरत नहीं है।
curl -fsSL https://ordewell.ai/install.sh | sh

# Homebrew
brew install ordewell/tap/ordewell

# Windows और Alpine Linux के लिए या अगर आप npm पसंद करते हैं। Node.js 20.3 या नया वर्शन चाहिए।
npm install -g ordewell
```

आपने Ordewell किसी भी तरीके से इंस्टॉल किया हो, अपडेट करने के लिए
`ordewell update` चलाएँ। किसी दूसरे फ़ोल्डर में इंस्टॉल करने या ऐप हटाने
जैसे विकल्प देखने के लिए
`curl -fsSL https://ordewell.ai/install.sh | sh -s -- --help` चलाएँ।

**Windows पर** npm से इंस्टॉल करें। अगर PowerShell कहे कि स्क्रिप्ट चलाना
बंद है, तो `npm.cmd` और `ordewell.cmd` टाइप करें, या Command Prompt का इस्तेमाल करें। [Git for Windows](https://gitforwindows.org/)
ज़रूरी है। टर्मिनल UI सीधे Windows पर चलता है। इसमें माउस और पेस्ट का
इस्तेमाल करने के लिए Node.js 22.17 या उससे नया वर्शन चाहिए।
[प्लैटफ़ॉर्म से जुड़ी जानकारी देखें](https://ordewell.ai/docs#platforms)।

### VS Code

Ordewell को [Marketplace](https://marketplace.visualstudio.com/items?itemName=ordewell.ordewell)
से इंस्टॉल करें। Cursor, Windsurf या VSCodium के लिए
[Open VSX](https://open-vsx.org/extension/ordewell/ordewell) से इंस्टॉल करें।

### क्या चाहिए

किसी [समर्थित कोडिंग एजेंट](https://ordewell.ai/docs#runners) को इंस्टॉल
करके उसमें साइन इन करें या बिल्ट-इन रनर के लिए किसी प्रोवाइडर की API कुंजी
इस्तेमाल करें। Git वैकल्पिक है। हम Git 2.38 या उससे नए वर्शन की सलाह देते
हैं ताकि हर टास्क अपने वर्कट्री में चले। Git के बिना टास्क सीधे आपके फ़ोल्डर
में चलते हैं।

डिफ़ॉल्ट रूप से Ordewell अपने हर कमिट के संदेश के अंत में
`Planned-with: Ordewell` जोड़ता है। इसे बंद करने के लिए `ordewell trailer off`
और फिर से चालू करने के लिए `ordewell trailer on` चलाएँ। जिस मर्ज में यह
पंक्ति पहली बार जुड़ने वाली होती है, उसमें पुष्टि माँगते समय आपको एक बार
इसकी सूचना मिलती है। एजेंट के ख़ुद किए गए कमिट में यह पंक्ति नहीं जुड़ती।

## शुरुआत कैसे करें

Ordewell का **डेस्कटॉप ऐप** खोलें और **Open folder…** चुनें या अपने प्रोजेक्ट
का फ़ोल्डर खींचकर विंडो पर छोड़ें। फिर प्लानर में अपना लक्ष्य लिखें।
स्वागत स्क्रीन पर दिखता है कि कौन-कौन से एजेंट मिले और किनमें आपने साइन इन
किया है। [डेस्कटॉप गाइड पढ़ें](docs/desktop/README.md)।

**टर्मिनल** में अपने प्रोजेक्ट के फ़ोल्डर से `ordewell` चलाएँ और टर्मिनल UI
खुलने पर अपना लक्ष्य लिखें। Ordewell इंस्टॉल किए गए कोडिंग एजेंट ढूँढता है
और उनमें से पहले ऐसे एजेंट से प्लान बनवाता है जिसमें आपने साइन इन किया है।
अलग से सेटअप की ज़रूरत नहीं है। अपनी पसंद बदलने के लिए `/planner` और
`/runners` इस्तेमाल करें।

**VS Code** में अपने प्रोजेक्ट का फ़ोल्डर और Ordewell पैनल खोलें, फिर अपना
लक्ष्य लिखें। सेटअप के लिए [एक्सटेंशन गाइड](packages/vscode/README.md) देखें।

स्क्रिप्ट लिखने के लिए Ordewell के
[कमांड लाइन वर्कफ़्लो](https://ordewell.ai/docs#first-plan) इस्तेमाल करें।
Cursor या Zed जैसे MCP क्लाइंट के लिए [MCP के ज़रिए Ordewell](docs/mcp.md)
पढ़ें। SSH के ज़रिए दूसरी मशीन पर रन शुरू करने या उसकी प्रगति देखने के लिए
[रिमोट कंट्रोल](docs/remote.md) देखें।

Ordewell इस्तेमाल कर रहे हैं? [हमें बताएँ कि आप इससे क्या चलाते हैं](https://github.com/ordewell/ordewell/discussions/987)।

## Ordewell कैसे काम करता है

हर रन में [पहले रन](#पहली-बार-चलाने-पर-क्या-होता-है) वाले चरण होते हैं।
डिफ़ॉल्ट रूप से ऑटोरन और ऑटोमैटिक मर्ज बंद रहते हैं। रिसर्च के टास्क प्लान
बनाते समय ही शुरू हो सकते हैं, भले ही आपने अभी प्लान न चलाया हो। आपकी अनुमति और रन
की सेटिंग्स के अनुसार स्क्रिप्ट भी चल सकती हैं।
[रन की सेटिंग्स देखें](https://ordewell.ai/docs#run-settings)।

प्लानर सिर्फ़ पढ़ता है। हर टास्क आपके यूज़र अकाउंट से उसी मोड में चलता है जो
प्लान में तय हुआ है। Full और Guarded मोड में टास्क के एजेंट की पहुँच उन सभी
चीज़ों तक होती है जिन तक आपकी पहुँच है। इनमें Ordewell का अपना डेमन भी
शामिल है। रीड-ओनली टास्क एक अलग, सीमित वातावरण में चलते हैं।
[SECURITY.md](SECURITY.md#what-each-part-can-touch) में पढ़ें कि हर हिस्से
की पहुँच कहाँ तक है। यह भी देखें कि
[टास्क का एजेंट किन चीज़ों तक पहुँच सकता है](SECURITY.md#what-a-tasks-agent-can-reach)।
Git रिपॉज़िटरी न होने पर या आइसोलेशन बंद होने पर सभी टास्क एक ही वर्कस्पेस
में चलते हैं। अलग-अलग वर्कट्री के बीच भी कुछ फ़ाइलें साझा हो सकती हैं।
ज़्यादा जानकारी के लिए पढ़ें कि
[टास्क अलग कैसे रखे जाते हैं और काम कैसे सौंपा जाता है](https://ordewell.ai/docs#isolation)।

## दस्तावेज़

[दस्तावेज़ों](https://ordewell.ai/docs) में प्लानर के विकल्प, स्किल्स, कमांड,
कॉन्फ़िगरेशन और अलग-अलग प्लैटफ़ॉर्म की जानकारी है।
[डेस्कटॉप गाइड](docs/desktop/README.md) में ऐप इंस्टॉल करने, उसकी विंडो और
सेटिंग्स की जानकारी है। डिज़ाइन के फ़ैसले और जो विकल्प नहीं चुने गए, वे
[आर्किटेक्चर डिसीज़न रिकॉर्ड्स](docs/adr/) में दर्ज हैं।
[CONTEXT.md](CONTEXT.md) में प्रोजेक्ट की शब्दावली समझाई गई है।

प्लानर और रनर को अपने मॉडल और क्रेडेंशियल कैसे मिलते हैं, यह समझने के लिए
[प्लानर और रनर](docs/planners-and-runners.md) पढ़ें। प्लानर या टास्क के लिए
अपनी स्किल्स लिखने के लिए [स्किल्स गाइड](docs/skills.md) देखें।
अगर आपकी मशीन पर Codex का सैंडबॉक्स शुरू नहीं हो रहा है, तो
[समस्या सुलझाने की गाइड](docs/troubleshooting.md) देखें। कंटेनर मोड अभी
प्रयोग के चरण में है और प्रकाशित वर्शन में बंद रहता है। इसके बारे में
[कंटेनर में टास्क चलाने की गाइड](docs/containers.md) पढ़ें।
हमेशा चालू रहने वाले सर्वर पर एजेंट को काम करते रखने के लिए [छोटे सर्वर पर Ordewell चलाना](docs/server.md) देखें।

## योगदान कैसे दें

आपके योगदान का स्वागत है। प्रोजेक्ट की संरचना और बिल्ड का क्रम समझने के लिए
[CONTRIBUTING.md](CONTRIBUTING.md) पढ़ें। सुरक्षा से जुड़ी समस्या की रिपोर्ट
[SECURITY.md](SECURITY.md) में दिए गए तरीके से करें। इसे सार्वजनिक इश्यू
ट्रैकर पर साझा न करें।

शुरुआत के लिए आप
[good first issue](https://github.com/ordewell/ordewell/issues?q=is%3Aopen+label%3A%22good+first+issue%22)
लेबल वाले इश्यू देख सकते हैं या
[रनर इंटीग्रेशन](https://github.com/ordewell/ordewell/issues?q=is%3Aopen+label%3A%22runner+integration%22)
से जुड़े खुले इश्यू में मदद कर सकते हैं।

## आभार

grilling, spec, architecture और TDD स्किल्स को
[Matt Pocock की स्किल्स](https://github.com/mattpocock/skills) (MIT) से
लेकर इस प्रोजेक्ट के लिए ढाला गया है।

## Ordewell क्या भेजता है

Ordewell कौन-कौन सी नेटवर्क रिक्वेस्ट भेजता है और हर रिक्वेस्ट को कैसे बंद
करें, जानने के लिए [यह गाइड पढ़ें](docs/what-ordewell-sends.md)।

Ordewell अभी वर्शन 1.0 तक नहीं पहुँचा है। माइनर रिलीज़ में भी ऐसे बदलाव
हो सकते हैं जिनसे आपका मौजूदा सेटअप काम करना बंद कर दे। अपग्रेड करने से
पहले [चेंजलॉग](CHANGELOG.md) पढ़ें।

## लाइसेंस

Ordewell [Apache License 2.0](LICENSE) के तहत उपलब्ध है। Ordewell का नाम और
लोगो इस लाइसेंस के दायरे में नहीं आते। [NOTICE](NOTICE) देखें।
