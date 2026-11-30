/**
 * Appearance / theme system (Phase 12, user order 27 Nov 2026).
 *
 * Until now the app imported `lightColors` statically in ~63 files
 * and baked it into module-level StyleSheets, so the `darkColors`
 * tokens in tokens.ts were dead code. This provider is the single
 * source of truth for the resolved palette:
 *
 * - preference: 'system' | 'light' | 'dark', persisted in
 *   AsyncStorage (hs.appearance.theme.v1); 'system' follows the OS
 *   via useColorScheme and is the default.
 *
 * Components read `const { colors } = useTheme()` and build their
 * color-bearing styles from a `createStyles(colors)` factory
 * (memoized on colors). Light mode resolves to the exact same
 * lightColors values as before — pixel-identical by construction.
 *
 * The context has a light default value so a component rendered
 * outside the provider (tests, error boundary edge cases) still
 * renders the pre-Phase-12 look instead of crashing.
 *
 * Phase 13: the Phase 12 "Blur effects" switch is GONE on the
 * user's order — the glass blur on the bars is unconditional, so
 * there is no blur preference to store or read any more. (The old
 * hs.appearance.blur.v1 key is simply never read again; a value a
 * user stored during Phase 12 is inert.)
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { useColorScheme } from 'react-native';

import { creamColors, darkColors, lightColors, type ThemeColors } from './tokens';

export type ThemePreference = 'system' | 'light' | 'dark';

export const THEME_PREFERENCE_KEY = 'hs.appearance.theme.v1';

/**
 * The dual-UI mode (Phase 5, user order 29 Nov 2026): 'youtube' is
 * the classic YouTube-parity interface (light/dark palettes above);
 * 'advanced' is the warm cream next-level interface (creamColors).
 * Persisted beside the theme preference; the Settings "Advanced
 * UI" switch flips it. The cream interface carries its own palette,
 * so while it is on, the light/dark preference is dormant (it still
 * applies the moment the user switches back).
 */
export type UiMode = 'youtube' | 'advanced';

export const UI_MODE_KEY = 'hs.appearance.uimode.v1';

export interface ThemeContextValue {
  /** The resolved palette for the current preference + OS scheme. */
  colors: ThemeColors;
  /** The stored choice; 'system' means "follow the OS". */
  preference: ThemePreference;
  setPreference: (preference: ThemePreference) => void;
  /** True when the resolved palette is the dark one. */
  isDark: boolean;
  /** The dual-UI mode (Phase 5). */
  uiMode: UiMode;
  setUiMode: (mode: UiMode) => void;
  /**
   * True once the persisted theme + UI mode have been read from
   * storage (APK v2 theme-flash fix). The native splash gate waits
   * for this so the first PAINTED frame already carries the saved
   * theme instead of painting the system default and then flipping.
   */
  hydrated: boolean;
}

const defaultValue: ThemeContextValue = {
  colors: lightColors,
  preference: 'system',
  setPreference: () => undefined,
  isDark: false,
  uiMode: 'youtube',
  setUiMode: () => undefined,
  // Out-of-provider consumers (tests, the error boundary) must
  // never gate on hydration — only the real provider reports false.
  hydrated: true,
};

export const ThemeContext = createContext<ThemeContextValue>(defaultValue);

function isThemePreference(value: string | null): value is ThemePreference {
  return value === 'system' || value === 'light' || value === 'dark';
}

function isUiMode(value: string | null): value is UiMode {
  return value === 'youtube' || value === 'advanced';
}

/**
 * Synchronous first read on web (the preferencesStore / avatarStore
 * pattern): AsyncStorage on web is localStorage under the same key,
 * so the provider can START with the saved values and the first
 * painted frame is already correct. Native cannot read storage
 * synchronously — there the async load below lands while the OS
 * splash is still up (App's SplashGate waits for `hydrated`), so
 * the first painted frame is correct there too (APK v2: the app
 * used to paint the system scheme — dark on a dark-mode phone —
 * and then flip to the saved light/cream theme a beat later).
 */
function initialPreferenceFromWebStorage(): ThemePreference {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return 'system';
    const raw = window.localStorage.getItem(THEME_PREFERENCE_KEY);
    return isThemePreference(raw) ? raw : 'system';
  } catch {
    return 'system';
  }
}

function initialUiModeFromWebStorage(): UiMode {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return 'youtube';
    const raw = window.localStorage.getItem(UI_MODE_KEY);
    return isUiMode(raw) ? raw : 'youtube';
  } catch {
    return 'youtube';
  }
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const systemScheme = useColorScheme();
  const [preference, setPreferenceState] = useState<ThemePreference>(
    initialPreferenceFromWebStorage,
  );
  const [uiMode, setUiModeState] = useState<UiMode>(initialUiModeFromWebStorage);
  const [hydrated, setHydrated] = useState(false);

  // Load the persisted theme choice + dual-UI mode once (one read
  // pass, one hydration signal). On web this re-reads the same
  // values the synchronous initialisers already applied; on native
  // it is the read the splash gate waits for.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const storedTheme = await AsyncStorage.getItem(THEME_PREFERENCE_KEY);
        if (cancelled) return;
        if (isThemePreference(storedTheme)) setPreferenceState(storedTheme);
        const storedMode = await AsyncStorage.getItem(UI_MODE_KEY);
        if (cancelled) return;
        if (isUiMode(storedMode)) setUiModeState(storedMode);
      } catch {
        // Storage unavailable (web private mode etc.) — keep defaults.
      }
      if (!cancelled) setHydrated(true);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const setPreference = useCallback((next: ThemePreference) => {
    setPreferenceState(next);
    AsyncStorage.setItem(THEME_PREFERENCE_KEY, next).catch(() => undefined);
  }, []);

  const setUiMode = useCallback((next: UiMode) => {
    setUiModeState(next);
    AsyncStorage.setItem(UI_MODE_KEY, next).catch(() => undefined);
  }, []);

  const schemeDark =
    preference === 'dark' ||
    (preference === 'system' && systemScheme === 'dark');
  const advanced = uiMode === 'advanced';
  const isDark = advanced ? false : schemeDark;
  const colors = advanced ? creamColors : schemeDark ? darkColors : lightColors;

  const value = useMemo<ThemeContextValue>(
    () => ({
      colors,
      preference,
      setPreference,
      isDark,
      uiMode,
      setUiMode,
      hydrated,
    }),
    [colors, preference, setPreference, isDark, uiMode, setUiMode, hydrated],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  return useContext(ThemeContext);
}
