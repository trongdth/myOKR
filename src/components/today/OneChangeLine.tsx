import { X } from 'lucide-react';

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
    <div className="today-one-change">
      <p className="today-one-change-text" title={`This week's one change: ${text}`}>
        This week's one change: <span className="today-one-change-answer">{text}</span>
      </p>
      <button
        type="button"
        className="today-one-change-hide"
        aria-label="Hide this week's one change"
        title="Hide for this week"
        onClick={onHide}
      >
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  );
}
