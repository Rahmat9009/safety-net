export interface SafetyNetLogoProps {
  readonly size?: 20 | 24 | 32 | 40;
  readonly className?: string;
}

/**
 * Bespoke geometric Safety Net vector mark:
 * 45° interlocking diamond mesh framed symmetrically by angular < and > code brackets,
 * with a single Signal Vermilion (#FF4D1C) verification node dot at the upper-right mesh intersection.
 */
export function SafetyNetLogo({ size = 24, className = '' }: SafetyNetLogoProps) {
  return (
    <svg
      viewBox="0 0 40 40"
      width={size}
      height={size}
      fill="none"
      aria-hidden="true"
      className={`shrink-0 block ${className}`.trim()}
    >
      <path
        d="M10 11L3 20L10 29"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="square"
        strokeLinejoin="miter"
      />
      <path
        d="M30 11L37 20L30 29"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="square"
        strokeLinejoin="miter"
      />
      <path
        d="M20 7L31 20L20 33L9 20Z"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinejoin="miter"
      />
      <path
        d="M14.5 13.5L25.5 26.5M25.5 13.5L14.5 26.5"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="square"
        strokeLinejoin="miter"
      />
      <circle cx="25.5" cy="13.5" r="3.1" fill="#FF4D1C" />
    </svg>
  );
}
