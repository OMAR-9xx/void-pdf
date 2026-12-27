import {
  Contrast,
  FileText,
  FolderOpen,
  Minus,
  Moon,
  PanelLeft,
  Plus,
  Square,
  Sun,
  X,
} from "lucide-react";
import { memo } from "react";
import { useWindowControls } from "../hooks/useWindowControls";
import type { DocumentTab, ThemeMode } from "../state/types";

interface UnifiedTopBarProps {
  tabs: DocumentTab[];
  activeDocId: number | null;
  sidebarOpen: boolean;
  theme: ThemeMode;
  onToggleSidebar: () => void;
  onSelectTab: (docId: number) => void;
  onCloseTab: (docId: number) => void;
  onOpenFile: () => void;
  onCycleTheme: () => void;
}

export const UnifiedTopBar = memo(function UnifiedTopBar({
  tabs,
  activeDocId,
  sidebarOpen,
  theme,
  onToggleSidebar,
  onSelectTab,
  onCloseTab,
  onOpenFile,
  onCycleTheme,
}: UnifiedTopBarProps) {
  const { maximized, minimize, toggleMaximize, close } = useWindowControls();
  const hasTabs = tabs.length > 0;

  const themeIcon =
    theme === "dark" ? (
      <Sun size={15} strokeWidth={1.5} aria-hidden="true" />
    ) : theme === "light" ? (
      <Moon size={15} strokeWidth={1.5} aria-hidden="true" />
    ) : (
      <Contrast size={15} strokeWidth={1.5} aria-hidden="true" />
    );

  return (
    <header
      data-tauri-drag-region
      onDoubleClick={(event) => {
        if (event.target === event.currentTarget) {
          toggleMaximize();
        }
      }}
      className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border-subtle bg-chrome pl-2 pr-0 select-none"
    >
      {/* Left: Sidebar toggle + subtle non-interactive mark when empty */}
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={onToggleSidebar}
          disabled={!hasTabs}
          title={sidebarOpen ? "Hide thumbnails" : "Show thumbnails"}
          aria-label={sidebarOpen ? "Hide thumbnails" : "Show thumbnails"}
          aria-pressed={hasTabs && sidebarOpen}
          className={[
            "flex h-7 w-7 items-center justify-center rounded-lg transition-colors duration-150 disabled:opacity-35",
            hasTabs && sidebarOpen
              ? "bg-accent-soft text-accent"
              : "text-secondary hover:bg-hover hover:text-primary active:bg-pressed",
          ].join(" ")}
        >
          <PanelLeft size={15} strokeWidth={1.5} aria-hidden="true" />
        </button>

        {!hasTabs && (
          <div className="pointer-events-none flex items-center gap-2 pl-1 text-[13px] font-medium tracking-tight text-secondary select-none">
            <span className="flex h-5 w-5 items-center justify-center rounded-md bg-accent-soft text-accent">
              <FileText size={12} strokeWidth={1.7} aria-hidden="true" />
            </span>
            <span>Void PDF</span>
          </div>
        )}
      </div>

      {/* Center: Arc-inspired compact pill tab strip (empty track remains draggable) */}
      <div
        data-tauri-drag-region
        onDoubleClick={(event) => {
          if (event.target === event.currentTarget) {
            toggleMaximize();
          }
        }}
        className="flex min-w-0 flex-1 items-center gap-1 self-stretch py-1.5"
      >
        {hasTabs && (
          <div
            role="tablist"
            aria-label="Open documents"
            data-tauri-drag-region
            onDoubleClick={(event) => {
              if (event.target === event.currentTarget) {
                toggleMaximize();
              }
            }}
            className="no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
          >
            {tabs.map((tab) => {
              const isActive = tab.docId === activeDocId;
              return (
                <div
                  key={tab.docId}
                  role="tab"
                  aria-selected={isActive}
                  title={tab.path}
                  onClick={() => onSelectTab(tab.docId)}
                  onAuxClick={(event) => {
                    if (event.button === 1) {
                      event.preventDefault();
                      onCloseTab(tab.docId);
                    }
                  }}
                  className={[
                    "group relative flex h-7 min-w-[104px] max-w-[200px] shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 text-[12.5px] transition-[background-color,border-color,color] duration-150 ease-studio",
                    isActive
                      ? "border-border-control bg-raised text-primary"
                      : "border-transparent bg-transparent text-secondary hover:bg-hover hover:text-primary",
                  ].join(" ")}
                >
                  <FileText
                    size={12.5}
                    strokeWidth={1.5}
                    className={
                      isActive ? "pointer-events-none shrink-0 text-accent" : "pointer-events-none shrink-0 text-muted"
                    }
                    aria-hidden="true"
                  />
                  <span className="pointer-events-none min-w-0 flex-1 truncate select-none">
                    {tab.title}
                  </span>
                  {tab.isDirty && (
                    <span
                      data-testid="tab-dirty-dot"
                      aria-label="Unsaved changes"
                      title="Unsaved changes"
                      className="pointer-events-none h-1.5 w-1.5 shrink-0 rounded-full bg-dirty-dot"
                    />
                  )}
                  <button
                    type="button"
                    aria-label={`Close ${tab.title}`}
                    title="Close tab (Ctrl+W)"
                    onClick={(event) => {
                      event.stopPropagation();
                      onCloseTab(tab.docId);
                    }}
                    className={[
                      "flex h-4 w-4 shrink-0 items-center justify-center rounded-sm transition-[opacity,background-color,color] duration-150 hover:bg-pressed hover:text-primary",
                      isActive
                        ? "text-secondary opacity-100"
                        : "text-muted opacity-0 group-hover:opacity-100 focus:opacity-100",
                    ].join(" ")}
                  >
                    <X size={11} strokeWidth={1.7} aria-hidden="true" />
                  </button>
                </div>
              );
            })}

            <button
              type="button"
              onClick={onOpenFile}
              title="Open PDF in new tab (Ctrl+O)"
              aria-label="Open PDF in new tab"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-muted transition-colors duration-150 hover:bg-hover hover:text-primary active:bg-pressed"
            >
              <Plus size={14} strokeWidth={1.6} aria-hidden="true" />
            </button>

            <div
              data-tauri-drag-region
              onDoubleClick={toggleMaximize}
              className="min-w-4 flex-1 self-stretch"
            />
          </div>
        )}
      </div>

      {/* Right: Utility icons + thin divider + custom Windows window controls */}
      <div className="flex shrink-0 items-center self-stretch">
        <div className="flex items-center gap-0.5 pr-1.5">
          {!hasTabs && (
            <button
              type="button"
              onClick={onOpenFile}
              title="Open PDF (Ctrl+O)"
              aria-label="Open PDF"
              className="flex h-7 w-7 items-center justify-center rounded-lg text-secondary transition-colors duration-150 hover:bg-hover hover:text-primary active:bg-pressed"
            >
              <FolderOpen size={15} strokeWidth={1.5} aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            onClick={onCycleTheme}
            title={`Theme: ${theme} (F5 to cycle)`}
            aria-label={`Switch theme (current: ${theme})`}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-secondary transition-colors duration-150 hover:bg-hover hover:text-primary active:bg-pressed"
          >
            {themeIcon}
          </button>
        </div>

        <span aria-hidden="true" className="h-4 w-px bg-border-subtle" />

        <div className="flex h-full items-stretch pl-0.5">
          <WindowControlButton label="Minimize" onClick={minimize}>
            <Minus size={14} strokeWidth={1.5} aria-hidden="true" />
          </WindowControlButton>
          <WindowControlButton
            label={maximized ? "Restore" : "Maximize"}
            onClick={toggleMaximize}
          >
            {maximized ? (
              <RestoreIcon />
            ) : (
              <Square size={10.5} strokeWidth={1.6} aria-hidden="true" />
            )}
          </WindowControlButton>
          <WindowControlButton label="Close" danger onClick={close}>
            <X size={14} strokeWidth={1.5} aria-hidden="true" />
          </WindowControlButton>
        </div>
      </div>
    </header>
  );
});

interface WindowControlButtonProps {
  label: string;
  danger?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}

function WindowControlButton({ label, danger, onClick, children }: WindowControlButtonProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      className={[
        "flex h-full w-11 items-center justify-center text-secondary transition-colors duration-150",
        danger
          ? "hover:bg-danger-solid hover:text-danger-solid-fg"
          : "hover:bg-hover hover:text-primary active:bg-pressed",
      ].join(" ")}
    >
      {children}
    </button>
  );
}

function RestoreIcon() {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 11 11"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.2"
      aria-hidden="true"
    >
      <rect x="1" y="3" width="6.5" height="6.5" rx="0.8" />
      <path d="M3.5 3V1.7a.7.7 0 0 1 .7-.7H9.3a.7.7 0 0 1 .7.7v5.1a.7.7 0 0 1-.7.7H7.5" />
    </svg>
  );
}
