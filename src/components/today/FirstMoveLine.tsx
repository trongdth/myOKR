import { X } from 'lucide-react';

interface FirstMoveLineProps {
  /** `First progress this cycle: <key result>, 1 of 20 pomodoros.` */
  text: string;
  onHide: () => void;
}

/**
 * RFC 0004: the day the first tracked key result leaves zero, one quiet line
 * under the prompt slot. A text line like the One change line, not a card, not a
 * prompt, and no confetti: hideable for the rest of the day.
 */
export default function FirstMoveLine({ text, onHide }: FirstMoveLineProps) {
  return (
    <div className="today-one-change today-first-move">
      <p className="today-one-change-text" title={text}>{text}</p>
      <button
        type="button"
        className="today-one-change-hide"
        aria-label="Hide the first progress line"
        title="Hide"
        onClick={onHide}
      >
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  );
}
