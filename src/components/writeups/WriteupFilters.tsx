import { Search, X } from 'lucide-react';
import type { WriteupQuery, SortOrder } from '../../writeups/filter';
import { WRITEUP_TYPE_LABELS, type WriteupType } from '../../writeups/types';

interface WriteupFiltersProps {
  query: WriteupQuery;
  onChange: (patch: Partial<WriteupQuery>) => void;
  onClear: () => void;
  active: boolean;
  typeCounts: Record<WriteupType | 'all', number>;
  categories: string[];
  platforms: string[];
  difficulties: string[];
}

const controlClass =
  'bg-term-bg border border-term-border text-term-green rounded px-2 py-1.5 text-xs focus:outline-none focus:border-term-green focus-visible:ring-1 focus-visible:ring-term-green';

function Select({ id, label, value, options, onChange, allLabel }: {
  id: string; label: string; value: string; options: string[]; onChange: (v: string) => void; allLabel: string;
}) {
  return (
    <div className="flex flex-col gap-1 min-w-0">
      <label htmlFor={id} className="text-[10px] text-term-lightgray font-bold uppercase tracking-wider">{label}</label>
      <select id={id} value={value} onChange={e => onChange(e.target.value)} className={`${controlClass} w-full`}>
        <option value="">{allLabel}</option>
        {options.map(o => <option key={o} value={o}>{o}</option>)}
      </select>
    </div>
  );
}

export default function WriteupFilters({
  query, onChange, onClear, active, typeCounts, categories, platforms, difficulties,
}: WriteupFiltersProps) {
  const types: (WriteupType | 'all')[] = ['all', 'ctf', 'research'];

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap gap-2" role="group" aria-label="Content type">
        {types.map(t => (
          <button
            key={t}
            type="button"
            aria-pressed={query.type === t}
            onClick={() => onChange({ type: t })}
            className={`px-3 py-1.5 rounded transition-all text-[11px] font-bold border ${
              query.type === t
                ? 'bg-term-green text-term-bg border-term-green'
                : 'border-term-border text-term-lightgray hover:border-term-green hover:text-term-green'
            }`}
          >
            {t === 'all' ? 'ALL' : WRITEUP_TYPE_LABELS[t].toUpperCase()} ({typeCounts[t]})
          </button>
        ))}
      </div>

      <form role="search" onSubmit={e => e.preventDefault()} className="relative">
        <label htmlFor="writeup-search" className="sr-only">Search writeups by title, keyword, tool or tag</label>
        <Search size={14} aria-hidden="true" className="absolute left-2.5 top-1/2 -translate-y-1/2 text-term-lightgray" />
        <input
          id="writeup-search"
          type="search"
          value={query.search}
          onChange={e => onChange({ search: e.target.value })}
          placeholder="grep -i 'prompt injection' ./writeups"
          autoComplete="off"
          spellCheck={false}
          className={`${controlClass} w-full pl-8 placeholder:text-term-lightgray/50`}
        />
      </form>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-2 items-end">
        <Select id="wf-category" label="Category" value={query.category} options={categories} onChange={v => onChange({ category: v })} allLabel="All categories" />
        <Select id="wf-platform" label="Platform" value={query.platform} options={platforms} onChange={v => onChange({ platform: v })} allLabel="All platforms" />
        {difficulties.length > 0 && (
          <Select id="wf-difficulty" label="Difficulty" value={query.difficulty} options={difficulties} onChange={v => onChange({ difficulty: v })} allLabel="Any difficulty" />
        )}
        <div className="flex flex-col gap-1">
          <label htmlFor="wf-sort" className="text-[10px] text-term-lightgray font-bold uppercase tracking-wider">Sort</label>
          <select id="wf-sort" value={query.sort} onChange={e => onChange({ sort: e.target.value as SortOrder })} className={`${controlClass} w-full`}>
            <option value="newest">Newest first</option>
            <option value="oldest">Oldest first</option>
          </select>
        </div>
      </div>

      {active && (
        <button
          type="button"
          onClick={onClear}
          className="self-start text-[11px] font-bold text-term-lightgray hover:text-term-green flex items-center gap-1 transition-colors"
        >
          <X size={12} aria-hidden="true" /> CLEAR FILTERS
        </button>
      )}
    </div>
  );
}
