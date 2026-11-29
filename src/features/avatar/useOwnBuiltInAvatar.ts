import type { ImageSource } from 'expo-image';
import { avatarById } from '../../config/avatars';
import { useAvatarStore } from './avatarStore';

/**
 * The current device's chosen built-in avatar as an image source,
 * or null when none is picked (user order, 29 Nov 2026).
 *
 * Surfaces that render the SIGNED-IN USER'S OWN identity outside
 * the Profile (comment rows, chat rows, composers) read this hook
 * and pass the result to ChatAvatar's builtInSource — for their
 * OWN rows only. Other members' rows never receive it: their
 * avatar data does not exist in the payloads, and their rendering
 * (photo when knowable, coloured initial otherwise) is unchanged.
 */
export function useOwnBuiltInAvatarSource(): ImageSource | null {
  const avatarId = useAvatarStore((s) => s.avatarId);
  return avatarById(avatarId)?.image ?? null;
}
