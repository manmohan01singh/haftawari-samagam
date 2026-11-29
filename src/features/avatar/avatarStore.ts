import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';
import { avatarById } from '../../config/avatars';

/**
 * The user's chosen built-in avatar (user order, 29 Nov 2026).
 *
 * Device-local by design: the profiles table's avatar_url is the
 * member's REAL photo (synced from Google sign-in) and a built-in
 * cartoon pick must never overwrite it, so the choice lives here —
 * persisted in AsyncStorage under hs.profile.avatar.v1, following
 * the same pattern as the appearance keys (hs.appearance.*) and the
 * preferences store. Only the avatar id is stored; the registry in
 * src/config/avatars.ts owns the names and images, so a renamed or
 * replaced avatar needs no migration of this value (an id that no
 * longer exists simply resolves to "no built-in avatar").
 */
export const AVATAR_STORAGE_KEY = 'hs.profile.avatar.v1';

interface AvatarState {
  /** Registry id of the chosen avatar, or null for none chosen. */
  avatarId: string | null;
  hydrated: boolean;
  setAvatarId: (id: string | null) => void;
  hydrate: () => Promise<void>;
}

/**
 * Synchronous first read on web (same fix as the preferences
 * store): AsyncStorage on web is localStorage under the same key,
 * so the store can start with the saved choice instead of flashing
 * the initial-letter avatar on every cold load.
 */
function initialFromWebStorage(): string | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const raw = window.localStorage.getItem(AVATAR_STORAGE_KEY);
    return avatarById(raw) ? raw : null;
  } catch {
    return null;
  }
}

export const useAvatarStore = create<AvatarState>((set, get) => ({
  avatarId: initialFromWebStorage(),
  hydrated: false,
  setAvatarId: (id) => {
    const next = avatarById(id) ? id : null;
    set({ avatarId: next });
    if (next) {
      void AsyncStorage.setItem(AVATAR_STORAGE_KEY, next).catch(() => undefined);
    } else {
      void AsyncStorage.removeItem(AVATAR_STORAGE_KEY).catch(() => undefined);
    }
  },
  hydrate: async () => {
    if (get().hydrated) return;
    try {
      const raw = await AsyncStorage.getItem(AVATAR_STORAGE_KEY);
      if (raw && avatarById(raw)) set({ avatarId: raw });
    } catch {
      // Unreadable storage: no built-in avatar, the photo/initial stands.
    }
    set({ hydrated: true });
  },
}));

// Hydrate once at startup (idempotent; consumers render the
// photo/initial until it lands, exactly like the theme load).
void useAvatarStore.getState().hydrate();
