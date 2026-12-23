import { motion, useReducedMotion } from 'motion/react';
import { PANEL_TRANSITION } from '../lib/motion';

export interface ProgressGaugeProps {
  readonly label: string;
  readonly value: number;
  readonly max: number;
  readonly detail: string;
  readonly tone?: 'emerald' | 'vermilion' | 'cobalt';
  readonly onPlate?: boolean;
}

const fillSheet: Readonly<Record<NonNullable<ProgressGaugeProps['tone']>, string>> = {
  emerald: 'fill-[var(--sn-emerald)]',
  vermilion: 'fill-[var(--sn-vermilion)]',
  cobalt: 'fill-[var(--sn-ink)]',
};

const fillPlate: Readonly<Record<NonNullable<ProgressGaugeProps['tone']>, string>> = {
  emerald: 'fill-[#22c55e]',
  vermilion: 'fill-[#ff4d1c]',
  cobalt: 'fill-[#f1f5f9]',
};

/** Braun / Teenage Engineering calibrated SVG meter (zero inline CSS style attributes). */
export function ProgressGauge({
  label,
  value,
  max,
  detail,
  tone = 'cobalt',
  onPlate = false,
}: ProgressGaugeProps) {
  const reduced = useReducedMotion();
  const ratio = max > 0 ? Math.min(1, Math.max(0, value / max)) : 0;
  const pct = Math.round(ratio * 100);
  const fill = onPlate ? fillPlate[tone] : fillSheet[tone];
  const track = onPlate
    ? 'fill-[#061220] stroke-[#25476e]'
    : 'fill-[var(--sn-surface-2)] stroke-[var(--sn-rule)]';
  const tickStroke = onPlate ? '#25476e' : '#d8dde6';

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-2">
        <span className={`sn-micro ${onPlate ? 'blueprint-muted' : 'text-[var(--sn-muted)]'}`}>{label}</span>
        <span className={`sn-mono text-xs font-semibold ${onPlate ? 'text-[#f1f5f9]' : 'text-[var(--sn-ink)]'}`}>
          {detail}
        </span>
      </div>
      <svg
        viewBox="0 0 100 10"
        preserveAspectRatio="none"
        className="h-2.5 w-full block"
        role="img"
        aria-label={`${label}: ${pct}% (${detail})`}
      >
        <rect x="0" y="0" width="100" height="10" className={track} strokeWidth="0.6" />
        {pct > 0 ? (
          <motion.rect
            x="0"
            y="0"
            height="10"
            initial={reduced ? { width: pct } : { width: 0 }}
            animate={{ width: pct }}
            transition={reduced ? { duration: 0 } : PANEL_TRANSITION}
            className={fill}
          />
        ) : null}
        <line x1="25" y1="0" x2="25" y2="10" stroke={tickStroke} strokeWidth="0.4" />
        <line x1="50" y1="0" x2="50" y2="10" stroke={tickStroke} strokeWidth="0.5" />
        <line x1="75" y1="0" x2="75" y2="10" stroke={tickStroke} strokeWidth="0.4" />
      </svg>
    </div>
  );
}
