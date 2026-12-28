#!/usr/bin/env node
// Draws the App Store page as the store would, from ios/store, to be looked at before anything is sent:
//
//   node scripts/app-store-preview.mjs <folder>     writes index.html there, with the pictures beside it
//
// A page of its own: it loads nothing from anywhere, and works opened as a file.
import { copyFileSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readPage } from './app-store.mjs';

const CATEGORY = { DEVELOPER_TOOLS: 'Developer Tools', PRODUCTIVITY: 'Productivity' };

export function writePreview(root, out) {
  const page = readPage(root);
  const escaped = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  const text = Object.fromEntries(page.texts.map(({ field, value }) => [field, escaped(value)]));
  const category = CATEGORY[text.primaryCategory] ?? text.primaryCategory;

  mkdirSync(join(out, 'pictures'), { recursive: true });
  copyFileSync(join(root, 'ios/App/Assets.xcassets/AppIcon.appiconset/icon.png'), join(out, 'pictures', 'icon.png'));
  const shots = Object.fromEntries(page.sets.map(({ folder, pictures }) => [folder, pictures.map(({ fileName, bytes }) => {
    const name = `${fileName.slice(0, -17)}.png`;
    writeFileSync(join(out, 'pictures', name), bytes);
    return `<img src="pictures/${name}?${fileName.slice(-16, -4)}" alt="${name.slice(folder.length + 3, -4)}">`;
  })]));

  const store = (device, folder) => `
    <article class="store ${device}">
      <header>
        <img class="icon" src="pictures/icon.png" alt="">
        <div><h2>${text.name}</h2><p class="dim">${text.subtitle}</p><span class="get">Get</span></div>
      </header>
      <ul class="facts">
        <li><small>Age rating</small><b>4+</b><span>Years</span></li>
        <li><small>Category</small><b class="glyph">&lt;/&gt;</b><span>${category}</span></li>
        <li><small>Developer</small><b class="glyph">◉</b><span>Your name</span></li>
        <li><small>Language</small><b>EN</b><span>English</span></li>
      </ul>
      <div class="shots" tabindex="0" role="group" aria-label="Pictures">${shots[folder].join('')}</div>
      <p class="devices dim">iPhone and iPad</p>
      <section class="words"><p>${text.promotionalText}</p><details><summary>more</summary><p>${text.description}</p></details></section>
      <section><h3>What’s New</h3><p class="new">${text.whatsNew}</p></section>
      <section><h3>App Privacy</h3><div class="card"><b>Data Not Linked to You</b><p class="dim">The following data may be collected but it is not linked to your identity:</p><p>Identifiers</p></div></section>
      <section><h3>Information</h3><dl>
        <div><dt>Seller</dt><dd>Your name, as Apple has it</dd></div>
        <div><dt>Category</dt><dd>${category}</dd></div>
        <div><dt>Compatibility</dt><dd>iOS 18.0 or iPadOS 18.0, or later</dd></div>
        <div><dt>Languages</dt><dd>English</dd></div>
        <div><dt>Age Rating</dt><dd>4+</dd></div>
        <div><dt>Copyright</dt><dd>© ${text.copyright}</dd></div>
        <div><dt>Developer Website</dt><dd>${text.marketingUrl}</dd></div>
        <div><dt>Support</dt><dd>${text.supportUrl}</dd></div>
        <div><dt>Privacy Policy</dt><dd>${text.privacyPolicyUrl}</dd></div>
      </dl></section>
    </article>`;

  writeFileSync(join(out, 'index.html'), `<!doctype html>
<html lang="en" data-look="dark">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' file:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>Ordewell on the App Store: preview</title>
<style>
  :root { color-scheme: light; --ground: #e9ecef; --page: #fff; --ink: #000; --dim: #6c6c72; --line: #d9d9de; --card: #f2f2f7; --blue: #0071e3; --rim: #1b1d20; }
  :root[data-look=dark] { color-scheme: dark; --ground: #16181b; --page: #000; --ink: #fff; --dim: #98989f; --line: #2f2f33; --card: #1c1c1e; --blue: #0a84ff; --rim: #3a3d42; }
  * { box-sizing: border-box; margin: 0; }
  body { background: var(--ground); color: var(--ink); font: 17px/1.35 -apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif; padding: 32px clamp(16px, 4vw, 56px) 80px; -webkit-font-smoothing: antialiased; }
  .bar { display: flex; flex-wrap: wrap; gap: 12px 24px; align-items: baseline; justify-content: space-between; max-width: 1240px; margin: 0 auto 32px; }
  .bar h1 { font-size: 22px; letter-spacing: -.02em; }
  .bar button { font: inherit; font-size: 15px; color: inherit; background: var(--page); border: 1px solid var(--line); border-radius: 99px; padding: 8px 16px; cursor: pointer; }
  .bar button[aria-pressed=true] { background: var(--blue); border-color: var(--blue); color: #fff; }
  .dim { color: var(--dim); }
  .stage { display: flex; flex-wrap: wrap; gap: 40px; justify-content: center; align-items: flex-start; }
  .device { background: var(--page); border: 10px solid var(--rim); overflow: hidden; flex: none; }
  .device > * { height: 100%; overflow-y: auto; }
  .device.phone { width: min(413px, 100%); height: 872px; border-radius: 58px; }
  .device.pad { width: 780px; height: 1010px; border-radius: 34px; }
  .device.pad > * { zoom: .7364; }
  .store { padding: 64px 20px 40px; }
  .store.pad { padding: 56px 40px 40px; }
  .store header { display: flex; gap: 16px; }
  .icon { width: 118px; height: 118px; border-radius: 27px; border: .5px solid var(--line); flex: none; }
  .store.pad .icon { width: 160px; height: 160px; border-radius: 36px; }
  .store header div { display: flex; flex-direction: column; align-items: flex-start; }
  h2 { font-size: 22px; line-height: 1.15; letter-spacing: -.01em; }
  .store.pad h2 { font-size: 30px; }
  .store header .dim { font-size: 15px; margin-top: 3px; }
  .get { margin-top: auto; background: var(--blue); color: #fff; font-weight: 700; font-size: 15px; border-radius: 99px; padding: 6px 21px; }
  .facts { list-style: none; padding: 14px 0; margin: 20px 0; border-block: .5px solid var(--line); display: flex; overflow-x: auto; text-align: center; color: var(--dim); }
  .facts li { flex: 1 0 98px; padding: 0 8px; display: grid; gap: 3px; border-left: .5px solid var(--line); font-size: 12px; justify-items: center; }
  .facts li:first-child { border: 0; }
  .facts small { font-size: 11px; font-weight: 600; text-transform: uppercase; }
  .facts b { font-size: 20px; line-height: 26px; }
  .facts .glyph { font-size: 17px; }
  .shots { display: flex; gap: 10px; overflow-x: auto; margin: 0 -20px; padding: 0 20px; scroll-snap-type: x proximity; scroll-padding: 20px; }
  .shots img { width: 232px; border-radius: 24px; border: .5px solid var(--line); scroll-snap-align: start; flex: none; display: block; }
  .store.pad .shots { margin: 0 -40px; padding: 0 40px; gap: 16px; scroll-padding: 40px; }
  .store.pad .shots img { width: 440px; border-radius: 16px; }
  .devices { font-size: 12px; font-weight: 600; padding: 12px 0; border-bottom: .5px solid var(--line); }
  .words { padding: 16px 0 24px; font-size: 15px; }
  .words p, .new { white-space: pre-line; }
  .new { font-size: 15px; }
  .words details { margin-top: 12px; }
  .words summary { color: var(--blue); cursor: pointer; list-style: none; text-align: right; }
  .words summary::-webkit-details-marker { display: none; }
  .words details[open] summary { display: none; }
  h3 { font-size: 20px; margin: 20px 0 10px; }
  .card { background: var(--card); border-radius: 16px; padding: 18px; text-align: center; font-size: 14px; display: grid; gap: 6px; }
  .card b { font-size: 16px; }
  dl { font-size: 14px; }
  dl div { display: flex; gap: 20px; justify-content: space-between; padding: 11px 0; border-bottom: .5px solid var(--line); }
  dt { color: var(--dim); flex: none; }
  dd { text-align: right; overflow-wrap: anywhere; }
  .below { max-width: 1240px; margin: 56px auto 0; display: grid; grid-template-columns: 393px minmax(0, 1fr); gap: 40px 64px; font-size: 14px; }
  .below h4 { font-size: 15px; margin-bottom: 12px; }
  .result { width: min(393px, 100%); background: var(--page); border-radius: 24px; padding: 16px 20px 20px; }
  .result header { display: flex; gap: 12px; align-items: center; margin-bottom: 14px; }
  .result header img { width: 62px; height: 62px; border-radius: 14px; border: .5px solid var(--line); }
  .result header div { flex: 1; min-width: 0; }
  .result b { font-size: 17px; font-weight: 500; }
  .result .get { background: var(--card); color: var(--blue); margin: 0; }
  .result .three { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
  .result .three img { width: 100%; border-radius: 12px; border: .5px solid var(--line); display: block; }
  .notes { max-width: 720px; font-size: 13px; line-height: 1.5; }
  .notes p { white-space: pre-line; }
  @media (max-width: 860px) { .below { grid-template-columns: minmax(0, 1fr); } .device.pad { width: min(372px, 100%); height: 500px; border-width: 7px; border-radius: 22px; } .device.pad > * { zoom: .347; } }
</style>
<div class="bar">
  <h1>Ordewell on the App Store: preview</h1>
  <span><button data-look="light">Light</button> <button data-look="dark">Dark</button></span>
</div>
<div class="stage">
  <div class="device phone">${store('phone', 'iphone-6.3')}</div>
  <div class="device pad">${store('pad', 'ipad-13')}</div>
</div>
<div class="below">
  <div><h4>In search</h4>
    <div class="result"><header><img src="pictures/icon.png" alt=""><div><b>${text.name}</b><p class="dim">${text.subtitle}</p></div><span class="get">Get</span></header>
    <div class="three">${shots['iphone-6.3'].slice(0, 3).join('')}</div></div>
  </div>
  <div class="notes"><h4>Notes for App Review, which only Apple reads</h4><p>${text.notes}</p></div>
</div>
<script>
  const root = document.documentElement;
  const buttons = [...document.querySelectorAll('button[data-look]')];
  const show = (look) => { root.dataset.look = look; for (const one of buttons) one.setAttribute('aria-pressed', one.dataset.look === look); };
  for (const one of buttons) one.onclick = () => show(one.dataset.look);
  show('dark');
</script>
</html>
`);
}

// Node resolves links in its own address and not in the argument: under one, macOS's temporary folder included, it would do nothing and exit 0.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href) {
  if (!process.argv[2]) throw new Error('Name the folder to write the preview in.');
  writePreview(resolve(dirname(fileURLToPath(import.meta.url)), '..'), resolve(process.argv[2]));
  console.log(join(resolve(process.argv[2]), 'index.html'));
}
