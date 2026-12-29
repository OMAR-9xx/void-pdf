import { memo, useEffect, useRef, useState } from "react";

interface ColorPickerButtonProps {
  value: string;
  onChange: (hex: string) => void;
  ariaLabel: string;
  className: string;
  /** Optional title override; defaults to "Custom color <draft>". */
  title?: string;
}

/**
 * Isolated native color picker: drag updates only this local swatch (`draft`),
 * and the parent (plus localStorage) sees a new value only after a 120 ms settle
 * or blur, so live dragging never re-renders the document overlay.
 */
export const ColorPickerButton = memo(function ColorPickerButton({
  value,
  onChange,
  ariaLabel,
  className,
  title,
}: ColorPickerButtonProps) {
  const [draft, setDraft] = useState(value);
  const timerRef = useRef<number | null>(null);
  const pendingRef = useRef<string | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  useEffect(() => {
    setDraft(value);
  }, [value]);

  const clearTimer = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const flush = () => {
    clearTimer();
    const pending = pendingRef.current;
    pendingRef.current = null;
    if (pending !== null && pending !== value) {
      onChangeRef.current(pending);
    }
  };

  useEffect(() => clearTimer, []);

  return (
    <label
      className={className}
      style={{ backgroundColor: draft }}
      title={title ?? `Custom color ${draft}`}
    >
      <input
        type="color"
        aria-label={ariaLabel}
        value={draft}
        onChange={(event) => {
          const next = event.target.value;
          setDraft(next);
          pendingRef.current = next;
          clearTimer();
          timerRef.current = window.setTimeout(flush, 120);
        }}
        onBlur={flush}
        className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
        tabIndex={-1}
      />
    </label>
  );
});
