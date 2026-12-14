import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useHoldRepeat } from '../../hooks/useHoldRepeat';
import '../../styles/kr-draft.css';

interface Props {
  title: string;
  value: number;
  min?: number;
  max?: number;
  onConfirm: (value: number) => void;
  onClose: () => void;
}

/**
 * The P7 value-adjust popover: hold-repeat −/+ stepper with explicit
 * Cancel/Confirm. The single adjust interaction for KR values everywhere —
 * the KR row's value badge, and the add-KR row / creation form's current and
 * target boxes. Only Confirm writes. It is a dialog: opening moves focus to its
 * first control and Escape closes it (and only it, not the form around it).
 */
export default function StepperPopover({ title, value, min = 0, max, onConfirm, onClose }: Props): ReactNode {
  const [temp, setTemp] = useState(value);
  const holdDec = useHoldRepeat(() => setTemp(p => Math.max(min, p - 1)), () => temp > min);
  const holdInc = useHoldRepeat(() => setTemp(p => p + 1), () => max === undefined || temp < max);
  const firstRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    firstRef.current?.focus({ preventScroll: true });
  }, []);

  // Hold-repeat changes the value every 40 to 80 ms: it is spoken once the user pauses, not on every tick.
  const [spoken, setSpoken] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setSpoken(temp), 400);
    return () => clearTimeout(t);
  }, [temp]);

  return (
    <div
      className="kr-value-popover"
      role="dialog"
      aria-label={title}
      onClick={e => e.stopPropagation()}
      onKeyDown={e => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="kr-popover-title">{title}</div>
      <div className="kr-popover-field">
        <div className="kr-popover-counter">
          <button ref={firstRef} type="button" className="kr-counter-btn" aria-label="Decrease" {...holdDec}>−</button>
          <span className="kr-counter-value" aria-hidden="true">{temp}</span>
          <span className="kr-popover-spoken" aria-live="polite">{spoken}</span>
          <button type="button" className="kr-counter-btn" aria-label="Increase" {...holdInc}>+</button>
        </div>
      </div>
      <div className="kr-popover-actions">
        <button type="button" className="kr-popover-cancel" onClick={onClose}>Cancel</button>
        <button type="button" className="kr-popover-confirm" onClick={() => onConfirm(temp)}>Confirm</button>
      </div>
    </div>
  );
}
