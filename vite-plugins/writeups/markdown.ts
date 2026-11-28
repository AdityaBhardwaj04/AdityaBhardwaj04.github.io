import fs from 'node:fs';
import path from 'node:path';
import { Marked, type Tokens } from 'marked';
import hljs from 'highlight.js';
import { imageSize } from './image-size';
import { SITE } from './site';

export interface TocEntry { id: string; text: string; depth: 2 | 3 }

export interface ResolvedImage {
  /** Public URL the page references. */
  src: string;
  width?: number;
  height?: number;
}

export interface RenderedArticle {
  html: string;
  toc: TocEntry[];
  /** Local image files referenced by the article: public path -> absolute disk path. */
  assets: Map<string, string>;
}

export const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

export const slugify = (s: string) =>
  s
    .toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/&[a-z]+;|&#\d+;/g, '')
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/[\s-]+/g, '-');

const CALLOUTS: Record<string, string> = {
  NOTE: 'NOTE',
  TIP: 'TIP',
  IMPORTANT: 'IMPORTANT',
  WARNING: 'WARNING',
  CAUTION: 'CAUTION',
};

const stripInlineMd = (s: string) => s.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`~]/g, '');

/**
 * Render an article's Markdown body to HTML.
 *
 * Extensions on top of GitHub-flavoured Markdown:
 *  - `## Heading` ids + permalink anchors, collected into a table of contents (h2/h3).
 *  - Fenced code: build-time highlight.js, language label, optional `title="..."`, copy button.
 *  - ```gallery blocks: one `./images/file.png | Alt text / caption` per line.
 *  - `> [!NOTE]` / `[!TIP]` / `[!IMPORTANT]` / `[!WARNING]` / `[!CAUTION]` callouts (optional title after marker).
 *  - Local images get explicit dimensions, lazy loading and a full-size link.
 *  - HTML comments outside code blocks are stripped (use them for author notes).
 */
export function renderMarkdown(body: string, articleDir: string, publicBase: string): RenderedArticle {
  const toc: TocEntry[] = [];
  const ids = new Map<string, number>();
  const assets = new Map<string, string>();

  const resolveImage = (href: string): ResolvedImage => {
    if (/^https?:\/\//.test(href)) return { src: href };
    const clean = href.replace(/^\.\//, '');
    const disk = path.resolve(articleDir, clean);
    if (!disk.startsWith(articleDir + path.sep) || !fs.existsSync(disk)) {
      throw new Error(`[writeups] image not found: "${href}" in ${path.relative(process.cwd(), articleDir)}`);
    }
    const src = `${publicBase}${clean.split(path.sep).join('/')}`;
    assets.set(src, disk);
    const dims = imageSize(fs.readFileSync(disk));
    return { src, width: dims?.width, height: dims?.height };
  };

  const imgTag = (href: string, alt: string) => {
    const img = resolveImage(href);
    const dims = img.width && img.height ? ` width="${img.width}" height="${img.height}"` : '';
    if (!alt) console.warn(`[writeups] image "${href}" has no alt text`);
    return { img, html: `<img src="${escapeHtml(img.src)}" alt="${escapeHtml(alt)}"${dims} loading="lazy" decoding="async">` };
  };

  const figure = (href: string, alt: string, caption?: string) => {
    const { img, html } = imgTag(href, alt);
    const cap = caption ? `<figcaption>${escapeHtml(caption)}</figcaption>` : '';
    return `<figure class="wu-figure"><a class="wu-zoom" href="${escapeHtml(img.src)}" aria-label="Open full-size image: ${escapeHtml(alt)}">${html}</a>${cap}</figure>`;
  };

  const marked = new Marked({ gfm: true });
  marked.use({
    renderer: {
      heading({ tokens, depth, text }: Tokens.Heading) {
        const level = Math.max(2, depth); // the page title is the only <h1>
        const inner = this.parser.parseInline(tokens);
        const plain = stripInlineMd(text);
        let id = slugify(plain) || 'section';
        const n = ids.get(id) ?? 0;
        ids.set(id, n + 1);
        if (n) id = `${id}-${n}`;
        if (level <= 3) toc.push({ id, text: plain, depth: level as 2 | 3 });
        return `<h${level} id="${id}">${inner}<a class="wu-anchor" href="#${id}" aria-label="Permalink: ${escapeHtml(plain)}">#</a></h${level}>\n`;
      },

      code({ text, lang }: Tokens.Code) {
        const info = (lang ?? '').trim();
        const language = info.split(/\s+/)[0]?.toLowerCase() ?? '';
        if (language === 'gallery') {
          const items = text
            .split('\n')
            .map(l => l.trim())
            .filter(Boolean)
            .map(l => {
              const [src, ...rest] = l.split('|');
              const caption = rest.join('|').trim();
              return figure(src.trim(), caption, caption);
            });
          return `<div class="wu-gallery">${items.join('')}</div>\n`;
        }
        const title = /title="([^"]+)"/.exec(info)?.[1];
        const known = language && hljs.getLanguage(language);
        const code = known ? hljs.highlight(text, { language, ignoreIllegals: true }).value : escapeHtml(text);
        const label = title ?? (language || 'text');
        return (
          `<figure class="wu-code">` +
          `<figcaption class="wu-code-head"><span>${escapeHtml(label)}</span>` +
          `<button type="button" class="wu-copy" aria-label="Copy code to clipboard">COPY</button></figcaption>` +
          `<pre tabindex="0"><code class="hljs${known ? ` language-${language}` : ''}">${code}</code></pre></figure>\n`
        );
      },

      paragraph({ tokens }: Tokens.Paragraph) {
        const only = tokens.filter(t => !(t.type === 'text' && !t.raw.trim()));
        if (only.length === 1 && only[0].type === 'image') {
          const img = only[0] as Tokens.Image;
          return figure(img.href, img.text, img.title ?? undefined) + '\n';
        }
        return `<p>${this.parser.parseInline(tokens)}</p>\n`;
      },

      image({ href, text }: Tokens.Image) {
        return imgTag(href, text).html;
      },

      blockquote({ tokens }: Tokens.Blockquote) {
        const inner = this.parser.parse(tokens);
        const m = /^<p>\[!(\w+)\]([^\n<]*)\n?/.exec(inner);
        if (m && CALLOUTS[m[1].toUpperCase()]) {
          const kind = m[1].toLowerCase();
          const title = m[2].trim() || CALLOUTS[m[1].toUpperCase()];
          let rest = inner.slice(m[0].length);
          if (rest.startsWith('</p>')) rest = rest.slice(4); // marker on its own line
          else rest = `<p>${rest}`;
          return `<aside class="wu-callout wu-callout-${kind}" role="note"><p class="wu-callout-title">[ ${escapeHtml(title.toUpperCase())} ]</p>${rest}</aside>\n`;
        }
        return `<blockquote>${inner}</blockquote>\n`;
      },

      table(token: Tokens.Table) {
        const cell = (c: Tokens.TableCell, tag: 'th' | 'td') => {
          const align = c.align ? ` style="text-align:${c.align}"` : '';
          const scope = tag === 'th' ? ' scope="col"' : '';
          return `<${tag}${scope}${align}>${this.parser.parseInline(c.tokens)}</${tag}>`;
        };
        const head = `<tr>${token.header.map(c => cell(c, 'th')).join('')}</tr>`;
        const rows = token.rows.map(r => `<tr>${r.map(c => cell(c, 'td')).join('')}</tr>`).join('');
        return `<div class="wu-table" tabindex="0"><table><thead>${head}</thead><tbody>${rows}</tbody></table></div>\n`;
      },

      html({ text }: Tokens.HTML | Tokens.Tag) {
        return text.replace(/<!--[\s\S]*?-->/g, '');
      },

      link({ href, title, tokens }: Tokens.Link) {
        const text = this.parser.parseInline(tokens);
        const t = title ? ` title="${escapeHtml(title)}"` : '';
        const external = /^https?:\/\//.test(href) && !href.startsWith(SITE.url);
        const ext = external ? ' target="_blank" rel="noopener noreferrer"' : '';
        return `<a href="${escapeHtml(href)}"${t}${ext}>${text}</a>`;
      },
    },
  });

  const html = marked.parse(body, { async: false }) as string;
  return { html, toc, assets };
}
