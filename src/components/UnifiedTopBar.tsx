import {
  ChevronRight,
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
import { memo, useEffect, useRef, useState } from "react";
import appLogo from "../assets/logo.png";
import { useWindowControls } from "../hooks/useWindowControls";
import type { AppSettings, DefaultZoomPref } from "../state/settings";
import type { ThemeMode } from "../state/types";
import { InlineSearchControl } from "./InlineSearchControl";

/** Identity fields of a tab — the only ones the top bar renders. */
export interface TabBarTab {
  docId: number;
  path: string;
  title: string;
  isDirty: boolean;
}

type MenuKey = "file" | "edit" | "tools" | "settings" | "help";
type DropdownMenuKey = Exclude<MenuKey, "settings">;

const THEME_OPTIONS: { value: ThemeMode; label: string }[] = [
  { value: "dark", label: "Dark" },
  { value: "light", label: "Light" },
  { value: "high-contrast", label: "High Contrast" },
];

const ZOOM_OPTIONS: { value: DefaultZoomPref; label: string }[] = [
  { value: "fitWidth", label: "Fit Width" },
  { value: "fitPage", label: "Fit Page" },
  { value: "100%", label: "100%" },
];

interface MenuItemDef {
  label: string;
  shortcut?: string;
  disabled?: boolean;
  dividerBefore?: boolean;
  onSelect: () => void;
}

interface UnifiedTopBarProps {
  tabs: TabBarTab[];
  activeDocId: number | null;
  sidebarOpen: boolean;
  theme: ThemeMode;
  editMode: boolean;
  canUndo: boolean;
  canRedo: boolean;
  searchQuery: string;
  searchCaseSensitive: boolean;
  searchMatchCount: number;
  searchActiveIndex: number;
  searchFocusSeq: number;
  onToggleSidebar: () => void;
  onSelectTab: (docId: number) => void;
  onCloseTab: (docId: number) => void;
  onOpenFile: () => void;
  recentFiles: string[];
  onOpenRecentFile: (path: string) => void;
  onClearRecentFiles: () => void;
  onExportPng: () => void;
  onPrint: () => void;
  onSave: () => void;
  onSaveAs: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onFind: () => void;
  onToggleEditMode: () => void;
  onToolAction: (action: "split" | "merge" | "deletePage") => void;
  onRecognizeText: () => void;
  settings: AppSettings;
  onChangeTheme: (theme: ThemeMode) => void;
  onChangeSettings: (next: AppSettings) => void;
  onOpenShortcuts: () => void;
  onOpenReportBug: () => void;
  onOpenAbout: () => void;
  onChangeSearchQuery: (next: string) => void;
  onToggleSearchCase: () => void;
  onStepSearchMatch: (delta: 1 | -1) => void;
  onClearSearch: () => void;
  onCycleTheme: () => void;
}

export const UnifiedTopBar = memo(function UnifiedTopBar({
  tabs,
  activeDocId,
  sidebarOpen,
  theme,
  editMode,
  canUndo,
  canRedo,
  searchQuery,
  searchCaseSensitive,
  searchMatchCount,
  searchActiveIndex,
  searchFocusSeq,
  onToggleSidebar,
  onSelectTab,
  onCloseTab,
  onOpenFile,
  recentFiles,
  onOpenRecentFile,
  onClearRecentFiles,
  onExportPng,
  onPrint,
  onSave,
  onSaveAs,
  onUndo,
  onRedo,
  onFind,
  onToggleEditMode,
  onToolAction,
  onRecognizeText,
  settings,
  onChangeTheme,
  onChangeSettings,
  onOpenShortcuts,
  onOpenReportBug,
  onOpenAbout,
  onChangeSearchQuery,
  onToggleSearchCase,
  onStepSearchMatch,
  onClearSearch,
  onCycleTheme,
}: UnifiedTopBarProps) {
  const { maximized, minimize, toggleMaximize, close } = useWindowControls();
  const [openMenu, setOpenMenu] = useState<MenuKey | null>(null);
  const [recentOpen, setRecentOpen] = useState(false);
  const menuBarRef = useRef<HTMLDivElement | null>(null);
  const hasTabs = tabs.length > 0;
  const hasActiveDoc = activeDocId !== null;

  useEffect(() => {
    if (!openMenu) {
      setRecentOpen(false);
      return;
    }
    const onPointerDown = (event: PointerEvent) => {
      if (!menuBarRef.current?.contains(event.target as Node)) {
        setOpenMenu(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpenMenu(null);
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [openMenu]);

  // Close menus whenever switching tabs or closing the active document.
  useEffect(() => {
    setOpenMenu(null);
    setRecentOpen(false);
  }, [activeDocId]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as { tagName?: unknown; isContentEditable?: unknown } | null;
      const tag = typeof target?.tagName === "string" ? target.tagName.toUpperCase() : "";
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target?.isContentEditable === true) {
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key === ",") {
        event.preventDefault();
        setOpenMenu((current) => (current === "settings" ? null : "settings"));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const menus: Record<DropdownMenuKey, MenuItemDef[]> = {
    file: [
      { label: "Open PDF…", shortcut: "Ctrl+O", onSelect: onOpenFile },
      { label: "Save", shortcut: "Ctrl+S", disabled: !hasActiveDoc, onSelect: onSave },
      { label: "Save As…", shortcut: "Ctrl+Shift+S", disabled: !hasActiveDoc, onSelect: onSaveAs },
      {
        label: "Export Page as PNG…",
        disabled: !hasActiveDoc,
        dividerBefore: true,
        onSelect: onExportPng,
      },
      {
        label: "Print…",
        shortcut: "Ctrl+P",
        disabled: !hasActiveDoc,
        onSelect: onPrint,
      },
      {
        label: "Close Tab",
        shortcut: "Ctrl+W",
        disabled: !hasActiveDoc,
        dividerBefore: true,
        onSelect: () => {
          if (activeDocId !== null) onCloseTab(activeDocId);
        },
      },
    ],
    edit: [
      { label: "Undo", shortcut: "Ctrl+Z", disabled: !hasActiveDoc || !canUndo, onSelect: onUndo },
      { label: "Redo", shortcut: "Ctrl+Y", disabled: !hasActiveDoc || !canRedo, onSelect: onRedo },
      {
        label: "Find",
        shortcut: "Ctrl+F",
        disabled: !hasActiveDoc,
        dividerBefore: true,
        onSelect: onFind,
      },
      {
        label: editMode ? "Exit Edit Mode" : "Toggle Edit Mode",
        shortcut: "Ctrl+E",
        disabled: !hasActiveDoc,
        onSelect: onToggleEditMode,
      },
    ],
    tools: [
      {
        label: "Split / Extract Pages…",
        disabled: !hasActiveDoc,
        onSelect: () => onToolAction("split"),
      },
      { label: "Merge PDFs…", onSelect: () => onToolAction("merge") },
      {
        label: "Recognize Text (OCR)…",
        disabled: !hasActiveDoc,
        dividerBefore: true,
        onSelect: onRecognizeText,
      },
      {
        label: "Delete Current Page",
        disabled: !hasActiveDoc,
        dividerBefore: true,
        onSelect: () => onToolAction("deletePage"),
      },
    ],
    help: [
      { label: "Keyboard Shortcuts…", onSelect: onOpenShortcuts },
      { label: "Report a Bug…", onSelect: onOpenReportBug },
      { label: "About Void PDF", dividerBefore: true, onSelect: onOpenAbout },
    ],
  };

  const themeIcon =
    theme === "dark" ? (
      <Sun size={14.5} strokeWidth={1.5} aria-hidden="true" />
    ) : theme === "light" ? (
      <Moon size={14.5} strokeWidth={1.5} aria-hidden="true" />
    ) : (
      <Contrast size={14.5} strokeWidth={1.5} aria-hidden="true" />
    );

  const renderDropdownTrigger = (key: MenuKey, label: string) => {
    const isOpen = openMenu === key;
    return (
      <div key={key} className="relative shrink-0">
        <button
          type="button"
          aria-haspopup="menu"
          aria-expanded={isOpen}
          onClick={() => setOpenMenu(isOpen ? null : key)}
          onPointerEnter={() => {
            if (openMenu && openMenu !== key) setOpenMenu(key);
          }}
          className={[
            "flex h-6 shrink-0 items-center rounded-md px-2 text-[12px] whitespace-nowrap transition-colors duration-150",
            isOpen
              ? "bg-hover text-primary"
              : "text-secondary hover:bg-hover hover:text-primary active:bg-pressed",
          ].join(" ")}
        >
          {label}
        </button>

        {isOpen && key === "settings" && (
          <div
            role="dialog"
            aria-label="Settings"
            className="glass-surface-strong animate-menu-rise absolute left-0 top-full z-50 mt-1 w-[270px] rounded-xl border border-border-glass p-3 shadow-menu"
          >
            <div className="flex flex-col gap-3">
              <div className="flex flex-col gap-1.5">
                <span className="text-[12px] text-primary">Appearance</span>
                <div
                  role="radiogroup"
                  aria-label="Appearance"
                  className="inline-flex items-center self-start rounded-md border border-border-subtle bg-canvas p-0.5"
                >
                  {THEME_OPTIONS.map((opt) => {
                    const active = theme === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        onClick={() => onChangeTheme(opt.value)}
                        className={[
                          "h-[22px] rounded-[5px] px-2 text-[11.5px] font-medium whitespace-nowrap transition-colors duration-150",
                          active ? "bg-raised text-primary" : "text-muted hover:text-secondary",
                        ].join(" ")}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex items-center justify-between gap-3">
                <label htmlFor="settings-default-zoom" className="text-[12px] text-primary">
                  Default Zoom
                </label>
                <select
                  id="settings-default-zoom"
                  value={settings.defaultZoom}
                  onChange={(event) =>
                    onChangeSettings({
                      ...settings,
                      defaultZoom: event.target.value as DefaultZoomPref,
                    })
                  }
                  className="h-[26px] rounded-md border border-border-control bg-raised px-2 text-[12px] text-primary outline-none focus:border-border-control"
                >
                  {ZOOM_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex items-center justify-between gap-3">
                <span id="settings-sidebar-label" className="text-[12px] text-primary">
                  Sidebar on Open
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={settings.showThumbnailsOnOpen}
                  aria-labelledby="settings-sidebar-label"
                  onClick={() =>
                    onChangeSettings({
                      ...settings,
                      showThumbnailsOnOpen: !settings.showThumbnailsOnOpen,
                    })
                  }
                  className={[
                    "relative flex h-[18px] w-8 shrink-0 items-center rounded-full border transition-colors duration-150",
                    settings.showThumbnailsOnOpen
                      ? "border-accent bg-accent"
                      : "border-border-control bg-hover",
                  ].join(" ")}
                >
                  <span
                    className={[
                      "h-3.5 w-3.5 rounded-full bg-page transition-transform duration-150",
                      settings.showThumbnailsOnOpen ? "translate-x-[15px]" : "translate-x-px",
                    ].join(" ")}
                  />
                </button>
              </div>

              <div className="flex items-center justify-between gap-3">
                <span id="settings-restore-label" className="text-[12px] text-primary">
                  Restore Previous Tabs on Launch
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={settings.restoreSession}
                  aria-labelledby="settings-restore-label"
                  onClick={() =>
                    onChangeSettings({
                      ...settings,
                      restoreSession: !settings.restoreSession,
                    })
                  }
                  className={[
                    "relative flex h-[18px] w-8 shrink-0 items-center rounded-full border transition-colors duration-150",
                    settings.restoreSession
                      ? "border-accent bg-accent"
                      : "border-border-control bg-hover",
                  ].join(" ")}
                >
                  <span
                    className={[
                      "h-3.5 w-3.5 rounded-full bg-page transition-transform duration-150",
                      settings.restoreSession ? "translate-x-[15px]" : "translate-x-px",
                    ].join(" ")}
                  />
                </button>
              </div>
            </div>
          </div>
        )}

        {isOpen && key !== "settings" && (
          <div
            role="menu"
            aria-label={`${label} menu`}
            className="glass-surface-strong animate-menu-rise absolute left-0 top-full z-50 mt-1 min-w-[216px] rounded-xl border border-border-glass p-1 shadow-menu"
          >
            {menus[key].map((item, itemIdx) => (
              <div key={item.label}>
                {item.dividerBefore && <div className="my-1 h-px bg-border-subtle" />}
                <button
                  type="button"
                  role="menuitem"
                  disabled={item.disabled}
                  onClick={() => {
                    setOpenMenu(null);
                    setRecentOpen(false);
                    item.onSelect();
                  }}
                  className="flex h-7 w-full items-center justify-between gap-4 rounded-lg px-2.5 text-left text-[12px] text-primary transition-colors duration-150 hover:bg-hover active:bg-pressed disabled:text-muted disabled:opacity-45 disabled:hover:bg-transparent"
                >
                  <span className="whitespace-nowrap">{item.label}</span>
                  {item.shortcut && (
                    <span className="shrink-0 font-mono text-[10.5px] whitespace-nowrap text-muted">
                      {item.shortcut}
                    </span>
                  )}
                </button>
                {key === "file" && itemIdx === 0 && (
                  <div
                    className="relative"
                    onPointerEnter={() => setRecentOpen(true)}
                    onPointerLeave={() => setRecentOpen(false)}
                  >
                    <button
                      type="button"
                      role="menuitem"
                      aria-haspopup="menu"
                      aria-expanded={recentOpen}
                      onClick={() => setRecentOpen(true)}
                      className="flex h-7 w-full items-center justify-between gap-4 rounded-lg px-2.5 text-left text-[12px] text-primary transition-colors duration-150 hover:bg-hover active:bg-pressed"
                    >
                      <span className="whitespace-nowrap">Recent Files</span>
                      <ChevronRight size={12} strokeWidth={1.6} className="text-muted" aria-hidden="true" />
                    </button>
                    {recentOpen && (
                      <div
                        role="menu"
                        aria-label="Recent Files submenu"
                        className="glass-surface-strong animate-menu-rise absolute left-full top-0 z-50 ml-1 w-[240px] rounded-xl border border-border-glass p-1 shadow-menu"
                      >
                        {recentFiles.length === 0 ? (
                          <div className="px-2.5 py-2 text-[11.5px] text-muted">
                            No recent files
                          </div>
                        ) : (
                          <>
                            {recentFiles.map((filePath) => {
                              const parts = filePath.split(/[\\/]/);
                              const name = parts[parts.length - 1] || filePath;
                              const parent = parts.slice(0, -1).join("\\");
                              return (
                                <button
                                  key={filePath}
                                  type="button"
                                  role="menuitem"
                                  title={filePath}
                                  onClick={() => {
                                    setOpenMenu(null);
                                    setRecentOpen(false);
                                    onOpenRecentFile(filePath);
                                  }}
                                  className="flex w-full flex-col rounded-lg px-2.5 py-1 text-left transition-colors duration-150 hover:bg-hover active:bg-pressed"
                                >
                                  <span className="truncate text-[12px] text-primary">{name}</span>
                                  {parent && (
                                    <span className="truncate font-mono text-[10px] text-muted">
                                      {parent}
                                    </span>
                                  )}
                                </button>
                              );
                            })}
                            <div className="my-1 h-px bg-border-subtle" />
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => {
                                setOpenMenu(null);
                                setRecentOpen(false);
                                onClearRecentFiles();
                              }}
                              className="flex h-7 w-full items-center rounded-lg px-2.5 text-left text-[12px] text-secondary transition-colors duration-150 hover:bg-hover hover:text-primary"
                            >
                              Clear Recent
                            </button>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    );
  };

  return (
    <header className="flex shrink-0 flex-col border-b border-border-subtle bg-chrome select-none">
      {/* Row 1: Slim 28px menu bar + draggable empty track + custom Windows controls */}
      <div
        ref={menuBarRef}
        data-tauri-drag-region
        onDoubleClick={(event) => {
          if (event.target === event.currentTarget) toggleMaximize();
        }}
        className="flex h-7 shrink-0 items-center justify-between border-b border-border-subtle/70 pl-1.5 pr-0"
      >
        <nav aria-label="Application menu" className="flex shrink-0 items-center gap-0.5">
          {renderDropdownTrigger("file", "File")}
          {renderDropdownTrigger("edit", "Edit")}
          {renderDropdownTrigger("tools", "Tools")}
          {renderDropdownTrigger("settings", "Settings")}
          {renderDropdownTrigger("help", "Help")}
        </nav>

        <div
          data-tauri-drag-region
          onDoubleClick={toggleMaximize}
          className="min-w-2 flex-1 self-stretch"
        />

        <div className="flex h-full shrink-0 items-stretch">
          <WindowControlButton label="Minimize" onClick={minimize}>
            <Minus size={13} strokeWidth={1.5} aria-hidden="true" />
          </WindowControlButton>
          <WindowControlButton
            label={maximized ? "Restore" : "Maximize"}
            onClick={toggleMaximize}
          >
            {maximized ? (
              <RestoreIcon />
            ) : (
              <Square size={10} strokeWidth={1.6} aria-hidden="true" />
            )}
          </WindowControlButton>
          <WindowControlButton label="Close" danger onClick={close}>
            <X size={13} strokeWidth={1.5} aria-hidden="true" />
          </WindowControlButton>
        </div>
      </div>

      {/* Row 2: Sidebar toggle + compact pill tab strip + inline search + theme toggle */}
      <div
        data-tauri-drag-region
        onDoubleClick={(event) => {
          if (event.target === event.currentTarget) toggleMaximize();
        }}
        className="flex h-10 shrink-0 items-center justify-between gap-2 px-2"
      >
        {/* Left: Sidebar toggle + subtle mark when empty */}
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
              <img
                src={appLogo}
                alt=""
                aria-hidden="true"
                draggable={false}
                className="h-5 w-5 shrink-0 object-contain"
              />
              <span>Void PDF</span>
            </div>
          )}
        </div>

        {/* Center: Arc-inspired compact pill tab strip */}
        <div
          data-tauri-drag-region
          onDoubleClick={(event) => {
            if (event.target === event.currentTarget) toggleMaximize();
          }}
          className="flex min-w-0 flex-1 items-center gap-1 self-stretch py-1.5"
        >
          {hasTabs && (
            <div
              role="tablist"
              aria-label="Open documents"
              data-tauri-drag-region
              onDoubleClick={(event) => {
                if (event.target === event.currentTarget) toggleMaximize();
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
                      "group relative flex h-7 min-w-[96px] max-w-[200px] shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 text-[12.5px] transition-[background-color,border-color,color] duration-150 ease-studio",
                      isActive
                        ? "border-border-control bg-raised text-primary"
                        : "border-transparent bg-transparent text-secondary hover:bg-hover hover:text-primary",
                    ].join(" ")}
                  >
                    <FileText
                      size={12.5}
                      strokeWidth={1.5}
                      className={
                        isActive
                          ? "pointer-events-none shrink-0 text-accent"
                          : "pointer-events-none shrink-0 text-muted"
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
                className="min-w-2 flex-1 self-stretch"
              />
            </div>
          )}
        </div>

        {/* Right: Compact inline search (when doc open) + open (when empty) + theme toggle */}
        <div className="flex shrink-0 items-center gap-1">
          {hasActiveDoc ? (
            <InlineSearchControl
              query={searchQuery}
              caseSensitive={searchCaseSensitive}
              matchCount={searchMatchCount}
              activeMatchIndex={searchActiveIndex}
              focusSeq={searchFocusSeq}
              onChangeQuery={onChangeSearchQuery}
              onToggleCaseSensitive={onToggleSearchCase}
              onStepMatch={onStepSearchMatch}
              onClear={onClearSearch}
            />
          ) : (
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
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-secondary transition-colors duration-150 hover:bg-hover hover:text-primary active:bg-pressed"
          >
            {themeIcon}
          </button>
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
        "flex h-full w-10 items-center justify-center text-secondary transition-colors duration-150",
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
      width="10"
      height="10"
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
