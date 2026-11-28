/**
 * Shared writeup metadata shape.
 *
 * Produced at build time by `vite-plugins/writeups` from the frontmatter of
 * `src/content/writeups/<slug>/index.md`, and consumed by the browser through
 * the `virtual:writeups` module. Article bodies are never shipped in this
 * metadata — they are pre-rendered into static HTML pages.
 */

/** `ctf` = platform labs/machines/rooms, `research` = independent security research. */
export type WriteupType = 'ctf' | 'research';

export interface WriteupMeta {
  slug: string;
  title: string;
  description: string;
  type: WriteupType;
  category: string;
  platform: string;
  difficulty?: string;
  status: string;
  /** ISO date (YYYY-MM-DD). Optional only for external entries. */
  publishedAt?: string;
  updatedAt?: string;
  tags: string[];
  tools: string[];
  /** Root-relative URL for local articles, absolute URL for external ones. */
  url: string;
  external: boolean;
  readingMinutes?: number;
}

export const WRITEUP_TYPE_LABELS: Record<WriteupType, string> = {
  ctf: 'CTF Writeups',
  research: 'Security Research',
};
