import fs from 'node:fs';
import path from 'node:path';
import type { Plugin, ResolvedConfig, Rollup } from 'vite';
type OutputBundle = Rollup.OutputBundle;
type OutputChunk = Rollup.OutputChunk;
import { CONTENT_DIR, loadWriteups, relatedFor, toMeta, type Writeup } from './content';
import { renderMarkdown } from './markdown';
import { SITE, OG_IMAGES, type OgImage } from './site';
import { imageSize } from './image-size';
import {
  articleJsonLd, breadcrumbLd, collectionJsonLd, headTags, homeJsonLd, robotsTxt, sitemapXml, type PageMeta,
} from './seo';
import { articlePage, indexPage, notFoundPage, type PageAssets } from './templates';

const VIRTUAL_ID = 'virtual:writeups';
const RESOLVED_VIRTUAL_ID = '\0' + VIRTUAL_ID;

const ENTRIES = {
  article: 'src/writeups/article.ts',
  index: 'src/writeups/index-page.tsx',
} as const;

interface GeneratedSite {
  /** Output path (no leading slash) -> file contents. */
  files: Map<string, string>;
  /** Public image path (leading slash) -> absolute disk path. */
  images: Map<string, string>;
}

/**
 * Render every static page derived from `src/content/writeups`:
 * article pages, the /writeups/ hub, 404.html, sitemap.xml and robots.txt.
 */
function generateSite(all: Writeup[], assets: { article: PageAssets; index: PageAssets }): GeneratedSite {
  const files = new Map<string, string>();
  const images = new Map<string, string>();
  const local = all.filter(w => !w.external);

  local.forEach((w, i) => {
    const base = `/writeups/${w.slug}/`;
    const { html, toc, assets: imgs } = renderMarkdown(w.body, w.dir, base);
    imgs.forEach((disk, pub) => images.set(pub, disk));

    // Article-specific share image when provided, otherwise the reusable writeups card.
    let image: OgImage = OG_IMAGES.writeups;
    if (w.image) {
      const rel = w.image.replace(/^\.\//, '');
      const disk = path.resolve(w.dir, rel);
      if (!fs.existsSync(disk)) throw new Error(`[writeups] ${w.slug}: frontmatter image "${w.image}" not found`);
      const ext = path.extname(disk).toLowerCase();
      if (!['.png', '.jpg', '.jpeg'].includes(ext)) {
        throw new Error(`[writeups] ${w.slug}: social image must be PNG or JPEG for broad platform support (got ${ext})`);
      }
      const dims = imageSize(fs.readFileSync(disk));
      if (!dims) throw new Error(`[writeups] ${w.slug}: could not read dimensions of "${w.image}"`);
      if (dims.width < 1200 || Math.abs(dims.width / dims.height - 1.91) > 0.1) {
        console.warn(`[writeups] ${w.slug}: social image is ${dims.width}x${dims.height}; 1200x630 is recommended.`);
      }
      image = {
        path: base + rel,
        width: dims.width,
        height: dims.height,
        type: ext === '.png' ? 'image/png' : 'image/jpeg',
        alt: w.imageAlt ?? `${w.title} — ${w.platform} ${w.category} writeup by ${SITE.author}`,
      };
      images.set(image.path, disk);
    }

    const meta: PageMeta = {
      title: `${w.title} | ${SITE.author}`.length <= 65 ? `${w.title} | ${SITE.author}` : w.title,
      description: w.description,
      path: w.url,
      ogType: 'article',
      indexable: w.indexable,
      image,
      article: w,
      jsonLd: [
        articleJsonLd(w, image),
        breadcrumbLd([
          { name: 'Home', path: '/' },
          { name: 'Writeups', path: '/writeups/' },
          { name: w.title, path: w.url },
        ]),
      ],
    };
    files.set(
      `writeups/${w.slug}/index.html`,
      articlePage({
        w, html, toc, meta,
        older: local[i + 1],
        newer: local[i - 1],
        related: relatedFor(w, all),
        assets: assets.article,
      }),
    );
  });

  files.set(
    'writeups/index.html',
    indexPage(all, {
      title: SITE.writeupsTitle,
      description: SITE.writeupsDescription,
      path: '/writeups/',
      ogType: 'website',
      indexable: true,
      image: OG_IMAGES.writeups,
      jsonLd: [
        collectionJsonLd(all),
        breadcrumbLd([{ name: 'Home', path: '/' }, { name: 'Writeups', path: '/writeups/' }]),
      ],
    }, assets.index),
  );

  files.set(
    '404.html',
    notFoundPage(local.slice(0, 3), {
      title: `404 — Page not found | ${SITE.author}`,
      description: 'The requested page could not be found on the BLACKBOX portfolio.',
      ogType: 'website',
      indexable: false,
      image: OG_IMAGES.default,
      jsonLd: [],
    }, assets.article),
  );

  const newest = local.map(w => w.updatedAt ?? w.publishedAt).filter(Boolean).sort().pop();
  files.set(
    'sitemap.xml',
    sitemapXml([
      { path: '/' },
      { path: '/writeups/', lastmod: newest },
      ...local.filter(w => w.indexable).map(w => ({ path: w.url, lastmod: w.updatedAt ?? w.publishedAt })),
    ]),
  );
  files.set('robots.txt', robotsTxt());
  return { files, images };
}

/** Collect the JS + CSS a built entry chunk needs (CSS may live on shared imported chunks). */
function entryAssets(bundle: OutputBundle, name: string): PageAssets {
  const chunks = Object.values(bundle).filter((c): c is OutputChunk => c.type === 'chunk');
  const entry = chunks.find(c => c.isEntry && c.name === name);
  if (!entry) throw new Error(`[writeups] entry chunk "${name}" missing from bundle`);
  const css = new Set<string>();
  const visit = (chunk: OutputChunk, seen = new Set<string>()) => {
    if (seen.has(chunk.fileName)) return;
    seen.add(chunk.fileName);
    // Dependencies first so shared base CSS (index.css) precedes page-specific CSS.
    chunk.imports.forEach(f => {
      const dep = bundle[f];
      if (dep?.type === 'chunk') visit(dep, seen);
    });
    chunk.viteMetadata?.importedCss.forEach(f => css.add(f));
  };
  visit(entry);
  return { css: [...css].map(f => `/${f}`), scripts: [`/${entry.fileName}`] };
}

const MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.avif': 'image/avif', '.svg': 'image/svg+xml',
};

export default function writeupsPlugin(): Plugin {
  let config: ResolvedConfig;

  return {
    name: 'blackbox-writeups',

    config(userConfig) {
      const root = userConfig.root ?? process.cwd();
      return {
        build: {
          rollupOptions: {
            input: {
              main: path.resolve(root, 'index.html'),
              'wu-article': path.resolve(root, ENTRIES.article),
              'wu-index': path.resolve(root, ENTRIES.index),
            },
          },
        },
      };
    },

    configResolved(resolved) {
      config = resolved;
    },

    resolveId(id) {
      return id === VIRTUAL_ID ? RESOLVED_VIRTUAL_ID : undefined;
    },

    load(id) {
      if (id !== RESOLVED_VIRTUAL_ID) return;
      const all = loadWriteups({ includeDrafts: config.command === 'serve' });
      all.forEach(w => this.addWatchFile(path.join(w.dir, 'index.md')));
      return `export default ${JSON.stringify(all.map(toMeta))};`;
    },

    // Homepage SEO head + Person/WebSite/ProfilePage JSON-LD (root index.html only).
    transformIndexHtml: {
      order: 'pre',
      handler(html, ctx) {
        if (path.resolve(ctx.filename) !== path.resolve(config.root, 'index.html')) return html;
        const tags = headTags({
          title: SITE.homeTitle,
          description: SITE.homeDescription,
          path: '/',
          ogType: 'profile',
          indexable: true,
          image: OG_IMAGES.default,
          jsonLd: homeJsonLd(),
        });
        // Search engine ownership verification — required on the homepage only.
        const verification = `<meta name="google-site-verification" content="${SITE.googleSiteVerification}" />`;
        return html.replace(/<title>[\s\S]*?<\/title>/, `${tags}\n    ${verification}`);
      },
    },

    configureServer(server) {
      const devAssets = (entry: string): PageAssets => ({ css: [], scripts: ['/@vite/client', `/${entry}`] });
      const build = () =>
        generateSite(loadWriteups({ includeDrafts: true }), {
          article: devAssets(ENTRIES.article),
          index: devAssets(ENTRIES.index),
        });

      server.watcher.add(CONTENT_DIR);
      server.watcher.on('all', (_event, file) => {
        if (!path.resolve(file).startsWith(CONTENT_DIR)) return;
        const mod = server.moduleGraph.getModuleById(RESOLVED_VIRTUAL_ID);
        if (mod) server.moduleGraph.invalidateModule(mod);
        server.ws.send({ type: 'full-reload' });
      });

      server.middlewares.use((req, res, next) => {
        const url = decodeURIComponent((req.url ?? '/').split('?')[0]);
        const isPage = url === '/writeups' || url.startsWith('/writeups/') || ['/sitemap.xml', '/robots.txt', '/404.html'].includes(url);
        if (!isPage) return next();
        try {
          if (/^\/writeups(\/[a-z0-9-]+)?$/.test(url)) {
            res.statusCode = 301;
            res.setHeader('Location', `${url}/`);
            return res.end();
          }
          const site = build();
          const image = site.images.get(url);
          if (image) {
            res.setHeader('Content-Type', MIME[path.extname(image).toLowerCase()] ?? 'application/octet-stream');
            return res.end(fs.readFileSync(image));
          }
          const key = url.replace(/^\//, '') + (url.endsWith('/') ? 'index.html' : '');
          const body = site.files.get(key);
          if (body === undefined) {
            res.statusCode = 404;
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            return res.end(site.files.get('404.html'));
          }
          const type = key.endsWith('.xml') ? 'application/xml' : key.endsWith('.txt') ? 'text/plain' : 'text/html';
          res.setHeader('Content-Type', `${type}; charset=utf-8`);
          res.end(body);
        } catch (err) {
          next(err);
        }
      });
    },

    generateBundle(_options, bundle) {
      const all = loadWriteups();
      const site = generateSite(all, {
        article: entryAssets(bundle, 'wu-article'),
        index: entryAssets(bundle, 'wu-index'),
      });
      site.files.forEach((source, fileName) => this.emitFile({ type: 'asset', fileName, source }));
      site.images.forEach((disk, pub) =>
        this.emitFile({ type: 'asset', fileName: pub.replace(/^\//, ''), source: fs.readFileSync(disk) }),
      );
      const local = all.filter(w => !w.external).length;
      config.logger.info(`[writeups] ${local} article page(s), ${all.length - local} external entry(ies), ${site.images.size} image(s)`);
    },
  };
}
