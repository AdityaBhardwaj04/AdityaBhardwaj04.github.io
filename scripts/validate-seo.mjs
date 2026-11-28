#!/usr/bin/env node
/**
 * Post-build SEO validation for dist/.  Usage: npm run build && npm run validate:seo
 *
 * Checks every generated HTML page plus sitemap.xml, robots.txt and the web
 * manifest. Exits non-zero on any error. No dependencies.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const ORIGIN = 'https://adityabhardwaj04.github.io';
const errors = [];
const notes = [];
const fail = (where, msg) => errors.push(`${where}: ${msg}`);

if (!fs.existsSync(DIST)) {
  console.error('dist/ not found — run `npm run build` first.');
  process.exit(1);
}

const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(d => {
  const p = path.join(dir, d.name);
  return d.isDirectory() ? walk(p) : [p];
});
const files = walk(DIST);
const pages = files.filter(f => f.endsWith('.html'));
const rel = f => '/' + path.relative(DIST, f).split(path.sep).join('/');
/** Public URL path for a dist file: /a/index.html -> /a/ */
const urlPathOf = f => rel(f).replace(/index\.html$/, '');
/** dist file for a root-relative URL path (or undefined). */
const fileFor = p => {
  const clean = decodeURIComponent(p.split(/[?#]/)[0]);
  const candidate = path.join(DIST, clean.endsWith('/') ? clean + 'index.html' : clean);
  return fs.existsSync(candidate) && fs.statSync(candidate).isFile() ? candidate : undefined;
};

function pngSize(file) {
  const b = fs.readFileSync(file);
  return b.readUInt32BE(0) === 0x89504e47 ? { width: b.readUInt32BE(16), height: b.readUInt32BE(20) } : null;
}

const attr = (html, re) => re.exec(html)?.[1];
const metaProp = (html, prop) => attr(html, new RegExp(`<meta property="${prop}" content="([^"]*)"`));
const metaName = (html, name) => attr(html, new RegExp(`<meta name="${name}" content="([^"]*)"`));
const decode = s => s?.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');

const seen = { title: new Map(), description: new Map(), canonical: new Map() };
const indexable = new Set();
const report = [];

for (const file of pages) {
  const where = rel(file);
  const html = fs.readFileSync(file, 'utf8');
  const head = html.slice(0, html.indexOf('</head>'));
  const is404 = where === '/404.html';

  const title = decode(attr(head, /<title>([^<]*)<\/title>/));
  const description = decode(metaName(head, 'description'));
  const robots = metaName(head, 'robots') ?? '';
  const canonical = attr(head, /<link rel="canonical" href="([^"]*)"/);

  if (!title) fail(where, 'missing <title>');
  else if (title.length > 65) notes.push(`${where}: title is ${title.length} chars (may truncate in results)`);
  if (!description) fail(where, 'missing meta description');
  else if (description.length < 50 || description.length > 160) fail(where, `meta description length ${description.length} (want 50–160)`);
  if (!html.includes('<html lang="en"')) fail(where, 'missing <html lang>');

  const noindex = /noindex/.test(robots);
  if (is404) {
    if (!noindex) fail(where, '404 page must be noindex');
    if (canonical) fail(where, '404 page must not declare a canonical');
  } else {
    if (noindex) fail(where, 'unexpected noindex');
    const expected = ORIGIN + urlPathOf(file);
    if (canonical !== expected) fail(where, `canonical "${canonical}" != expected "${expected}"`);
    if (metaProp(head, 'og:url') !== canonical) fail(where, 'og:url does not match canonical');
    indexable.add(canonical);
    for (const [k, v] of [['title', title], ['description', description], ['canonical', canonical]]) {
      if (!v) continue;
      if (seen[k].has(v)) fail(where, `duplicate ${k} (also on ${seen[k].get(v)})`);
      seen[k].set(v, where);
    }
  }
  const h1 = (html.match(/<h1[\s>]/g) ?? []).length;
  if (where !== '/index.html' && h1 !== 1) fail(where, `expected exactly one <h1>, found ${h1}`); // SPA renders its h1 client-side

  // Open Graph / Twitter
  for (const p of ['og:title', 'og:description', 'og:type', 'og:site_name', 'og:image', 'og:image:width', 'og:image:height', 'og:image:alt', 'og:image:type']) {
    if (!metaProp(head, p)) fail(where, `missing ${p}`);
  }
  const ogImage = metaProp(head, 'og:image');
  if (ogImage) {
    if (!ogImage.startsWith(ORIGIN + '/')) fail(where, `og:image is not an absolute production URL: ${ogImage}`);
    const imgFile = fileFor(ogImage.slice(ORIGIN.length));
    if (!imgFile) fail(where, `og:image file missing in dist: ${ogImage}`);
    else {
      const size = pngSize(imgFile);
      if (size && (String(size.width) !== metaProp(head, 'og:image:width') || String(size.height) !== metaProp(head, 'og:image:height'))) {
        fail(where, `og:image dimensions meta (${metaProp(head, 'og:image:width')}x${metaProp(head, 'og:image:height')}) != file (${size.width}x${size.height})`);
      }
    }
    if (metaName(head, 'twitter:image') !== ogImage) fail(where, 'twitter:image differs from og:image');
    if (metaName(head, 'twitter:card') !== 'summary_large_image') fail(where, 'twitter:card should be summary_large_image');
  }
  if (metaProp(head, 'og:type') === 'article') {
    for (const p of ['article:published_time', 'article:modified_time', 'article:author']) if (!metaProp(head, p)) fail(where, `missing ${p}`);
  }

  // Icons + manifest referenced and present
  for (const href of head.matchAll(/<link rel="(?:icon|apple-touch-icon|manifest)" href="([^"]+)"/g)) {
    if (!fileFor(href[1])) fail(where, `icon/manifest missing: ${href[1]}`);
  }
  if (!/rel="icon"/.test(head)) fail(where, 'no favicon link');

  // JSON-LD
  const blocks = [...head.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => m[1]);
  if (!is404 && !blocks.length) fail(where, 'no JSON-LD');
  const nodes = [];
  for (const raw of blocks) {
    try {
      const data = JSON.parse(raw);
      if (data['@context'] !== 'https://schema.org') fail(where, 'JSON-LD @context must be https://schema.org');
      nodes.push(...(data['@graph'] ?? [data]));
    } catch (e) {
      fail(where, `invalid JSON-LD: ${e.message}`);
    }
  }
  const types = nodes.map(n => n['@type']);
  const json = JSON.stringify(nodes);
  for (const url of json.match(/https?:\/\/[^"]+/g) ?? []) {
    if (url.startsWith('http://')) fail(where, `insecure URL in JSON-LD: ${url}`);
    if (/localhost|127\.0\.0\.1/.test(url)) fail(where, `dev URL in JSON-LD: ${url}`);
  }
  for (const n of nodes) {
    for (const key of ['author', 'publisher']) {
      const a = n[key];
      if (a && a.name === 'Aditya Bhardwaj' && (a['@id'] !== `${ORIGIN}/#person` || a.url !== `${ORIGIN}/`)) {
        fail(where, `${n['@type']}.${key} is not the canonical #person reference`);
      }
    }
    if (n['@type'] === 'Person' && n['@id'] === `${ORIGIN}/#person`) {
      if (!n.sameAs?.some(u => u.startsWith('https://github.com/'))) fail(where, 'Person.sameAs missing GitHub');
    }
    if (n['@type'] === 'TechArticle') {
      for (const k of ['headline', 'description', 'datePublished', 'dateModified', 'author', 'image', 'url']) if (!n[k]) fail(where, `TechArticle missing ${k}`);
      if (n.url !== canonical) fail(where, 'TechArticle.url != canonical');
      if (n.image && !String(n.image.url).startsWith(ORIGIN + '/')) fail(where, 'TechArticle.image not absolute production URL');
    }
    if (n['@type'] === 'BreadcrumbList') {
      const last = n.itemListElement.at(-1)?.item;
      if (last !== canonical) fail(where, `breadcrumb last item ${last} != canonical`);
    }
    if (/aggregateRating|review/i.test(JSON.stringify(n))) fail(where, 'unexpected rating/review markup');
  }

  // Article author attribution
  if (metaProp(head, 'og:type') === 'article') {
    if (!/<a href="\/" rel="author"/.test(html)) fail(where, 'author is not linked to the portfolio');
    if (!/href="https:\/\/github\.com\/AdityaBhardwaj04"/.test(html)) fail(where, 'GitHub profile link missing from article');
  }

  // Internal links / assets
  for (const m of html.matchAll(/(?:href|src)="(\/[^"]*)"/g)) {
    if (m[1].startsWith('//')) continue;
    if (!fileFor(m[1])) fail(where, `broken internal link: ${m[1]}`);
  }
  // No dev/insecure absolute URLs in head
  for (const m of head.matchAll(/(?:href|content)="(https?:\/\/[^"]+)"/g)) {
    if (/localhost|127\.0\.0\.1/.test(m[1])) fail(where, `dev URL in head: ${m[1]}`);
    if (m[1].startsWith('http://')) fail(where, `insecure URL in head: ${m[1]}`);
  }

  report.push(`${where.padEnd(52)} ${noindex ? 'noindex' : 'index  '}  ${types.filter(Boolean).join(', ') || '-'}`);
}

// sitemap.xml
const sitemap = fs.readFileSync(path.join(DIST, 'sitemap.xml'), 'utf8');
if (!sitemap.startsWith('<?xml') || !sitemap.includes('xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"')) fail('/sitemap.xml', 'invalid header/namespace');
const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]);
if (new Set(locs).size !== locs.length) fail('/sitemap.xml', 'duplicate <loc>');
for (const loc of locs) {
  if (!loc.startsWith(ORIGIN + '/')) fail('/sitemap.xml', `non-production URL ${loc}`);
  if (!fileFor(loc.slice(ORIGIN.length))) fail('/sitemap.xml', `URL has no page: ${loc}`);
  if (!indexable.has(loc)) fail('/sitemap.xml', `URL is not an indexable canonical page: ${loc}`);
}
for (const url of indexable) if (!locs.includes(url)) fail('/sitemap.xml', `indexable page missing from sitemap: ${url}`);
for (const lm of sitemap.matchAll(/<lastmod>([^<]+)<\/lastmod>/g)) if (!/^\d{4}-\d{2}-\d{2}$/.test(lm[1])) fail('/sitemap.xml', `bad lastmod ${lm[1]}`);

// robots.txt
const robots = fs.readFileSync(path.join(DIST, 'robots.txt'), 'utf8');
if (!robots.includes(`Sitemap: ${ORIGIN}/sitemap.xml`)) fail('/robots.txt', 'missing absolute Sitemap line');
if (/^Disallow:\s*\/\S*/m.test(robots)) fail('/robots.txt', 'contains a Disallow rule');

// manifest
const manifest = JSON.parse(fs.readFileSync(path.join(DIST, 'site.webmanifest'), 'utf8'));
for (const icon of manifest.icons) {
  const f = fileFor(icon.src);
  if (!f) fail('/site.webmanifest', `icon missing: ${icon.src}`);
  else {
    const s = pngSize(f);
    if (s && `${s.width}x${s.height}` !== icon.sizes) fail('/site.webmanifest', `${icon.src} is ${s.width}x${s.height}, declared ${icon.sizes}`);
  }
}
const ico = fs.readFileSync(path.join(DIST, 'favicon.ico'));
if (ico.readUInt16LE(2) !== 1 || ico.readUInt16LE(4) < 1) fail('/favicon.ico', 'not a valid ICO');

console.log('Pages:');
console.log(report.map(r => '  ' + r).join('\n'));
console.log(`\nSitemap URLs (${locs.length}):\n${locs.map(l => '  ' + l).join('\n')}`);
if (notes.length) console.log(`\nNotes:\n${notes.map(n => '  - ' + n).join('\n')}`);
if (errors.length) {
  console.error(`\n✗ ${errors.length} SEO error(s):\n${errors.map(e => '  - ' + e).join('\n')}`);
  process.exit(1);
}
console.log(`\n✓ SEO validation passed (${pages.length} pages, ${locs.length} sitemap URLs)`);
