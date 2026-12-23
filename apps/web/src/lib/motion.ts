export const DRAFT_EASE = [0.19, 1, 0.22, 1] as const;

export const FAST_TRANSITION = {
  duration: 0.16,
  ease: DRAFT_EASE,
} as const;

export const PANEL_TRANSITION = {
  duration: 0.22,
  ease: DRAFT_EASE,
} as const;

export const TRACE_TRANSITION = {
  duration: 0.26,
  ease: DRAFT_EASE,
} as const;
