"use client";

import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { onPageVisible } from "@/lib/live-refresh";

interface Appearance {
  pureBlack: boolean;
  saving: boolean;
  saveFailed: boolean;
  setPureBlack: (enabled: boolean) => Promise<void>;
}

const AppearanceContext = createContext<Appearance | null>(null);

export function useAppearance() {
  return useContext(AppearanceContext);
}

const endpoint = "/api/preferences/appearance";

async function requestAppearance(options: RequestInit): Promise<boolean> {
  const response = await fetch(endpoint, { cache: "no-store", ...options });
  if (!response.ok) throw new Error("Appearance request failed");
  const data = await response.json();
  if (typeof data.pureBlack !== "boolean")
    throw new Error("Invalid appearance");
  return data.pureBlack;
}

export function AppearanceProvider({
  initialPureBlack,
  children,
}: {
  initialPureBlack: boolean;
  children: ReactNode;
}) {
  const [pureBlack, setPreference] = useState(initialPureBlack);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const refresh = useRef<AbortController | null>(null);

  useEffect(() => {
    if (saving) return;
    const unsubscribe = onPageVisible(() => {
      refresh.current?.abort();
      const controller = new AbortController();
      refresh.current = controller;
      void requestAppearance({ signal: controller.signal })
        .then((value) => {
          if (!controller.signal.aborted) setPreference(value);
        })
        .catch(() => {
          // Retain the last known preference when returning to an offline tab.
        });
    });
    return () => {
      unsubscribe();
      refresh.current?.abort();
    };
  }, [saving]);

  useEffect(() => {
    if (!pureBlack) return;
    const meta = document.querySelector<HTMLMetaElement>(
      'meta[name="theme-color"][media="(prefers-color-scheme: dark)"]',
    );
    if (!meta) return;
    const original = meta.content;
    meta.content = "#000000";
    return () => {
      meta.content = original;
    };
  }, [pureBlack]);

  async function setPureBlack(enabled: boolean) {
    if (saving || enabled === pureBlack) return;
    refresh.current?.abort();
    setSaving(true);
    setSaveFailed(false);
    setPreference(enabled);
    try {
      setPreference(
        await requestAppearance({
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ pureBlack: enabled }),
        }),
      );
    } catch {
      setPreference(pureBlack);
      setSaveFailed(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <AppearanceContext.Provider
      value={{ pureBlack, saving, saveFailed, setPureBlack }}
    >
      {children}
    </AppearanceContext.Provider>
  );
}
