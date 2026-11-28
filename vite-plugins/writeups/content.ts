import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { WriteupMeta, WriteupType } from '../../src/writeups/types';
import { SITE } from './site';

export const CONTENT_DIR = path.resolve(__dirname, '../../src/content/writeups');

export interface Writeup extends WriteupMeta {
  author: string;
  indexable: boolean;
  draft: boolean;
  /** Pinned related slugs (frontmatter `related`), resolved before auto-scoring. */
  related: string[];
  /** Optional social preview image, relative to the article directory. */
  image?: string;
  /** Alt text for the social preview image. */
  imageAlt?: string;
  /** Absolute directory of the article on disk. */
  dir: string;
  /** Markdown body (frontmatter stripped). Empty for external entries. */
  body: string;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TYPES: WriteupType[] = ['ctf', 'research'];

class ContentError extends Error {
  constructor(file: string, message: string) {
    super(`[writeups] ${path.relative(process.cwd(), file)}: ${message}`);
  }
}

function splitFrontmatter(raw: string, file: string): { data: Record<string, unknown>; body: string } {
  const match = /^﻿?---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!match) throw new ContentError(file, 'missing YAML frontmatter block (--- ... ---)');
  const data = parseYaml(match[1]);
  if (!data || typeof data !== 'object') throw new ContentError(file, 'frontmatter must be a YAML mapping');
  return { data: data as Record<string, unknown>, body: match[2] };
}

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : v instanceof Date ? v.toISOString().slice(0, 10) : undefined);
const strList = (v: unknown) => (Array.isArray(v) ? v.map(x => String(x).trim()).filter(Boolean) : []);

function readingMinutes(body: string): number {
  const words = body.replace(/```[\s\S]*?```/g, m => m.slice(0, 200)).split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round(words / 220));
}

function parseWriteup(dir: string): Writeup {
  const file = path.join(dir, 'index.md');
  const { data, body } = splitFrontmatter(fs.readFileSync(file, 'utf8'), file);
  const fail = (msg: string) => { throw new ContentError(file, msg); };
  const required = (key: string) => str(data[key]) || fail(`frontmatter "${key}" is required`);

  const externalUrl = str(data.externalUrl);
  const slug = str(data.slug) || path.basename(dir);
  if (!SLUG_RE.test(slug)) fail(`slug "${slug}" must be lowercase words separated by hyphens`);

  const type = required('type') as WriteupType;
  if (!TYPES.includes(type)) fail(`type must be one of: ${TYPES.join(', ')}`);

  const publishedAt = str(data.publishedAt);
  const updatedAt = str(data.updatedAt) || publishedAt;
  if (!externalUrl && !publishedAt) fail('frontmatter "publishedAt" is required for local articles');
  for (const [k, v] of [['publishedAt', publishedAt], ['updatedAt', updatedAt]] as const) {
    if (v && !DATE_RE.test(v)) fail(`${k} must be YYYY-MM-DD (got "${v}")`);
  }
  if (externalUrl && !/^https:\/\//.test(externalUrl)) fail('externalUrl must be an https:// URL');
  if (!externalUrl && !body.trim()) fail('article body is empty');

  const description = required('description');
  if (!externalUrl && (description.length < 50 || description.length > 170)) {
    console.warn(`[writeups] ${slug}: description is ${description.length} chars — aim for 50–160 for search snippets.`);
  }

  return {
    slug,
    title: required('title'),
    description,
    type,
    category: required('category'),
    platform: required('platform'),
    difficulty: str(data.difficulty) || undefined,
    status: str(data.status) || 'Completed',
    publishedAt,
    updatedAt,
    tags: strList(data.tags),
    tools: strList(data.tools),
    url: externalUrl ?? `/writeups/${slug}/`,
    external: Boolean(externalUrl),
    readingMinutes: externalUrl ? undefined : readingMinutes(body),
    author: str(data.author) || SITE.author,
    indexable: data.indexable !== false,
    draft: data.draft === true,
    related: strList(data.related),
    image: str(data.image),
    imageAlt: str(data.imageAlt),
    dir,
    body: externalUrl ? '' : body,
  };
}

/**
 * Discover every `src/content/writeups/<dir>/index.md`.
 * Drafts are included only when `includeDrafts` is set (dev server).
 * Sorted newest first; undated (external) entries last.
 */
export function loadWriteups({ includeDrafts = false } = {}): Writeup[] {
  if (!fs.existsSync(CONTENT_DIR)) return [];
  const entries = fs
    .readdirSync(CONTENT_DIR, { withFileTypes: true })
    .filter(d => d.isDirectory() && !d.name.startsWith('_') && fs.existsSync(path.join(CONTENT_DIR, d.name, 'index.md')))
    .map(d => parseWriteup(path.join(CONTENT_DIR, d.name)))
    .filter(w => includeDrafts || !w.draft);

  const seen = new Set<string>();
  for (const w of entries) {
    if (seen.has(w.slug)) throw new Error(`[writeups] duplicate slug "${w.slug}"`);
    seen.add(w.slug);
  }
  return entries.sort((a, b) => {
    if (!a.publishedAt || !b.publishedAt) return a.publishedAt ? -1 : b.publishedAt ? 1 : a.title.localeCompare(b.title);
    return b.publishedAt.localeCompare(a.publishedAt) || a.title.localeCompare(b.title);
  });
}

/** Strip build-only fields before shipping metadata to the browser. */
export const toMeta = ({ author, indexable, draft, related, image, imageAlt, dir, body, ...meta }: Writeup): WriteupMeta => meta;

/**
 * Related articles: pinned slugs first, then scored by shared category (3),
 * shared tags (1 each) and same platform (1). Falls back to most recent.
 */
export function relatedFor(w: Writeup, all: Writeup[], limit = 3): Writeup[] {
  const others = all.filter(o => o.slug !== w.slug);
  const pinned = w.related.map(s => others.find(o => o.slug === s)).filter((o): o is Writeup => Boolean(o));
  const tags = new Set(w.tags.map(t => t.toLowerCase()));
  const scored = others
    .filter(o => !pinned.includes(o))
    .map((o, i) => ({
      o,
      i,
      score:
        (o.category === w.category ? 3 : 0) +
        (o.platform === w.platform ? 1 : 0) +
        o.tags.filter(t => tags.has(t.toLowerCase())).length,
    }))
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map(s => s.o);
  return [...pinned, ...scored].slice(0, limit);
}
