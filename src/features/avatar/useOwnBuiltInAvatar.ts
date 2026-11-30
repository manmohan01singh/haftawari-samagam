import type { ImageSource } from 'expo-image';
import { isAdminOnlyAvatar, avatarById } from '../../config/avatars';
import { useAvatarStore } from './avatarStore';
import { useAuth } from '../auth';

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
 *
 * Admin-exclusivity guard (user order, 30 Nov 2026): the device
 * pick is shared across accounts on one device — if the admin's
 * pick ('sky-khanda') is on file but the signed-in user is NOT
 * the admin, it is not theirs to wear: the hook reads as "no
 * pick" and their own photo/initial renders instead.
 */
export function useOwnBuiltInAvatarSource(): ImageSource | null {
  const avatarId = useAvatarStore((s) => s.avatarId);
  const { isAdmin } = useAuth();
  if (isAdminOnlyAvatar(avatarId) && !isAdmin) return null;
  return avatarById(avatarId)?.image ?? null;
}
