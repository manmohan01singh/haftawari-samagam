/**
 * Built-in avatar registry (user order, 29 Nov 2026).
 *
 * Every avatar here was hand-picked by the user: the first two
 * were his ❤️ final picks in the Avatar Building chat, and eleven
 * more were sent by him directly the same day ("Use these avatar
 * also, am sending more"; the shipped files are his rembg-cleaned
 * transparent versions) — no avatar ships without his pick. Six
 * men he sent were later rejected by him and removed the same day;
 * a device still holding one of those ids simply resolves to "no
 * pick" (the store validates every id through avatarById).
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
 * before shipping). Her padding was later rebalanced the same day
 * on the user's word (too much air above the bana): the render
 * sits at y=28 instead of 57 — top air in the disc halved from
 * ~10.6% to ~5.2% of the disc height, scale untouched. All the
 * later ladies use the identical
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
    id: 'sky-khanda',
    name: 'Sky Khanda',
    gender: 'male',
    image: require('../../assets/avatars/sky-khanda.png'),
  },
  {
    id: 'white-sage',
    name: 'White Sage',
    gender: 'male',
    image: require('../../assets/avatars/white-sage.png'),
  },
  {
    id: 'cream-classic',
    name: 'Cream Classic',
    gender: 'male',
    image: require('../../assets/avatars/cream-classic.png'),
  },
  {
    id: 'olive-glasses',
    name: 'Olive Glasses',
    gender: 'male',
    image: require('../../assets/avatars/olive-glasses.png'),
  },
  {
    id: 'navy-challa',
    name: 'Navy Challa',
    gender: 'male',
    image: require('../../assets/avatars/navy-challa.png'),
  },
  {
    id: 'cream-rust',
    name: 'Cream Rust',
    gender: 'male',
    image: require('../../assets/avatars/cream-rust.png'),
  },
];

export function avatarById(id: string | null | undefined): BuiltInAvatar | null {
  if (!id) return null;
  return BUILT_IN_AVATARS.find((avatar) => avatar.id === id) ?? null;
}

/**
 * Admin-exclusive avatar (user order, 30 Nov 2026): 'sky-khanda'
 * is the admin's own picked avatar — it is HIS, not a public
 * option. The picker never offers it to a non-admin, and every
 * surface that resolves ANOTHER profile's pick must run it
 * through profileAvatarById with that profile's admin flag: a
 * non-admin profile that somehow carries the id (a stale device
 * pick, a row written before this rule) renders its fallback
 * (photo/initial) instead of the admin's avatar. The admin
 * himself keeps seeing and using it everywhere.
 */
export const ADMIN_ONLY_AVATAR_ID = 'sky-khanda';

export function isAdminOnlyAvatar(id: string | null | undefined): boolean {
  return id === ADMIN_ONLY_AVATAR_ID;
}

/**
 * Resolve a PROFILE's avatar pick with the admin-exclusivity
 * guard applied: the admin-only avatar resolves only for an
 * admin profile; for anyone else it reads as "no pick".
 */
export function profileAvatarById(
  id: string | null | undefined,
  isAdmin: boolean,
): BuiltInAvatar | null {
  const avatar = avatarById(id);
  if (!avatar) return null;
  if (!isAdmin && isAdminOnlyAvatar(avatar.id)) return null;
  return avatar;
}

/**
 * The same guard for the author-payload services, which carry a
 * profile's pick as a raw id next to its admin flag: returns the
 * id when it is a real registry id AND the profile may wear it,
 * null otherwise (unknown id, or the admin-only id on a
 * non-admin profile).
 */
export function profileAvatarId(
  id: string | null | undefined,
  isAdmin: boolean,
): string | null {
  return profileAvatarById(id, isAdmin)?.id ?? null;
}

export function avatarsForGender(gender: AvatarGender): BuiltInAvatar[] {
  return BUILT_IN_AVATARS.filter((avatar) => avatar.gender === gender);
}
