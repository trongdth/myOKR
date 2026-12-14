import type { ReactNode } from 'react';
import { X } from 'lucide-react';

interface QuietLineProps {
  /** An extra root class for a line that differs in meaning, not in look. */
  className?: string;
  /** The full text, for the tooltip of a line that ends in an ellipsis. */
  title: string;
  children: ReactNode;
  hideLabel: string;
  hideTitle: string;
  onHide: () => void;
}

/**
 * One quiet line under the prompt slot with a ghost hide button: a row of text,
 * not a card and not a prompt. The One change line (RFC 0003) and the first-progress
 * line (RFC 0004) share it; the `today-one-change` classes are their styling hooks.
 */
export default function QuietLine({ className, title, children, hideLabel, hideTitle, onHide }: QuietLineProps) {
  return (
    <div className={className ? `today-one-change ${className}` : 'today-one-change'}>
      <p className="today-one-change-text" title={title}>{children}</p>
      <button type="button" className="today-one-change-hide" aria-label={hideLabel} title={hideTitle} onClick={onHide}>
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  );
}
