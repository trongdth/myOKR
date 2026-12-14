import QuietLine from './QuietLine';

interface OneChangeLineProps {
  /** This week's One change, from last week's finished review. */
  text: string;
  onHide: () => void;
}

/**
 * RFC 0003: last week's One change, a quiet line under the prompt slot. Not a
 * card and not a prompt: one line, the full text in its tooltip, hideable for
 * the rest of the week.
 */
export default function OneChangeLine({ text, onHide }: OneChangeLineProps) {
  return (
    <QuietLine
      title={`This week's one change: ${text}`}
      hideLabel="Hide this week's one change"
      hideTitle="Hide for this week"
      onHide={onHide}
    >
      This week's one change: <span className="today-one-change-answer">{text}</span>
    </QuietLine>
  );
}
