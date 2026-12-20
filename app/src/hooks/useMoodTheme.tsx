import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { Settings, AppThemeName } from '@/src/types';
import { readSettings, writeSettings } from '@/src/lib/storage';
import { getChakraTheme, getThemeDefinition, DEFAULT_THEME_NAME } from '@/src/lib/theme';

type AppThemeContextValue = {
  themeName: AppThemeName;
  setTheme: (theme: AppThemeName) => void;
};

// A readiness change alone should not redraw consumers of the saved value.
const ThemeReadyContext = createContext(false);
export function useThemeReady() {
  return useContext(ThemeReadyContext);
}

const AppThemeContext = createContext<AppThemeContextValue | null>(null);

export function AppThemeProvider({ children, preview = false }: { children: React.ReactNode; preview?: boolean }) {
  const [themeName, setThemeName] = useState<AppThemeName>(DEFAULT_THEME_NAME);
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    if (preview) return;
    const settings = readSettings();
    setThemeName(settings.theme);
    setHydrated(true);
  }, [preview]);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.theme = themeName;
    }
  }, [themeName]);

  const setTheme = useCallback((nextTheme: AppThemeName) => {
    setThemeName(nextTheme);
    const settings: Settings = {
      ...readSettings(),
      theme: nextTheme,
    };
    writeSettings(settings);
  }, []);

  const value = useMemo(
    () => ({ themeName, setTheme }),
    [themeName, setTheme]
  );

  return (
    <AppThemeContext.Provider value={value}>
      <ThemeReadyContext.Provider value={hydrated}>{children}</ThemeReadyContext.Provider>
    </AppThemeContext.Provider>
  );
}

export function useAppTheme() {
  const context = useContext(AppThemeContext);

  if (!context) {
    throw new Error('useAppTheme must be used within an AppThemeProvider');
  }

  const activeTheme = getChakraTheme(context.themeName);
  const activeThemeDefinition = getThemeDefinition(context.themeName);

  return {
    ...context,
    activeTheme,
    activeThemeDefinition,
  };
}

export function useMoodTheme() {
  const theme = useAppTheme();

  return {
    ...theme,
    mood: theme.themeName,
  };
}
