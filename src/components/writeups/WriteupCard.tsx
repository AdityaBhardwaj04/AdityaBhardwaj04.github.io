import { ArrowRight, ExternalLink } from 'lucide-react';
import type { WriteupMeta } from '../../writeups/types';
import { formatDate } from '../../writeups/filter';

interface WriteupCardProps {
  writeup: WriteupMeta;
  headingLevel?: 2 | 3;
  onOpen?: (w: WriteupMeta) => void;
}

export default function WriteupCard({ writeup: w, headingLevel = 3, onOpen }: WriteupCardProps) {
  const Heading = headingLevel === 2 ? 'h2' : 'h3';
  const linkProps = w.external ? { target: '_blank', rel: 'noopener noreferrer' } : {};
  const chips = [...w.tools, ...w.tags].slice(0, 8);

  return (
    <article className="border border-term-border p-4 rounded bg-term-bg/50 flex flex-col gap-2.5 hover:border-[#1c5249] transition-colors">
      <div className="flex justify-between items-start gap-2">
        <Heading className="text-term-green font-bold text-xs leading-relaxed flex-grow">
          <a href={w.url} {...linkProps} onClick={() => onOpen?.(w)} className="hover:underline">
            {w.title}
          </a>
        </Heading>
        <a
          href={w.url}
          {...linkProps}
          onClick={() => onOpen?.(w)}
          aria-label={`${w.external ? 'Read on external site' : 'Read writeup'}: ${w.title}`}
          className="flex-shrink-0 border border-term-green text-term-green hover:bg-term-green hover:text-term-bg transition-colors text-[10px] px-2 py-1 rounded font-bold flex items-center gap-1"
        >
          Read {w.external ? <ExternalLink size={10} aria-hidden="true" /> : <ArrowRight size={10} aria-hidden="true" />}
        </a>
      </div>

      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[10px]">
        <span className="text-term-green border border-term-green/40 px-1.5 py-0.5 rounded font-mono font-bold bg-term-darkgreen/20">
          {w.platform}
        </span>
        <span className="text-term-lightgray uppercase">{w.category}</span>
        {w.difficulty && <span className="text-yellow-400 font-mono font-bold uppercase">{w.difficulty}</span>}
        <span className="text-term-lightgray uppercase">· {w.status}</span>
        {w.publishedAt && (
          <time dateTime={w.publishedAt} className="text-term-lightgray">
            · {formatDate(w.publishedAt)}
          </time>
        )}
        {w.external && <span className="text-yellow-400 font-mono">· EXTERNAL</span>}
      </div>

      <p className="text-xs text-term-lightgray leading-relaxed">{w.description}</p>

      {chips.length > 0 && (
        <ul className="flex flex-wrap gap-1.5 pt-1 border-t border-term-border/30" aria-label="Tools and topics">
          {chips.map(chip => (
            <li key={chip} className="text-[9px] bg-term-gray border border-term-border text-term-lightgray px-1.5 py-0.5 rounded font-mono">
              {chip}
            </li>
          ))}
        </ul>
      )}
    </article>
  );
}
