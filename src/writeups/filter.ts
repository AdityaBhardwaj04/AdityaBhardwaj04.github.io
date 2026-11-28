import type { WriteupMeta, WriteupType } from './types';

export type SortOrder = 'newest' | 'oldest';

export interface WriteupQuery {
  search: string;
  type: WriteupType | 'all';
  category: string;
  platform: string;
  difficulty: string;
  sort: SortOrder;
}

export const EMPTY_QUERY: WriteupQuery = {
  search: '',
  type: 'all',
  category: '',
  platform: '',
  difficulty: '',
  sort: 'newest',
};

export const isQueryActive = (q: WriteupQuery) =>
  q.search.trim() !== '' || q.type !== 'all' || q.category !== '' || q.platform !== '' || q.difficulty !== '' || q.sort !== 'newest';

const haystack = (w: WriteupMeta) =>
  [w.title, w.description, w.category, w.platform, w.difficulty ?? '', ...w.tags, ...w.tools].join(' ').toLowerCase();

/** Every whitespace-separated search term must appear somewhere in the entry. */
export function filterWriteups(all: WriteupMeta[], q: WriteupQuery): WriteupMeta[] {
  const terms = q.search.toLowerCase().split(/\s+/).filter(Boolean);
  const result = all.filter(w => {
    if (q.type !== 'all' && w.type !== q.type) return false;
    if (q.category && w.category !== q.category) return false;
    if (q.platform && w.platform !== q.platform) return false;
    if (q.difficulty && w.difficulty !== q.difficulty) return false;
    if (terms.length) {
      const text = haystack(w);
      if (!terms.every(t => text.includes(t))) return false;
    }
    return true;
  });
  // Undated (external) entries always sort last, regardless of direction.
  return result.sort((a, b) => {
    if (!a.publishedAt && !b.publishedAt) return a.title.localeCompare(b.title);
    if (!a.publishedAt) return 1;
    if (!b.publishedAt) return -1;
    const cmp = a.publishedAt.localeCompare(b.publishedAt);
    return q.sort === 'newest' ? -cmp : cmp;
  });
}

/** Distinct, sorted values for a field — filters are generated from content, never hardcoded. */
export function distinctValues(all: WriteupMeta[], key: 'category' | 'platform' | 'difficulty'): string[] {
  const set = new Set<string>();
  for (const w of all) {
    const v = w[key];
    if (v) set.add(v);
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}

export function formatDate(iso?: string): string {
  if (!iso) return '—';
  const [y, m, d] = iso.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: '2-digit', timeZone: 'UTC' }).toUpperCase();
}
