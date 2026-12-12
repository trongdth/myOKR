import type { KeyboardEvent } from 'react';

/**
 * Ignore auto-repeat of the keys that activate a button (Enter, Space). Used on
 * controls that receive focus right after another action (the drift nudge
 * hands focus to Start focus or a habit toggle), so a held Enter cannot fire
 * them. Every other held key, such as Tab or the arrows, keeps working.
 */
export function ignoreHeldActivation(e: KeyboardEvent<HTMLElement>): void {
  if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault();
}

/** 'smooth' unless the user asked the system for reduced motion. */
export function preferredScrollBehavior(): ScrollBehavior {
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    ? 'auto'
    : 'smooth';
}
