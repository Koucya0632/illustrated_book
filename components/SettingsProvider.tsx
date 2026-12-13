"use client";

import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { DEFAULT_SETTINGS, normalizeSettings, type UserSettings } from "@/lib/settings";
import { effectiveAtlasSettings, type AtlasBrowserSelection } from "@/lib/atlas-request";
import { useRouter } from "next/navigation";

interface SettingsContextValue {
  settings: UserSettings;
  // Optimistically update + persist to the account (no-op persist when logged out).
  update: (patch: Partial<UserSettings>) => void;
  loggedIn: boolean;
  atlasScope: AtlasBrowserSelection|null;
}

const SettingsContext = createContext<SettingsContextValue>({
  settings: DEFAULT_SETTINGS,
  update: () => {},
  loggedIn: false,
  atlasScope:null,
});

export function SettingsProvider({
  initial,
  loggedIn,
  atlasScope = null,
  children,
}: {
  initial: UserSettings;
  loggedIn: boolean;
  atlasScope?:AtlasBrowserSelection|null;
  children: React.ReactNode;
}) {
  const [settings, setSettings] = useState<UserSettings>(initial);
  const router = useRouter();
  useEffect(() => {
    if (!loggedIn) return;
    const local = (event: Event) => {
      if ((event as CustomEvent).detail?.phase==="finished") router.refresh();
    };
    const storage = (event: StorageEvent) => {
      if (event.key!=="tuji:atlas-scope-changed") return;
      try { if (JSON.parse(event.newValue ?? "null")?.phase==="finished") router.refresh(); } catch {}
    };
    window.addEventListener("tuji:atlas-scope-changed",local);
    window.addEventListener("storage",storage);
    return () => {
      window.removeEventListener("tuji:atlas-scope-changed",local);
      window.removeEventListener("storage",storage);
    };
  },[loggedIn,router]);

  // Sync context state when the server pushes a fresh `initial` (after a
  // router.refresh() following a settings save). Without this, useState
  // keeps the value it captured at mount, so callers of useSettings() /
  // useT() never see the new uiLang, dailyGoal, etc. until a hard reload.
  // The shallow-equality check avoids redundant re-renders when the parent
  // re-renders with the same values but a new object reference.
  useEffect(() => {
    setSettings((prev) => (settingsEqual(prev, initial) ? prev : initial));
  }, [initial]);

  const update = useCallback(
    (patch: Partial<UserSettings>) => {
      setSettings((prev) => {
        const next = normalizeSettings({ ...prev, ...patch });
        if (loggedIn) {
          fetch("/api/users/settings", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(next),
            keepalive: true,
          }).catch(() => {});
        }
        return next;
      });
    },
    [loggedIn],
  );

  return (
    <SettingsContext.Provider value={{ settings:effectiveAtlasSettings(settings,atlasScope), update, loggedIn, atlasScope }}>
      {children}
    </SettingsContext.Provider>
  );
}

export function useAtlasSelection() {
  return useContext(SettingsContext).atlasScope;
}

export function useSettings(): UserSettings {
  return useContext(SettingsContext).settings;
}

export function useSettingsActions(): Pick<SettingsContextValue, "update" | "loggedIn"> {
  const { update, loggedIn } = useContext(SettingsContext);
  return { update, loggedIn };
}

function settingsEqual(a: UserSettings, b: UserSettings): boolean {
  return (
    a.dailyGoal === b.dailyGoal &&
    a.accent === b.accent &&
    a.showZh === b.showZh &&
    a.learningDirection === b.learningDirection &&
    a.destination === b.destination &&
    a.uiLang === b.uiLang &&
    a.fontSize === b.fontSize &&
    a.studyDecks.length === b.studyDecks.length &&
    a.studyDecks.every((d, i) => d === b.studyDecks[i]) &&
    a.studyCategories.length === b.studyCategories.length &&
    a.studyCategories.every((d, i) => d === b.studyCategories[i])
  );
}
