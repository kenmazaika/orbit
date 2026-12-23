import React from 'react';

/**
 * Chat primitives shared by the Artifact conversation and Work (Explore and
 * Guided). The Artifact chat is the product's reference chat: 15.5px sans in
 * two opposed turn blocks, an 8px rhythm, one pill composer with a circular
 * send, and a quiet status rail. These components are that chat, extracted —
 * not a second implementation of it.
 *
 * Class names are deliberately the ones the Artifact surface already shipped
 * (`.bubble`, `.convo-input`), because they are covered by rendered tests.
 */

type Role = 'user' | 'agent' | 'system';

/** The scroller: one column of turns with the reference chat's rhythm. */
export function ChatList({ children, className = '' }: { children: React.ReactNode; className?: string }) {
  return <div className={`chat-list ${className}`.trim()}>{children}</div>;
}

/**
 * One turn. `user` is the person (lavender, right, tail bottom-right), `agent`
 * is the agent (neutral block, left, tail bottom-left), `system` is a centred
 * meta line rather than a turn.
 */
export function ChatTurn({ role, children, className = '', ...rest }: {
  role: Role; children: React.ReactNode; className?: string;
} & React.HTMLAttributes<HTMLDivElement>) {
  if (role === 'system') return <div className={`chat-note ${className}`.trim()} {...rest}>{children}</div>;
  return <div className={`bubble ${role === 'user' ? 'me' : 'them'} ${className}`.trim()} {...rest}>{children}</div>;
}

/** The centred meta line: "V1 created · 1m ago", "Queued — waiting for pickup". */
export function ChatNote({ children, className = '' }: { children: React.ReactNode; className?: string }) {
  return <div className={`chat-note ${className}`.trim()}>{children}</div>;
}

/**
 * One composer row. `left` is an optional affordance (the Artifact `+`),
 * `foot` an optional status rail. Enter-to-send is cmd/ctrl+Enter on both
 * surfaces, matching the existing behaviour of each.
 */
export function ChatComposer({
  value, onChange, onSend, placeholder, disabled = false, busy = false,
  left, foot, above, className = '', inputRef, legend, allowEmpty = false,
  enterKeyHint, onFocus, onBlur,
}: {
  value: string;
  onChange: (v: string) => void;
  onSend: () => void;
  placeholder?: string;
  disabled?: boolean;
  busy?: boolean;
  left?: React.ReactNode;
  foot?: React.ReactNode;
  above?: React.ReactNode;
  className?: string;
  inputRef?: React.Ref<HTMLTextAreaElement>;
  legend?: string;
  /** Send is allowed with an empty field (Artifact chat sends a workflow run). */
  allowEmpty?: boolean;
  /** Mobile keyboard action hint (Work shows "send" while Enter inserts a newline). */
  enterKeyHint?: 'enter' | 'send' | 'done' | 'go' | 'next' | 'search';
  onFocus?: React.FocusEventHandler<HTMLTextAreaElement>;
  onBlur?: React.FocusEventHandler<HTMLTextAreaElement>;
}) {
  // The field grows with what is typed. A one-line box clips a wrapped
  // placeholder and hides the third line of a long instruction.
  const fieldRef = React.useRef<HTMLTextAreaElement | null>(null);
  React.useEffect(() => {
    const el = fieldRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 132)}px`;
  }, [value]);

  return <div className={`chat-compose ${className}`.trim()}>
    {above}
    <div className="chat-input convo-input">
      {left}
      <textarea
        ref={(el) => {
          fieldRef.current = el;
          if (typeof inputRef === 'function') inputRef(el);
          else if (inputRef && 'current' in inputRef) (inputRef as React.MutableRefObject<HTMLTextAreaElement | null>).current = el;
        }}
        className="chat-field"
        rows={1}
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        aria-label={legend || placeholder}
        enterKeyHint={enterKeyHint}
        onFocus={onFocus}
        onBlur={onBlur}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') onSend(); }}
      />
      <button className="chat-send send" type="button" aria-label="Send" onClick={onSend}
        disabled={disabled || busy || (!value.trim() && !allowEmpty)}>→</button>
    </div>
    {foot ? <div className="chat-foot convo-foot">{foot}</div> : null}
  </div>;
}

/** The quiet status rail under the composer: a state dot plus one sentence. */
export function ChatStatus({ state = '', text, timing, right }: {
  state?: '' | 'ready' | 'working' | 'failed'; text: string; timing?: string; right?: React.ReactNode;
}) {
  return <>
    <span className={`dot ${state}`} />
    <span>{text}{timing ? ` · ${timing}` : ''}</span>
    {right ? <><span className="spacer" />{right}</> : null}
  </>;
}
