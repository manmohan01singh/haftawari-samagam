/**
 * Built-in avatar registry (user order, 29 Nov 2026).
 *
 * Every avatar here was hand-picked by the user: the first two
 * were his ❤️ final picks in the Avatar Building chat, and eleven
 * more were sent by him directly the same day ("Use these avatar
 * also, am sending more"; the shipped files are his rembg-cleaned
 * transparent versions) — no avatar ships without his pick.
 * Adding or renaming an avatar is a one-line change HERE; no
 * other file should hard-code an avatar id, name or image.
 * Stored picks use these ids, so an id must never be renamed or
 * removed once shipped.
 *
 * The images are the user's selected renders with the background
 * removed (transparent PNGs), kept under assets/avatars/. The
 * ladies are tall busts framed like Navy Bana: her canvas carries
 * transparent padding (29 Nov 2026) — the user found her too
 * zoomed in the DP circle, and the first ~12% padding (SW v40)
 * still read as too zoomed on his phone, so the canvas was
 * widened again (SW v47): 369×539 with the 288×404 render
 * centred — she displays at ~78% of the original render scale
 * (~22% more breathing room, verified with a simulated disc crop
 * before shipping). All the later ladies use the identical
 * recipe (content at 288 wide on a /0.78 canvas, centred, 42%
 * headroom share) so every lady frames consistently. The men's
 * assets are square, exactly as selected.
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
    id: 'sky-blue-chunni',
    name: 'Sky Blue Chunni',
    gender: 'female',
    image: require('../../assets/avatars/sky-blue-chunni.png'),
  },
  {
    id: 'rose-glasses',
    name: 'Rose Glasses',
    gender: 'female',
    image: require('../../assets/avatars/rose-glasses.png'),
  },
  {
    id: 'yellow-floral',
    name: 'Yellow Floral',
    gender: 'female',
    image: require('../../assets/avatars/yellow-floral.png'),
  },
  {
    id: 'mint-chunni',
    name: 'Mint Chunni',
    gender: 'female',
    image: require('../../assets/avatars/mint-chunni.png'),
  },
  {
    id: 'salmon-chunni',
    name: 'Salmon Chunni',
    gender: 'female',
    image: require('../../assets/avatars/salmon-chunni.png'),
  },
  {
    id: 'lavender-floral',
    name: 'Lavender Floral',
    gender: 'female',
    image: require('../../assets/avatars/lavender-floral.png'),
  },
  {
    id: 'sage-floral',
    name: 'Sage Floral',
    gender: 'female',
    image: require('../../assets/avatars/sage-floral.png'),
  },
  {
    id: 'peach-chunni',
    name: 'Peach Chunni',
    gender: 'female',
    image: require('../../assets/avatars/peach-chunni.png'),
  },
  {
    id: 'royal-blue-dumala',
    name: 'Royal Blue Dumala',
    gender: 'male',
    image: require('../../assets/avatars/royal-blue-dumala.png'),
  },
  {
    id: 'cream-green-kurta',
    name: 'Cream Green Kurta',
    gender: 'male',
    image: require('../../assets/avatars/cream-green-kurta.png'),
  },
  {
    id: 'cream-green-scarf',
    name: 'Cream Green Scarf',
    gender: 'male',
    image: require('../../assets/avatars/cream-green-scarf.png'),
  },
  {
    id: 'lavender-khanda',
    name: 'Lavender Khanda',
    gender: 'male',
    image: require('../../assets/avatars/lavender-khanda.png'),
  },
  {
    id: 'cream-sage-scarf',
    name: 'Cream Sage Scarf',
    gender: 'male',
    image: require('../../assets/avatars/cream-sage-scarf.png'),
  },
  {
    id: 'navy-light-blue',
    name: 'Navy Light Blue',
    gender: 'male',
    image: require('../../assets/avatars/navy-light-blue.png'),
  },
  {
    id: 'lavender-dumala',
    name: 'Lavender Dumala',
    gender: 'male',
    image: require('../../assets/avatars/lavender-dumala.png'),
  },
];

export function avatarById(id: string | null | undefined): BuiltInAvatar | null {
  if (!id) return null;
  return BUILT_IN_AVATARS.find((avatar) => avatar.id === id) ?? null;
}

export function avatarsForGender(gender: AvatarGender): BuiltInAvatar[] {
  return BUILT_IN_AVATARS.filter((avatar) => avatar.gender === gender);
}
