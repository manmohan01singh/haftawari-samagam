/**
 * Built-in avatar registry (user order, 29 Nov 2026).
 *
 * The user hand-picked exactly these two avatars for the app (both
 * were his ❤️ final picks in the Avatar Building chat) — no other
 * generated avatars ship. Adding or renaming an avatar is a
 * one-line change HERE; no other file should hard-code an avatar
 * id, name or image.
 *
 * The images are the user's selected renders with the background
 * removed (transparent PNGs, downscaled to 288px wide), kept under
 * assets/avatars/. The Navy Bana canvas carries transparent
 * padding (29 Nov 2026): the user found her too zoomed in the DP
 * circle, and the first ~12% padding (SW v40) still read as too
 * zoomed on his phone, so the canvas was widened again the same
 * day (SW v47): 369×539 with the 288×404 render centred — she now
 * displays at ~78% of the original render scale (~22% more
 * breathing room, verified with a simulated disc crop before
 * shipping). The render pixels are untouched, and the man's
 * asset is exactly as selected.
 */
import type { ImageSource } from 'expo-image';

export type AvatarGender = 'female' | 'male';

export interface BuiltInAvatar {
  /** Stable id — this is what gets persisted as the user's choice. */
  id: string;
  /** Display name shown under the avatar in the picker. */
  name: string;
  gender: AvatarGender;
  image: ImageSource;
}

export const BUILT_IN_AVATARS: BuiltInAvatar[] = [
  {
    id: 'navy-bana',
    name: 'Navy Bana',
    gender: 'female',
    image: require('../../assets/avatars/navy-bana.png'),
  },
  {
    id: 'royal-blue-dumala',
    name: 'Royal Blue Dumala',
    gender: 'male',
    image: require('../../assets/avatars/royal-blue-dumala.png'),
  },
];

export function avatarById(id: string | null | undefined): BuiltInAvatar | null {
  if (!id) return null;
  return BUILT_IN_AVATARS.find((avatar) => avatar.id === id) ?? null;
}

export function avatarsForGender(gender: AvatarGender): BuiltInAvatar[] {
  return BUILT_IN_AVATARS.filter((avatar) => avatar.gender === gender);
}
