import { useEffect, useMemo, useState } from 'react';
import type { WriteupMeta } from '../../writeups/types';
import {
  EMPTY_QUERY, distinctValues, filterWriteups, isQueryActive, type WriteupQuery,
} from '../../writeups/filter';
import WriteupCard from './WriteupCard';
import WriteupFilters from './WriteupFilters';

interface WriteupBrowserProps {
  writeups: WriteupMeta[];
  /** Heading level for card titles, to keep the page outline correct. */
  headingLevel?: 2 | 3;
  /** Mirror the query into ?q=&type=… so filtered views are shareable (standalone /writeups/ page only). */
  syncUrl?: boolean;
  onOpen?: (w: WriteupMeta) => void;
}

const URL_KEYS: Record<keyof WriteupQuery, string> = {
  search: 'q', type: 'type', category: 'category', platform: 'platform', difficulty: 'difficulty', sort: 'sort',
};

function readUrlQuery(): WriteupQuery {
  const p = new URLSearchParams(window.location.search);
  const type = p.get('type');
  return {
    search: p.get('q') ?? '',
    type: type === 'ctf' || type === 'research' ? type : 'all',
    category: p.get('category') ?? '',
    platform: p.get('platform') ?? '',
    difficulty: p.get('difficulty') ?? '',
    sort: p.get('sort') === 'oldest' ? 'oldest' : 'newest',
  };
}

export default function WriteupBrowser({ writeups, headingLevel = 3, syncUrl = false, onOpen }: WriteupBrowserProps) {
  // Always start from the empty query so server-rendered markup hydrates cleanly;
  // a shared ?q=… URL is applied right after mount.
  const [query, setQuery] = useState<WriteupQuery>(EMPTY_QUERY);
  const [urlLoaded, setUrlLoaded] = useState(!syncUrl);

  useEffect(() => {
    if (!syncUrl) return;
    setQuery(readUrlQuery());
    setUrlLoaded(true);
  }, [syncUrl]);

  useEffect(() => {
    if (!syncUrl || !urlLoaded) return;
    const params = new URLSearchParams();
    (Object.keys(URL_KEYS) as (keyof WriteupQuery)[]).forEach(k => {
      const v = query[k];
      if (v && v !== EMPTY_QUERY[k]) params.set(URL_KEYS[k], v);
    });
    const qs = params.toString();
    window.history.replaceState(null, '', `${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash}`);
  }, [query, syncUrl, urlLoaded]);

  // Category/platform/difficulty options come from the content itself, scoped to the selected type.
  const scoped = useMemo(
    () => (query.type === 'all' ? writeups : writeups.filter(w => w.type === query.type)),
    [writeups, query.type],
  );
  const categories = useMemo(() => distinctValues(scoped, 'category'), [scoped]);
  const platforms = useMemo(() => distinctValues(scoped, 'platform'), [scoped]);
  const difficulties = useMemo(() => distinctValues(scoped, 'difficulty'), [scoped]);
  const typeCounts = useMemo(
    () => ({
      all: writeups.length,
      ctf: writeups.filter(w => w.type === 'ctf').length,
      research: writeups.filter(w => w.type === 'research').length,
    }),
    [writeups],
  );
  const results = useMemo(() => filterWriteups(writeups, query), [writeups, query]);
  const active = isQueryActive(query);

  const update = (patch: Partial<WriteupQuery>) =>
    setQuery(prev => {
      const next = { ...prev, ...patch };
      // Switching type can orphan a selected category/platform — drop filters no longer offered.
      if (patch.type && patch.type !== prev.type) {
        const inType = patch.type === 'all' ? writeups : writeups.filter(w => w.type === patch.type);
        if (next.category && !inType.some(w => w.category === next.category)) next.category = '';
        if (next.platform && !inType.some(w => w.platform === next.platform)) next.platform = '';
        if (next.difficulty && !inType.some(w => w.difficulty === next.difficulty)) next.difficulty = '';
      }
      return next;
    });

  return (
    <div className="flex flex-col gap-4">
      <WriteupFilters
        query={query}
        onChange={update}
        onClear={() => setQuery(EMPTY_QUERY)}
        active={active}
        typeCounts={typeCounts}
        categories={categories}
        platforms={platforms}
        difficulties={difficulties}
      />

      <p className="text-[11px] text-term-lightgray font-mono border-b border-term-border/40 pb-2" aria-live="polite">
        <span className="text-term-green font-bold">&gt;</span> {results.length} of {writeups.length} entries
      </p>

      {writeups.length === 0 ? (
        <p className="text-xs text-term-lightgray italic">No writeups published yet. Check back soon.</p>
      ) : results.length === 0 ? (
        <div className="border border-term-border rounded p-4 bg-term-bg/50 text-xs flex flex-col gap-2">
          <span className="text-red-400 font-bold font-mono">
            [-] grep: no matches{query.search.trim() ? ` for "${query.search.trim()}"` : ''} with the current filters
          </span>
          <span className="text-term-lightgray">Try a broader keyword or remove a filter.</span>
          <button
            type="button"
            onClick={() => setQuery(EMPTY_QUERY)}
            className="self-start border border-term-green text-term-green hover:bg-term-green hover:text-term-bg transition-colors py-1 px-3 rounded font-bold text-[11px]"
          >
            Reset search
          </button>
        </div>
      ) : (
        <ul className="grid grid-cols-1 xl:grid-cols-2 gap-3" aria-label="Writeups">
          {results.map(w => (
            <li key={w.slug} className="flex flex-col [&>article]:flex-grow">
              <WriteupCard writeup={w} headingLevel={headingLevel} onOpen={onOpen} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
