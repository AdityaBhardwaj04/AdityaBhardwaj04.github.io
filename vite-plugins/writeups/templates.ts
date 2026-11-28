import type { Writeup } from './content';
import type { TocEntry } from './markdown';
import { escapeHtml as e } from './markdown';
import { headTags, type PageMeta } from './seo';
import { formatDate } from '../../src/writeups/filter';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import WriteupBrowser from '../../src/components/writeups/WriteupBrowser';
import { toMeta } from './content';
import { SITE } from './site';

/** Built asset URLs for a page (hashed in production, source paths in dev). */
export interface PageAssets {
  css: string[];
  scripts: string[];
}

// lucide "lock" + "arrow" glyphs inlined so static pages need no icon runtime
const LOCK_SVG =
  '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="animate-pulse"><rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>';

function layout(meta: PageMeta, assets: PageAssets, content: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    ${headTags(meta)}
    <link rel="preconnect" href="https://fonts.googleapis.com">
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
    ${assets.css.map(href => `<link rel="stylesheet" href="${href}">`).join('\n    ')}
    ${assets.scripts.map(src => `<script type="module" src="${src}"></script>`).join('\n    ')}
  </head>
  <body>
    <a class="wu-skip" href="#main">Skip to content</a>
    <div class="min-h-screen p-4 text-sm antialiased text-term-green selection:bg-term-green selection:text-term-bg overflow-x-clip font-mono flex flex-col">
      ${siteHeader()}
      ${content}
      ${siteFooter()}
    </div>
  </body>
</html>
`;
}

const siteHeader = () => `<header class="flex flex-col md:flex-row justify-between items-center mb-4 text-term-lightgray pb-2.5 border-b border-term-border gap-2">
        <a href="/" class="flex items-center gap-2 hover:text-term-green transition-colors">
          <span class="text-term-green font-bold">&gt;_</span><span>root@aditya:~#</span>
        </a>
        <div class="flex items-center gap-2 text-term-green font-bold text-shadow-glow">${LOCK_SVG}<span>SECURE CONNECTION ESTABLISHED</span></div>
        <nav aria-label="Site" class="flex items-center gap-3 text-xs">
          <a href="/" class="hover:text-term-green transition-colors">[ PORTFOLIO ]</a>
          <a href="/writeups/" class="hover:text-term-green transition-colors">[ WRITEUPS ]</a>
        </nav>
      </header>`;

const siteFooter = () => `<footer class="mt-4 pt-4 border-t border-term-border flex flex-col items-center text-center gap-3">
        <p class="text-term-green text-sm font-bold text-shadow-glow italic">Every click leaves a footprint. Every packet tells a story.</p>
        <span class="text-term-border text-xs select-none" aria-hidden="true">${'─'.repeat(46)}</span>
        <div class="flex flex-col items-center gap-0.5 text-[10px]">
          <span class="text-term-lightgray font-bold">BLACKBOX v1.0</span>
          <span class="text-term-lightgray">Designed, Developed &amp; Secured by Aditya Bhardwaj</span>
          <span class="text-term-lightgray">© ${new Date().getFullYear()}</span>
        </div>
      </footer>`;

function breadcrumb(items: { name: string; href?: string }[]): string {
  const li = items
    .map(i => (i.href ? `<li><a href="${i.href}">${e(i.name)}</a></li>` : `<li aria-current="page">${e(i.name)}</li>`))
    .join('');
  return `<nav aria-label="Breadcrumb" class="wu-breadcrumb"><ol>${li}</ol></nav>`;
}

const chip = (text: string) => `<span class="wu-chip">${e(text)}</span>`;

/** Static writeup card — used for crawlable listings, related articles and the 404 page. */
export function card(w: Writeup, headingLevel: 2 | 3 = 3): string {
  const ext = w.external ? ' target="_blank" rel="noopener noreferrer"' : '';
  const meta = [w.platform, w.category, w.difficulty, w.status].filter(Boolean).map(v => e(v!)).join(' · ');
  return `<article class="wu-card">
          <h${headingLevel} class="wu-card-title"><a href="${e(w.url)}"${ext}>${e(w.title)}${w.external ? ' <span class="wu-ext">[EXTERNAL ↗]</span>' : ''}</a></h${headingLevel}>
          <p class="wu-card-meta">${meta}${w.publishedAt ? ` · <time datetime="${w.publishedAt}">${formatDate(w.publishedAt)}</time>` : ''}</p>
          <p class="wu-card-desc">${e(w.description)}</p>
          ${w.tools.length || w.tags.length ? `<div class="wu-chips">${[...w.tools, ...w.tags].slice(0, 8).map(chip).join('')}</div>` : ''}
        </article>`;
}

function tocList(toc: TocEntry[]): string {
  return `<ol>${toc.map(t => `<li class="wu-toc-d${t.depth}"><a href="#${t.id}">${e(t.text)}</a></li>`).join('')}</ol>`;
}

export interface ArticleContext {
  w: Writeup;
  html: string;
  toc: TocEntry[];
  older?: Writeup;
  newer?: Writeup;
  related: Writeup[];
  meta: PageMeta;
  assets: PageAssets;
}

export function articlePage({ w, html, toc, older, newer, related, meta, assets }: ArticleContext): string {
  const isOwner = w.author === SITE.author;
  const metaRows: [string, string][] = [
    ['PLATFORM', e(w.platform.toUpperCase())],
    ['CATEGORY', e(w.category.toUpperCase())],
    ...(w.difficulty ? [['DIFFICULTY', e(w.difficulty.toUpperCase())] as [string, string]] : []),
    ['STATUS', e(w.status.toUpperCase())],
    ['AUTHOR', isOwner ? `<a href="/" rel="author" class="wu-author-link">${e(w.author.toUpperCase())}</a>` : e(w.author.toUpperCase())],
  ];
  const authorCard = isOwner
    ? `<footer class="wu-author" aria-label="About the author">
              <p class="wu-author-label">[ WRITTEN BY ]</p>
              <p class="wu-author-name"><a href="/" rel="author">${e(SITE.author)}</a></p>
              <p class="wu-author-bio">${e(SITE.profile.role)} at ${e(SITE.profile.institution)}. Hands-on application, cloud and AI security; every writeup documents authorized labs only.</p>
              <ul class="wu-author-links">
                <li><a href="/">→ Portfolio</a></li>
                <li><a href="${SITE.links.github}" rel="me noopener noreferrer" target="_blank">→ GitHub</a></li>
                <li><a href="${SITE.links.linkedin}" rel="me noopener noreferrer" target="_blank">→ LinkedIn</a></li>
                <li><a href="${SITE.links.htb}" rel="me noopener noreferrer" target="_blank">→ Hack The Box</a></li>
              </ul>
            </footer>`
    : '';
  const dates =
    `<div><dt>PUBLISHED</dt><dd><time datetime="${w.publishedAt}">${formatDate(w.publishedAt)}</time></dd></div>` +
    (w.updatedAt && w.updatedAt !== w.publishedAt
      ? `<div><dt>UPDATED</dt><dd><time datetime="${w.updatedAt}">${formatDate(w.updatedAt)}</time></dd></div>`
      : '') +
    `<div><dt>READ TIME</dt><dd>${w.readingMinutes} MIN</dd></div>`;

  const pager = (label: string, target: Writeup | undefined, rel: string, align: string) =>
    target
      ? `<a class="wu-pager-link ${align}" href="${target.url}" rel="${rel}"><span class="wu-pager-label">${label}</span><span class="wu-pager-title">${e(target.title)}</span></a>`
      : '<span></span>';

  const content = `<main id="main" class="wu-main">
        ${breadcrumb([{ name: '~', href: '/' }, { name: 'writeups', href: '/writeups/' }, { name: w.slug }])}
        <div class="wu-layout">
          <article class="panel wu-article">
            <header class="wu-article-header">
              <p class="wu-prompt"><span class="text-term-green font-bold">root@aditya:~#</span> cat writeups/${e(w.slug)}.md</p>
              <h1 class="wu-title text-shadow-glow">${e(w.title)}</h1>
              <p class="wu-lede">${e(w.description)}</p>
              <dl class="wu-meta">${metaRows.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('')}${dates}</dl>
              ${w.tools.length ? `<div class="wu-chips" aria-label="Tools"><span class="wu-chips-label">TOOLS:</span>${w.tools.map(chip).join('')}</div>` : ''}
              ${w.tags.length ? `<div class="wu-chips" aria-label="Topics"><span class="wu-chips-label">TOPICS:</span>${w.tags.map(chip).join('')}</div>` : ''}
            </header>
            ${toc.length ? `<details class="wu-toc-inline"><summary>[ TABLE OF CONTENTS ]</summary><nav aria-label="Table of contents (inline)">${tocList(toc)}</nav></details>` : ''}
            <div class="wu-prose">
${html}
            </div>
            ${authorCard}
          </article>
          ${toc.length ? `<aside class="wu-toc-aside"><nav class="panel wu-toc" aria-label="Table of contents"><p class="wu-toc-title">[ CONTENTS ]</p>${tocList(toc)}</nav></aside>` : ''}
        </div>

        <nav class="wu-pager" aria-label="Adjacent writeups">
          ${pager('← OLDER', older, 'prev', '')}
          ${pager('NEWER →', newer, 'next', 'wu-pager-right')}
        </nav>

        ${related.length ? `<section class="panel wu-related" aria-labelledby="related-heading">
          <h2 id="related-heading" class="wu-section-title">[ RELATED WRITEUPS ]</h2>
          <div class="wu-card-grid">${related.map(r => card(r, 3)).join('')}</div>
        </section>` : ''}

        <p class="wu-back"><a href="/writeups/">← cd ../writeups — all CTF writeups &amp; security research</a></p>
      </main>`;
  return layout(meta, assets, content);
}

/**
 * /writeups/ hub. The interactive WriteupBrowser is server-rendered here and
 * hydrated by src/writeups/index-page.tsx, so crawlers and no-JS visitors get
 * the full list of links and there is no layout shift when JS loads.
 */
export function indexPage(all: Writeup[], meta: PageMeta, assets: PageAssets): string {
  const browser = renderToString(createElement(WriteupBrowser, { writeups: all.map(toMeta), headingLevel: 2, syncUrl: true }));
  const content = `<main id="main" class="wu-main">
        ${breadcrumb([{ name: '~', href: '/' }, { name: 'writeups' }])}
        <section class="panel wu-index">
          <header class="wu-article-header">
            <p class="wu-prompt"><span class="text-term-green font-bold">root@aditya:~#</span> ls -la writeups/</p>
            <h1 class="wu-title text-shadow-glow">CTF Writeups &amp; Security Research</h1>
            <p class="wu-lede">${e(meta.description)}</p>
          </header>
          <div id="writeup-browser">${browser}</div>
        </section>
      </main>`;
  return layout(meta, assets, content);
}

export function notFoundPage(latest: Writeup[], meta: PageMeta, assets: PageAssets): string {
  const content = `<main id="main" class="wu-main">
        <section class="panel wu-index">
          <p class="wu-prompt"><span class="text-term-green font-bold">root@aditya:~#</span> cat <span data-404-path>this-page</span></p>
          <h1 class="wu-title text-shadow-glow">404 — No such file or directory</h1>
          <p class="wu-lede">The page you requested does not exist or has moved. Try one of these instead:</p>
          <ul class="wu-404-links">
            <li><a href="/">→ Portfolio home</a></li>
            <li><a href="/writeups/">→ All CTF writeups &amp; security research</a></li>
          </ul>
          ${latest.length ? `<h2 class="wu-section-title">[ LATEST WRITEUPS ]</h2><div class="wu-card-grid">${latest.map(w => card(w, 3)).join('')}</div>` : ''}
        </section>
      </main>`;
  return layout(meta, assets, content);
}
