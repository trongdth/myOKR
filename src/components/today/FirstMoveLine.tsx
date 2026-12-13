import QuietLine from './QuietLine';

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
    <QuietLine
      className="today-first-move"
      title={text}
      hideLabel="Hide the first progress line"
      hideTitle="Hide"
      onHide={onHide}
    >
      {text}
    </QuietLine>
  );
}
