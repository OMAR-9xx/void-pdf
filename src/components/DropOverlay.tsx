import { FileUp } from "lucide-react";
import { memo } from "react";

interface DropOverlayProps {
  visible: boolean;
}

export const DropOverlay = memo(function DropOverlay({ visible }: DropOverlayProps) {
  if (!visible) return null;

  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed inset-x-0 bottom-0 top-10 z-50 flex items-center justify-center p-4"
      style={{
        backgroundColor: "var(--scrim-drop)",
        backdropFilter: "blur(var(--backdrop-blur))",
        WebkitBackdropFilter: "blur(var(--backdrop-blur))",
      }}
    >
      <div className="animate-menu-rise flex h-full w-full flex-col items-center justify-center gap-3 rounded-2xl border-2 border-dashed border-accent/70">
        <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-accent-soft text-accent">
          <FileUp size={26} strokeWidth={1.5} aria-hidden="true" />
        </div>
        <p className="text-[16px] font-medium tracking-tight text-primary">
          Drop PDF to open in new tab
        </p>
        <p className="text-[12.5px] text-secondary">
          Multiple files open side by side
        </p>
      </div>
    </div>
  );
});
