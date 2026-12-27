import { memo } from "react";
import type { AppSettings, DefaultZoomPref } from "../state/settings";
import type { ThemeMode } from "../state/types";
import { ModalShell } from "./ModalShell";

interface SettingsModalProps {
  theme: ThemeMode;
  settings: AppSettings;
  onChangeTheme: (theme: ThemeMode) => void;
  onChangeSettings: (next: AppSettings) => void;
  onClose: () => void;
}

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

export const SettingsModal = memo(function SettingsModal({
  theme,
  settings,
  onChangeTheme,
  onChangeSettings,
  onClose,
}: SettingsModalProps) {
  return (
    <ModalShell
      id="settings-modal-title"
      title="Settings"
      maxWidthClass="max-w-[360px]"
      onClose={onClose}
    >
      <div className="divide-y divide-border-subtle rounded-lg border border-border-subtle bg-chrome">
        {/* Appearance */}
        <div className="flex items-center justify-between gap-3 px-3 py-2.5">
          <span className="shrink-0 text-[12.5px] text-primary">Appearance</span>
          <div
            role="radiogroup"
            aria-label="Appearance"
            className="inline-flex shrink-0 items-center rounded-md border border-border-subtle bg-canvas p-0.5"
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
                    active
                      ? "bg-raised text-primary"
                      : "text-muted hover:text-secondary",
                  ].join(" ")}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Default Zoom */}
        <div className="flex items-center justify-between gap-3 px-3 py-2.5">
          <label htmlFor="settings-default-zoom" className="text-[12.5px] text-primary">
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

        {/* Sidebar on Open */}
        <div className="flex items-center justify-between gap-3 px-3 py-2.5">
          <span id="settings-sidebar-label" className="text-[12.5px] text-primary">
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
      </div>

      <div className="mt-3 flex justify-end">
        <button
          type="button"
          onClick={onClose}
          className="h-7 rounded-md border border-border-control bg-raised px-3 text-[12px] font-medium text-primary transition-colors duration-150 hover:bg-hover active:bg-pressed"
        >
          Done
        </button>
      </div>
    </ModalShell>
  );
});
