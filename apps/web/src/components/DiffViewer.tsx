import { useState } from 'react';
import { Columns2, FileDiff, Rows3 } from 'lucide-react';

export interface DiffEntry {
  readonly lineNumber: string;
  readonly kind: 'context' | 'add' | 'del' | 'mut';
  readonly text: string;
}

export interface DiffViewerProps {
  readonly title: string;
  readonly subtitle: string;
  readonly lines: readonly DiffEntry[];
  readonly emptyMessage: string;
}

const markerFor: Readonly<Record<DiffEntry['kind'], string>> = {
  context: ' ',
  add: '+',
  del: '-',
  mut: '!',
};

const rowClassFor: Readonly<Record<DiffEntry['kind'], string>> = {
  context: 'text-[var(--sn-ink)]',
  add: 'sn-diff-add',
  del: 'sn-diff-del',
  mut: 'sn-diff-mut',
};

/** Linear/Geist pure JSX text-node diff surface (zero dangerouslySetInnerHTML). */
export function DiffViewer({ title, subtitle, lines, emptyMessage }: DiffViewerProps) {
  const [split, setSplit] = useState(false);

  if (lines.length === 0) {
    return (
      <div className="border-t sn-rule pt-4">
        <div className="sn-micro inline-flex items-center gap-2 text-[var(--sn-muted)]">
          <FileDiff className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{title}</span>
        </div>
        <p className="mt-2 text-xs text-[var(--sn-muted)]">{emptyMessage}</p>
      </div>
    );
  }

  const leftLines = lines.filter(line => line.kind !== 'add');
  const rightLines = lines.filter(line => line.kind !== 'del');

  return (
    <div className="border sn-rule bg-[var(--sn-surface)]">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b sn-rule bg-[var(--sn-surface-2)] px-3 py-2">
        <div className="min-w-0">
          <div className="sn-micro text-[var(--sn-ink)]">{title}</div>
          <div className="sn-mono text-[11px] text-[var(--sn-muted)]">{subtitle}</div>
        </div>
        <div className="inline-flex border sn-rule bg-[var(--sn-surface)]">
          <button
            type="button"
            onClick={() => setSplit(false)}
            aria-pressed={!split}
            className={`sn-micro inline-flex items-center gap-1.5 px-2.5 py-1 cursor-pointer ${
              !split ? 'bg-[var(--sn-ink)] text-[var(--sn-bg)]' : 'text-[var(--sn-muted)] hover:text-[var(--sn-ink)]'
            }`}
          >
            <Rows3 className="h-3 w-3" aria-hidden="true" />
            <span>Unified</span>
          </button>
          <button
            type="button"
            onClick={() => setSplit(true)}
            aria-pressed={split}
            className={`sn-micro inline-flex items-center gap-1.5 border-l sn-rule px-2.5 py-1 cursor-pointer ${
              split ? 'bg-[var(--sn-ink)] text-[var(--sn-bg)]' : 'text-[var(--sn-muted)] hover:text-[var(--sn-ink)]'
            }`}
          >
            <Columns2 className="h-3 w-3" aria-hidden="true" />
            <span>Split</span>
          </button>
        </div>
      </div>

      {!split ? (
        <div className="overflow-x-auto">
          <table className="sn-mono w-full border-collapse text-xs">
            <tbody>
              {lines.map((entry, idx) => (
                <tr key={`${entry.lineNumber}-${idx}`} className={`border-b sn-rule last:border-b-0 ${rowClassFor[entry.kind]}`}>
                  <td className="w-12 select-none border-r sn-rule px-2 py-1 text-right opacity-65">
                    {entry.lineNumber}
                  </td>
                  <td className="w-6 select-none px-1.5 py-1 text-center font-bold">{markerFor[entry.kind]}</td>
                  <td className="whitespace-pre-wrap break-all px-2 py-1">{entry.text}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="grid grid-cols-1 divide-y md:grid-cols-2 md:divide-x md:divide-y-0 sn-rule">
          <div className="overflow-x-auto">
            <div className="sn-micro border-b sn-rule bg-[var(--sn-surface-2)] px-2.5 py-1 text-[var(--sn-muted)]">
              Before / Baseline
            </div>
            <table className="sn-mono w-full border-collapse text-xs">
              <tbody>
                {leftLines.map((entry, idx) => (
                  <tr key={`l-${entry.lineNumber}-${idx}`} className={`border-b sn-rule last:border-b-0 ${rowClassFor[entry.kind]}`}>
                    <td className="w-10 select-none border-r sn-rule px-2 py-1 text-right opacity-65">{entry.lineNumber}</td>
                    <td className="whitespace-pre-wrap break-all px-2 py-1">{entry.text}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="overflow-x-auto">
            <div className="sn-micro border-b sn-rule bg-[var(--sn-surface-2)] px-2.5 py-1 text-[var(--sn-muted)]">
              After / Strengthened
            </div>
            <table className="sn-mono w-full border-collapse text-xs">
              <tbody>
                {rightLines.map((entry, idx) => (
                  <tr key={`r-${entry.lineNumber}-${idx}`} className={`border-b sn-rule last:border-b-0 ${rowClassFor[entry.kind]}`}>
                    <td className="w-10 select-none border-r sn-rule px-2 py-1 text-right opacity-65">{entry.lineNumber}</td>
                    <td className="whitespace-pre-wrap break-all px-2 py-1">{entry.text}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
