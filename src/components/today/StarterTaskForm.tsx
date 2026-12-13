import type { FormEvent, ReactNode, Ref } from 'react';

/** Starter task titles are short, single-line names. */
const TITLE_MAX = 200;

interface StarterTaskFormProps {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  /** A save is in flight: the submit button waits so nothing runs twice. */
  busy: boolean;
  /** Called with the trimmed, non-empty title. */
  onSubmit: (title: string) => void;
  /** Shows Cancel, and Escape in the input calls it. */
  onCancel?: () => void;
  inputRef?: Ref<HTMLInputElement>;
  ariaLabel?: string;
  /** Extra controls after the buttons, in the same row (the empty plan's `Go to Tasks`). */
  children?: ReactNode;
}

/**
 * The single-row inline form that adds a first step for a key result: a
 * required title, `Add task`, and an optional `Cancel`. Shared by the drift and
 * cold-start strips and the empty plan's card. Its state lives with the caller,
 * so typed text survives the surface around it re-rendering. Enter and Escape
 * act on the input only (ADR-0011).
 */
export default function StarterTaskForm({
  value, onChange, placeholder, busy, onSubmit, onCancel, inputRef, ariaLabel = 'Starter task title', children,
}: StarterTaskFormProps) {
  const trimmed = value.trim();

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!trimmed || busy) return;
    onSubmit(trimmed);
  };

  return (
    <form className="drift-nudge-form" onSubmit={submit}>
      <input
        ref={inputRef}
        type="text"
        className="drift-nudge-input"
        aria-label={ariaLabel}
        placeholder={placeholder}
        value={value}
        maxLength={TITLE_MAX}
        onChange={e => onChange(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Escape' && onCancel) {
            e.preventDefault();
            onCancel();
          }
        }}
      />
      <button type="submit" className="drift-nudge-btn" disabled={!trimmed || busy}>Add task</button>
      {onCancel && (
        <button type="button" className="drift-nudge-btn" onClick={onCancel}>
          Cancel
        </button>
      )}
      {children}
    </form>
  );
}
