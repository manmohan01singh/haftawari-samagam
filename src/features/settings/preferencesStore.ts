import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';

/**
 * Device preferences (blueprint round 2, fault 35): Settings used
 * to offer a theme picker and two Clear buttons and nothing that
 * changed how the app BEHAVES. This store holds real preferences,
 * persisted on the device. Every preference here must be wired to
 * actual behaviour — a toggle that changes nothing is worse than
 * no toggle.
 *
 * - autoplay: whether a recording starts playing on its own when
 *   opened (Watch / mini player) and whether Shorts autostart.
 *   Default ON (the behaviour the app shipped with). Sessions are
 *   NOT governed by it: a Samagam Session is a synced group
 *   playback and always starts at its offset.
 * - videoScale: how the HOSTED player fits a recording into its
 *   16:9 stage. 'fit' (default) shows the WHOLE frame (contain);
 *   'fill' zooms to cover the stage and crops the edges. The
 *   official YouTube embed keeps its own frame — YouTube offers
 *   embedders no crop control — so this governs hosted playback
 *   only (player-system fix, 30 Nov 2026: the PWA read as zoomed
 *   and the user asked for this choice in Settings).
 * - ambientHome: the Home feed's ambient background (SW v135,
 *   user spec 3 Dec 2026): each Home card's section carries a
 *   soft pastel tint extracted from that card's own thumbnail.
 *   Default OFF — the tint renders only when the user turns it
 *   on, and only in a light theme (the gate lives in
 *   features/home/ambient/useAmbientTint).
 */
const STORAGE_KEY = 'haftawari.preferences.v1';

export type VideoScale = 'fit' | 'fill';

interface PreferencesState {
  autoplay: boolean;
  /**
   * Default playback speed for HOSTED recordings (the sangat's own
   * hosted player supports real rate control; the official YouTube
   * embed's speed stays in its own settings, and live sessions
   * lock the rate to stay in sync — neither is governed by this).
   */
  hostedSpeed: number;
  /** Hosted-player frame fit: 'fit' = whole video, 'fill' = zoomed. */
  videoScale: VideoScale;
  /** Home ambient background tint (SW v135). Default OFF. */
  ambientHome: boolean;
  hydrated: boolean;
  setAutoplay: (value: boolean) => void;
  setHostedSpeed: (value: number) => void;
  setVideoScale: (value: VideoScale) => void;
  setAmbientHome: (value: boolean) => void;
  hydrate: () => Promise<void>;
}

interface PersistedPreferences {
  autoplay: boolean;
  hostedSpeed: number;
  videoScale: VideoScale;
  ambientHome: boolean;
}

function persist(state: PersistedPreferences): void {
  void AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(state)).catch(() => undefined);
}

function parseVideoScale(value: unknown): VideoScale {
  return value === 'fill' ? 'fill' : 'fit';
}

/**
 * Synchronous first read on web (fix round 5, B1): AsyncStorage on
 * web is localStorage under the same key, so the store can be
 * created with the SAVED values instead of the defaults. Before
 * this, a player mounted in the first moments after launch read
 * the default (autoplay ON) into its embed URL even when the user
 * had saved OFF — the toggle looked ignored. Native keeps the
 * async hydrate below; players there mount-capture the flag.
 */
function initialFromWebStorage(): PersistedPreferences {
  const fallback: PersistedPreferences = {
    autoplay: true,
    hostedSpeed: 1,
    videoScale: 'fit',
    ambientHome: false,
  };
  try {
    if (typeof window === 'undefined' || !window.localStorage) return fallback;
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as {
      autoplay?: unknown;
      hostedSpeed?: unknown;
      videoScale?: unknown;
      ambientHome?: unknown;
    };
    return {
      autoplay: typeof parsed.autoplay === 'boolean' ? parsed.autoplay : fallback.autoplay,
      hostedSpeed:
        typeof parsed.hostedSpeed === 'number' && parsed.hostedSpeed >= 0.25 && parsed.hostedSpeed <= 3
          ? parsed.hostedSpeed
          : fallback.hostedSpeed,
      videoScale: parseVideoScale(parsed.videoScale),
      ambientHome: typeof parsed.ambientHome === 'boolean' ? parsed.ambientHome : fallback.ambientHome,
    };
  } catch {
    return fallback;
  }
}

const initial = initialFromWebStorage();

export const usePreferencesStore = create<PreferencesState>((set, get) => ({
  autoplay: initial.autoplay,
  hostedSpeed: initial.hostedSpeed,
  videoScale: initial.videoScale,
  ambientHome: initial.ambientHome,
  hydrated: false,
  setAutoplay: (value) => {
    set({ autoplay: value });
    persist({
      autoplay: value,
      hostedSpeed: get().hostedSpeed,
      videoScale: get().videoScale,
      ambientHome: get().ambientHome,
    });
  },
  setHostedSpeed: (value) => {
    set({ hostedSpeed: value });
    persist({
      autoplay: get().autoplay,
      hostedSpeed: value,
      videoScale: get().videoScale,
      ambientHome: get().ambientHome,
    });
  },
  setVideoScale: (value) => {
    set({ videoScale: value });
    persist({
      autoplay: get().autoplay,
      hostedSpeed: get().hostedSpeed,
      videoScale: value,
      ambientHome: get().ambientHome,
    });
  },
  setAmbientHome: (value) => {
    set({ ambientHome: value });
    persist({
      autoplay: get().autoplay,
      hostedSpeed: get().hostedSpeed,
      videoScale: get().videoScale,
      ambientHome: value,
    });
  },
  hydrate: async () => {
    if (get().hydrated) return;
    try {
      const raw = await AsyncStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as {
          autoplay?: unknown;
          hostedSpeed?: unknown;
          videoScale?: unknown;
          ambientHome?: unknown;
        };
        if (typeof parsed.autoplay === 'boolean') set({ autoplay: parsed.autoplay });
        if (typeof parsed.hostedSpeed === 'number' && parsed.hostedSpeed >= 0.25 && parsed.hostedSpeed <= 3) {
          set({ hostedSpeed: parsed.hostedSpeed });
        }
        if (parsed.videoScale === 'fit' || parsed.videoScale === 'fill') {
          set({ videoScale: parsed.videoScale });
        }
        if (typeof parsed.ambientHome === 'boolean') set({ ambientHome: parsed.ambientHome });
      }
    } catch {
      // Unreadable storage: the defaults stand.
    }
    set({ hydrated: true });
  },
}));

// Hydrate once at startup (idempotent; consumers read the default
// until it lands, which for a boolean preference is harmless).
void usePreferencesStore.getState().hydrate();
