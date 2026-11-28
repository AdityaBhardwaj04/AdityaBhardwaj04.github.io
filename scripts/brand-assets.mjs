#!/usr/bin/env node
/**
 * BLACKBOX brand asset generator (favicons + Open Graph images).
 *
 * Renders SVG/HTML with a local headless Chrome over the DevTools protocol and
 * writes static files into public/ (committed; NOT run during CI builds).
 *
 *   node scripts/brand-assets.mjs                 # favicons + site OG images
 *   node scripts/brand-assets.mjs --article <slug> # + src/content/writeups/<slug>/images/og.png
 *
 * Chrome is found via $CHROME_PATH or the usual install locations.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const GREEN = '#00ff41';
const BG = '#040d0f';
const BORDER = '#0d2b26';
const GRAY = '#8f9f9b';

// ------------------------------------------------------------------ artwork

/** `>_` terminal glyph — geometric paths, no font dependency, legible at 16px. */
export const faviconSvg = ({ rounded = true } = {}) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">` +
  (rounded
    ? `<rect x="2" y="2" width="60" height="60" rx="12" fill="${BG}" stroke="${GREEN}" stroke-width="3"/>`
    : `<rect width="64" height="64" fill="${BG}"/><rect x="5" y="5" width="54" height="54" rx="9" fill="none" stroke="${GREEN}" stroke-width="2.5"/>`) +
  `<path d="M15 21 L28 32 L15 43" fill="none" stroke="${GREEN}" stroke-width="5.5" stroke-linecap="square"/>` +
  `<rect x="32" y="39" width="17" height="5.5" fill="${GREEN}"/></svg>`;

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Reusable 1200x630 Open Graph card in the BLACKBOX terminal style. */
function ogHtml({ command, eyebrow, title, subtitle, chips, footer }) {
  return `<!doctype html><html><head><meta charset="utf-8">
<link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;700&display=block" rel="stylesheet">
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  html, body { width: 1200px; height: 630px; background: ${BG}; overflow: hidden; }
  body { font-family: 'JetBrains Mono', monospace; color: ${GREEN}; padding: 40px 56px; display: flex; flex-direction: column;
         background-image: linear-gradient(rgba(0,255,65,0.035) 1px, transparent 1px), linear-gradient(90deg, rgba(0,255,65,0.035) 1px, transparent 1px);
         background-size: 40px 40px; }
  .frame { position: absolute; inset: 18px; border: 2px solid ${BORDER}; border-radius: 10px; pointer-events: none; }
  .bar { display: flex; justify-content: space-between; align-items: center; color: ${GRAY}; font-size: 22px; padding-bottom: 18px; border-bottom: 2px solid ${BORDER}; }
  .bar b { color: ${GREEN}; }
  .secure { color: ${GREEN}; font-weight: 700; text-shadow: 0 0 8px rgba(0,255,65,0.6); }
  .main { flex: 1; display: flex; flex-direction: column; justify-content: center; gap: 18px; }
  .cmd { font-size: 24px; color: ${GRAY}; } .cmd b { color: ${GREEN}; }
  .eyebrow { font-size: 22px; color: ${GRAY}; letter-spacing: 0.12em; text-transform: uppercase; }
  h1 { font-size: ${title.length > 48 ? 52 : 64}px; line-height: 1.15; font-weight: 700; text-shadow: 0 0 10px rgba(0,255,65,0.55), 0 0 26px rgba(0,255,65,0.25); max-width: 1060px; }
  .sub { font-size: 26px; color: ${GRAY}; line-height: 1.45; max-width: 1040px; }
  .chips { display: flex; gap: 12px; flex-wrap: wrap; }
  .chip { font-size: 19px; border: 2px solid rgba(0,255,65,0.45); background: rgba(0,59,20,0.35); padding: 6px 14px; border-radius: 6px; font-weight: 700; }
  .foot { display: flex; justify-content: space-between; align-items: center; font-size: 22px; color: ${GRAY}; padding-top: 18px; border-top: 2px solid ${BORDER}; }
  .foot b { color: ${GREEN}; }
  .cursor { display: inline-block; width: 0.55em; height: 0.95em; background: ${GREEN}; vertical-align: -0.12em; margin-left: 6px; }
</style></head><body><div class="frame"></div>
  <div class="bar"><span><b>&gt;_</b> root@aditya:~#</span><span class="secure">■ SECURE CONNECTION ESTABLISHED</span></div>
  <div class="main">
    <div class="cmd"><b>root@aditya:~#</b> ${esc(command)}</div>
    ${eyebrow ? `<div class="eyebrow">${esc(eyebrow)}</div>` : ''}
    <h1>${esc(title)}<span class="cursor"></span></h1>
    ${subtitle ? `<div class="sub">${esc(subtitle)}</div>` : ''}
    ${chips?.length ? `<div class="chips">${chips.map(c => `<span class="chip">${esc(c)}</span>`).join('')}</div>` : ''}
  </div>
  <div class="foot"><span><b>BLACKBOX</b> — Aditya Bhardwaj</span><span>${esc(footer ?? 'adityabhardwaj04.github.io')}</span></div>
</body></html>`;
}

// ------------------------------------------------------------------ chrome

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ].filter(Boolean);
  const found = candidates.find(p => fs.existsSync(p));
  if (!found) throw new Error('Chrome not found — set CHROME_PATH');
  return found;
}

async function withChrome(fn) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-brand-'));
  // Port 0: Chrome picks a free port (avoids OS-reserved ranges) and reports it in DevToolsActivePort.
  const proc = spawn(findChrome(), ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--hide-scrollbars', 'about:blank']);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  try {
    let wsUrl;
    const portFile = path.join(profile, 'DevToolsActivePort');
    for (let i = 0; i < 80 && !wsUrl; i++) {
      await sleep(250);
      if (!fs.existsSync(portFile)) continue;
      const port = fs.readFileSync(portFile, 'utf8').split(/\r?\n/)[0].trim();
      try { wsUrl = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t => t.type === 'page')?.webSocketDebuggerUrl; } catch {}
    }
    if (!wsUrl) throw new Error('Could not connect to headless Chrome DevTools');
    const ws = new WebSocket(wsUrl);
    await new Promise(r => ws.addEventListener('open', r));
    let id = 0;
    const pending = new Map();
    ws.addEventListener('message', ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
    const send = (method, params = {}) => new Promise((res, rej) => {
      const i = ++id; pending.set(i, m => (m.error ? rej(new Error(`${method}: ${m.error.message} ${m.error.data ?? ""}`)) : res(m.result)));
      ws.send(JSON.stringify({ id: i, method, params }));
    });
    await send('Page.enable');
    /** Render HTML at w x h and return PNG bytes. */
    const render = async (html, w, h, { transparent = false } = {}) => {
      await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
      await send('Emulation.setDefaultBackgroundColorOverride', transparent ? { color: { r: 0, g: 0, b: 0, a: 0 } } : {});
      const frameId = (await send('Page.getFrameTree')).frameTree.frame.id;
      await send('Page.setDocumentContent', { frameId, html });
      await send('Runtime.evaluate', { expression: 'document.fonts.ready.then(() => new Promise(r => setTimeout(r, 150)))', awaitPromise: true });
      const { data } = await send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: w, height: h, scale: 1 } });
      return Buffer.from(data, 'base64');
    };
    await fn(render);
    ws.close();
  } finally {
    proc.kill();
    await sleep(300);
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** ICO container holding PNG-encoded images (supported by all current browsers). */
function buildIco(pngs) {
  const header = Buffer.alloc(6 + 16 * pngs.length);
  header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(pngs.length, 4);
  let offset = header.length;
  pngs.forEach(({ size, data }, i) => {
    const e = 6 + 16 * i;
    header.writeUInt8(size >= 256 ? 0 : size, e); header.writeUInt8(size >= 256 ? 0 : size, e + 1);
    header.writeUInt16LE(1, e + 4); header.writeUInt16LE(32, e + 6);
    header.writeUInt32LE(data.length, e + 8); header.writeUInt32LE(offset, e + 12);
    offset += data.length;
  });
  return Buffer.concat([header, ...pngs.map(p => p.data)]);
}

const svgPage = (svg, size) =>
  `<!doctype html><html><body style="margin:0;background:transparent"><img width="${size}" height="${size}" style="display:block" src="data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}"></body></html>`;

// ------------------------------------------------------------------ main

const args = process.argv.slice(2);
const articleSlug = args.includes('--article') ? args[args.indexOf('--article') + 1] : undefined;
const write = (file, data) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data); console.log('wrote', path.relative(ROOT, file), `(${data.length} B)`); };

await withChrome(async render => {
  write(path.join(PUBLIC, 'favicon.svg'), Buffer.from(faviconSvg()));
  const ico = [];
  for (const size of [16, 32, 48]) ico.push({ size, data: await render(svgPage(faviconSvg(), size), size, size, { transparent: true }) });
  write(path.join(PUBLIC, 'favicon.ico'), buildIco(ico));
  write(path.join(PUBLIC, 'apple-touch-icon.png'), await render(svgPage(faviconSvg({ rounded: false }), 180), 180, 180));
  for (const size of [192, 512]) write(path.join(PUBLIC, `icon-${size}.png`), await render(svgPage(faviconSvg({ rounded: false }), size), size, size));

  write(path.join(PUBLIC, 'og', 'og-default.png'), await render(ogHtml({
    command: 'whoami',
    eyebrow: 'Cybersecurity Portfolio',
    title: 'Aditya Bhardwaj',
    subtitle: 'MS Cybersecurity Student @ Northeastern University — breaking systems to build stronger defenses.',
    chips: ['Application Security', 'Cloud Security', 'AI Security', 'CTF'],
  }), 1200, 630));

  write(path.join(PUBLIC, 'og', 'og-writeups.png'), await render(ogHtml({
    command: 'ls -la writeups/',
    eyebrow: 'Knowledge Base',
    title: 'CTF Writeups & Security Research',
    subtitle: 'Hands-on labs, machines and research — methodology, evidence and remediation.',
    chips: ['PortSwigger', 'Hack The Box', 'TryHackMe', 'AI Security'],
    footer: 'adityabhardwaj04.github.io/writeups',
  }), 1200, 630));

  if (articleSlug) {
    const file = path.join(ROOT, 'src/content/writeups', articleSlug, 'index.md');
    const fm = parseYaml(/^---\r?\n([\s\S]*?)\r?\n---/.exec(fs.readFileSync(file, 'utf8'))[1]);
    write(path.join(path.dirname(file), 'images', 'og.png'), await render(ogHtml({
      command: `cat writeups/${articleSlug}.md`,
      eyebrow: `${fm.platform} · ${fm.category}`,
      title: fm.title,
      chips: (fm.tags ?? []).slice(0, 4),
      footer: 'adityabhardwaj04.github.io/writeups',
    }), 1200, 630));
  }
});
