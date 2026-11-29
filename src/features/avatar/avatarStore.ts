import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';
import { avatarById } from '../../config/avatars';

/**
 * The user's chosen built-in avatar (user order, 29 Nov 2026).
 *
 * This store is the device's render cache for the pick — persisted
 * in AsyncStorage under hs.profile.avatar.v1, following the same
 * pattern as the appearance keys (hs.appearance.*) and the
 * preferences store. Only the avatar id is stored; the registry in
 * src/config/avatars.ts owns the names and images, so a renamed or
 * replaced avatar needs no migration of this value (an id that no
 * longer exists simply resolves to "no built-in avatar").
 *
 * DESIGN OVERRIDE (user order, later on 29 Nov 2026): the pick
 * originally lived ONLY here so it could never touch the profile —
 * the user then explicitly ordered that other members must SEE the
 * pick, which a device-local value can never do. The pick now also
 * persists server-side in `profiles.avatar_id` (migration 0009 — a
 * dedicated column; avatar_url still holds ONLY the member's real
 * Google photo and is never overwritten by a pick). avatarProfileSync
 * keeps this store and the profile row in step; every surface keeps
 * reading this store exactly as before.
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
