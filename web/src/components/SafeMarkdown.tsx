import { Code, Link } from '@kb.ui/react';
import { Fragment, type ReactNode } from 'react';
import './composites.css';

// Only explicit http/https URLs without control characters become links.
export function safeExternalHref(raw?: string): string | null {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

const INLINE = /(`[^`\n]+`|!?\[[^\]\n]+\]\([^()\n]*(?:\([^()\n]*\)[^()\n]*)*\)|\*\*[^*\n]+\*\*|\*[^*\s\n][^*\n]*\*)/g;

function renderInline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let at = 0;
  let k = 0;
  for (const m of text.matchAll(INLINE)) {
    const tok = m[0];
    if (m.index > at) out.push(text.slice(at, m.index));
    if (tok.startsWith('`'))
      out.push(
        <Code key={k++} block={false}>
          {tok.slice(1, -1)}
        </Code>,
      );
    else if (tok.startsWith('**')) out.push(<strong key={k++}>{tok.slice(2, -2)}</strong>);
    else if (tok.startsWith('*')) out.push(<em key={k++}>{tok.slice(1, -1)}</em>);
    else {
      const split = tok.startsWith('[') ? tok.indexOf('](') : -1;
      const safe = split > 0 ? safeExternalHref(tok.slice(split + 2, -1)) : null;
      out.push(
        safe ? (
          <Link key={k++} href={safe} target="_blank" rel="noopener noreferrer">
            {tok.slice(1, split)}
          </Link>
        ) : (
          tok
        ),
      );
    }
    at = m.index + tok.length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}

const keyed = (items: string[]) => {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const n = (seen.get(item) ?? 0) + 1;
    seen.set(item, n);
    return [item, `${item}#${n}`] as const;
  });
};

export function SafeMarkdown({ content, className }: { content: string; className?: string }) {
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  for (let i = 0; i < lines.length; ) {
    const line = lines[i];
    const h = /^(#{1,6})\s+(.+)$/.exec(line);
    const take = (re: RegExp) => {
      const out: string[] = [];
      while (i < lines.length && re.test(lines[i])) out.push(lines[i++].replace(re, ''));
      return out;
    };
    if (!line.trim()) i += 1;
    else if (line.startsWith('```')) {
      i += 1;
      const code = take(/^(?!```)/);
      if (lines[i]?.startsWith('```')) i += 1;
      blocks.push(
        <Code key={blocks.length} block>
          {code.join('\n')}
        </Code>,
      );
    } else if (h) {
      const Tag = h[1].length <= 2 ? 'h4' : h[1].length === 3 ? 'h5' : 'h6';
      blocks.push(<Tag key={blocks.length}>{renderInline(h[2])}</Tag>);
      i += 1;
    } else if (/^>\s?/.test(line)) {
      blocks.push(<blockquote key={blocks.length}>{renderInline(take(/^>\s?/).join(' '))}</blockquote>);
    } else if (/^(?:[-*+]|\d+\.)\s+/.test(line)) {
      const ordered = /^\d+\.\s+/.test(line);
      const List = ordered ? 'ol' : 'ul';
      blocks.push(
        <List key={blocks.length}>
          {keyed(take(ordered ? /^\d+\.\s+/ : /^[-*+]\s+/)).map(([t, k]) => (
            <li key={k}>{renderInline(t)}</li>
          ))}
        </List>,
      );
    } else {
      const para = take(/^(?!```|#{1,6}\s|>\s?|[-*+]\s|\d+\.\s|\s*$)/);
      if (!para.length) {
        para.push(lines[i++]);
      }
      blocks.push(
        <p key={blocks.length}>
          {keyed(para).map(([t, k], p) => (
            <Fragment key={k}>
              {p > 0 && <br />}
              {renderInline(t)}
            </Fragment>
          ))}
        </p>,
      );
    }
  }
  return blocks.length ? (
    <div className={className ? `wb-safe-markdown ${className}` : 'wb-safe-markdown'}>{blocks}</div>
  ) : null;
}
