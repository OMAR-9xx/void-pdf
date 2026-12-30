import { Check, Copy, ExternalLink, Github } from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import appLogo from "../assets/logo.png";
import { isTauriRuntime } from "../hooks/usePdfCommands";
import type { ThemeMode } from "../state/types";
import { ModalShell } from "./ModalShell";
import { version as APP_VERSION } from "../../package.json";
const REPO_ISSUES_URL = "https://github.com/OMAR-9xx/void-pdf/issues/new";

const SHORTCUT_LIST: { keys: string; label: string }[] = [
  { keys: "Ctrl+O", label: "Open PDF" },
  { keys: "Ctrl+S", label: "Save" },
  { keys: "Ctrl+Shift+S", label: "Save As" },
  { keys: "Ctrl+W", label: "Close Tab" },
  { keys: "Ctrl+P", label: "Print" },
  { keys: "Ctrl+Tab", label: "Next Tab" },
  { keys: "Ctrl+F", label: "Find" },
  { keys: "Ctrl+E", label: "Edit Mode" },
  { keys: "Ctrl+Z / Y", label: "Undo / Redo" },
  { keys: "Ctrl+0 / ±", label: "Zoom" },
  { keys: "PgUp / PgDn", label: "Turn Page" },
  { keys: "F5", label: "Cycle Theme" },
  { keys: "Esc", label: "Dismiss" },
];

export const ShortcutsModal = memo(function ShortcutsModal({ onClose }: { onClose: () => void }) {
  return (
    <ModalShell id="shortcuts-modal-title" title="Keyboard Shortcuts" size="sm" onClose={onClose}>
      <div className="max-h-[60vh] divide-y divide-border-subtle overflow-y-auto quiet-scroll">
        {SHORTCUT_LIST.map(({ keys, label }) => (
          <div key={keys} className="flex items-center justify-between gap-3 py-1.5 text-[12px]">
            <span className="text-secondary">{label}</span>
            <kbd className="shrink-0 rounded border border-keycap-border bg-keycap-bg px-1.5 py-0.5 font-mono text-[11px] text-primary">
              {keys}
            </kbd>
          </div>
        ))}
      </div>
    </ModalShell>
  );
});

interface ReportBugModalProps {
  theme: ThemeMode;
  onClose: () => void;
}

function buildDiagnostics(theme: ThemeMode): string {
  const runtime = isTauriRuntime() ? "Tauri Desktop (WebView2)" : "Web Browser Preview";
  const platform =
    typeof navigator !== "undefined" ? navigator.platform || "unknown" : "unknown";
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "unknown";
  const viewport =
    typeof window !== "undefined" ? `${window.innerWidth}x${window.innerHeight}` : "unknown";
  return [
    `App: Void PDF v${APP_VERSION}`,
    `Runtime: ${runtime}`,
    `Platform: ${platform}`,
    `Theme: ${theme}`,
    `Viewport: ${viewport}`,
    `User-Agent: ${ua}`,
  ].join("\n");
}

export const ReportBugModal = memo(function ReportBugModal({
  theme,
  onClose,
}: ReportBugModalProps) {
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);
  const diagnostics = useMemo(() => buildDiagnostics(theme), [theme]);
  const issueUrl = `${REPO_ISSUES_URL}?title=${encodeURIComponent("[Bug] ")}&body=${encodeURIComponent(
    `### What happened?\n\n### Steps to reproduce\n1. \n\n### Diagnostics\n\`\`\`\n${diagnostics}\n\`\`\`\n`,
  )}`;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(diagnostics);
      setCopied(true);
    } catch {
      const textarea = document.createElement("textarea");
      textarea.value = diagnostics;
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand("copy");
      document.body.removeChild(textarea);
      setCopied(true);
    }
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopied(false), 2000);
  };

  return (
    <ModalShell
      id="report-bug-modal-title"
      title="Report a Bug"
      maxWidthClass="max-w-[360px]"
      onClose={onClose}
    >
      <pre className="max-h-36 overflow-auto rounded-lg border border-border-subtle bg-chrome p-2.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-all text-secondary select-text">
        {diagnostics}
      </pre>
      <div className="mt-3 flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="flex h-7 items-center gap-1.5 rounded-md border border-border-control bg-raised px-2.5 text-[12px] font-medium text-primary transition-colors duration-150 hover:bg-hover active:bg-pressed"
        >
          {copied ? (
            <Check size={12.5} strokeWidth={1.7} aria-hidden="true" />
          ) : (
            <Copy size={12.5} strokeWidth={1.5} aria-hidden="true" />
          )}
          <span>{copied ? "Copied" : "Copy Diagnostics"}</span>
        </button>
        <a
          href={issueUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="flex h-7 items-center gap-1.5 rounded-md bg-accent px-3 text-[12px] font-medium text-accent-fg transition-colors duration-150 hover:bg-accent-hover"
        >
          <span>Open GitHub Issue</span>
          <ExternalLink size={12} strokeWidth={1.6} aria-hidden="true" />
        </a>
      </div>
    </ModalShell>
  );
});

export const AboutModal = memo(function AboutModal({ onClose }: { onClose: () => void }) {
  return (
    <ModalShell id="about-modal-title" size="xs" onClose={onClose}>
      <div className="flex flex-col items-center px-2 pb-2 pt-1 text-center">
        <img
          src={appLogo}
          alt="Void PDF logo"
          draggable={false}
          className="mb-3 h-14 w-14 object-contain"
        />
        <h2 id="about-modal-title" className="text-[14px] font-medium text-primary">
          Void PDF
        </h2>
        <p className="mt-0.5 font-mono text-[11px] text-muted tabular-nums">
          Version {APP_VERSION}
        </p>
        <p className="mt-3 text-[11px] text-muted">
          Tauri 2 · React · Rust · PDFium · lopdf
        </p>
        <a
          href="https://github.com/OMAR-9xx"
          target="_blank"
          rel="noopener noreferrer"
          className="mt-2.5 inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[11px] text-secondary transition-colors duration-150 hover:bg-hover hover:text-primary"
        >
          <Github size={12} strokeWidth={1.6} aria-hidden="true" />
          <span>github.com/OMAR-9xx</span>
        </a>
      </div>
    </ModalShell>
  );
});
