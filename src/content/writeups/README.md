# Writeups content

Each folder `src/content/writeups/<slug>/index.md` becomes:

- a static, indexable page at `/writeups/<slug>/` (pre-rendered at build time)
- an entry in the CTF & WRITEUPS listing (SPA tab and `/writeups/` hub)
- a `sitemap.xml` entry (unless `indexable: false`)

To add one: copy `_template/` to a new folder named after the slug, edit the
frontmatter and body, put screenshots in `images/`, then run `npm run dev` and
open `http://localhost:3000/writeups/<slug>/`. Filters, related articles,
prev/next links, metadata and JSON-LD are all generated — no React changes.

The build fails with a clear message on missing required frontmatter, bad
dates, duplicate slugs or missing images. Prefer WebP/PNG screenshots under
~300 KB; dimensions are read automatically. Pipeline code: `vite-plugins/writeups/`.
