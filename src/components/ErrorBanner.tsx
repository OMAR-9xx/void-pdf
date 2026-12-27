import { AlertCircle, X } from "lucide-react";
import { memo } from "react";

interface ErrorBannerProps {
  message: string;
  onDismiss: () => void;
}

/** Floating top-right error toast pill that never shifts the reading canvas. */
export const ErrorBanner = memo(function ErrorBanner({ message, onDismiss }: ErrorBannerProps) {
  return (
    <div
      role="alert"
      className="animate-toast-in fixed right-4 top-[76px] z-50 flex max-w-[420px] items-center gap-2.5 rounded-xl border border-danger-border bg-danger-bg px-3.5 py-2.5 text-[12.5px] text-danger-fg shadow-floating"
      style={{
        backdropFilter: "blur(var(--backdrop-blur))",
        WebkitBackdropFilter: "blur(var(--backdrop-blur))",
      }}
    >
      <AlertCircle size={15} strokeWidth={1.6} className="shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1 break-words leading-snug">{message}</span>
      <button
        type="button"
        onClick={onDismiss}
        title="Dismiss"
        aria-label="Dismiss error"
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-danger-fg transition-colors duration-150 hover:bg-danger-border/35"
      >
        <X size={13} strokeWidth={1.7} aria-hidden="true" />
      </button>
    </div>
  );
});
