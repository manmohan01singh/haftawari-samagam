/**
 * Design tokens measured from the audited YouTube UI
 * (desktop + mobile audits, 26 Nov 2026). These are layout facts —
 * header height, sidebar widths, thumbnail geometry — not copied assets.
 *
 * Native-app update (26 Nov 2026): the user's own screenshots of the
 * native YouTube Android app supersede the mobile-web audit for the app.
 * Full catalogue: docs/reference/REFERENCE_UI.md. Tokens proven by those
 * screenshots live in `nativeApp` below (additive — audit tokens above
 * are unchanged and remain the PWA/desktop reference).
 */

export const layout = {
  /** Desktop + mobile top header height. */
  headerHeight: 56,
  /** Desktop sidebar, expanded. */
  sidebarExpandedWidth: 240,
  /** Desktop sidebar, collapsed ("mini guide"). */
  sidebarCollapsedWidth: 72,
  /** Desktop watch page secondary (right) column width range. */
  watchSecondaryColumnWidth: 420,
  /** Page gutter on desktop. */
  pageGutter: 24,
  /** Gap between video cards in the desktop grid. */
  gridGap: 16,
  /** Gap inside a video card (thumbnail → avatar/title row). */
  cardInnerGap: 12,
  /** Video thumbnail / player aspect ratio, 16:9. */
  thumbnailAspectRatio: 16 / 9,
  /** Channel avatar sizes. */
  avatarSm: 36,
  avatarMd: 40,
  avatarLg: 160,
  /** Mobile bottom navigation height (excluding safe-area inset). */
  bottomNavHeight: 64,
} as const;

export const radii = {
  /** Thumbnails, player, chat panel. */
  card: 12,
  /** Channel banner. */
  banner: 16,
  /** Buttons, chips, search field — fully rounded. */
  pill: 999,
  /** Duration badge on a thumbnail (Phase 9 W2: unified — duration = 4 everywhere). */
  badge: 4,
  /** LIVE badge on a thumbnail (Phase 9 W2: unified — LIVE = 6 everywhere). */
  liveBadge: 6,
  /** Category chips (ChipsRow) — ~8px, not the 12px card radius. */
  chipRadius: 8,
} as const;

export const spacing = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
  xxl: 32,
} as const;

/**
 * Roboto-style type scale (system sans on Android is Roboto;
 * web falls back to Roboto / system-ui — see fontFamily below).
 */
export const typography = {
  fontFamily: 'Roboto, System, system-ui, sans-serif',
  watchTitle: { fontSize: 20, lineHeight: 28, fontWeight: '700' as const },
  cardTitle: { fontSize: 16, lineHeight: 22, fontWeight: '600' as const },
  channelName: { fontSize: 14, lineHeight: 20, fontWeight: '400' as const },
  metadata: { fontSize: 12, lineHeight: 18, fontWeight: '400' as const },
  /** Card metadata on full-width feed cards (reference ≈13–14px; `metadata` 12 stays for compact rows). */
  metadataLg: { fontSize: 13, lineHeight: 18, fontWeight: '400' as const },
  chip: { fontSize: 14, lineHeight: 20, fontWeight: '500' as const },
  sectionTitle: { fontSize: 18, lineHeight: 24, fontWeight: '700' as const },
  body: { fontSize: 14, lineHeight: 20, fontWeight: '400' as const },
  /** Library/Profile hero name — standard UI (25) and the larger
   *  Advanced hero (28). Tokenised (deepest-audit fix): the sizes
   *  were literals in LibraryScreen, so the per-mode difference
   *  read as an accidental jump instead of a designed scale. */
  profileName: { fontSize: 25, fontWeight: '700' as const },
  profileNameAdvanced: { fontSize: 28, fontWeight: '700' as const },
} as const;

export interface ThemeColors {
  background: string;
  surface: string;
  surfaceVariant: string; // chips, description box, segmented pills (#f2f2f2-style in light)
  text: string;
  textSecondary: string;
  border: string;
  accent: string; // reserved: NOW PLAYING badge, player progress
  onAccent: string;
  subscribeBackground: string;
  subscribeText: string;
  selectedChipBackground: string;
  selectedChipText: string;
  playerBackground: string;
  /** Pale blue-grey tint behind the search channel-result block (ref-3 / §3). */
  searchTint: string;
  /** Pale pill behind the selected SecondaryTabs item (ref-1; Phase 9 W2 tokenised). */
  secondaryTabSelectedBg: string;
  /**
   * Home page ground under the feed cards (Phase 13): light keeps the
   * measured #F8F8F8 grey that separates the white cards; dark is the
   * flat #0F0F0F page (YouTube dark home has no lighter ground — the
   * cards and the page are one tone). This value was previously
   * hard-coded in HomeScreen and leaked the light grey into dark mode.
   */
  pageGround: string;
  /**
   * Translucent tone of the Home header block (header + chips) that
   * sits over the feed (Phase 13): near-white in light, near-black in
   * dark — same family as the BarBlurBackground tint. Previously
   * hard-coded white in HomeScreen, so dark mode got a white band.
   */
  headerBlockBackground: string;
  /** Error/danger text (admin status colors were hard-coded light-theme values). */
  danger: string;
  /** Pale surface behind danger text. */
  dangerSurface: string;
  /** Success/confirmation text — must stay readable on the dark page. */
  success: string;
  /** Link blue, per theme (the light-mode value is unreadable on dark). */
  linkBlue: string;
  /** Link color on the inverted undo bar (bar bg is colors.text). */
  undoLink: string;
}

export const lightColors: ThemeColors = {
  background: '#FFFFFF',
  surface: '#FFFFFF',
  surfaceVariant: '#F2F2F2',
  text: '#0F0F0F',
  textSecondary: '#606060',
  border: '#E5E5E5',
  accent: '#FF0000',
  onAccent: '#FFFFFF',
  subscribeBackground: '#0F0F0F',
  subscribeText: '#FFFFFF',
  selectedChipBackground: '#0F0F0F',
  selectedChipText: '#FFFFFF',
  playerBackground: '#000000',
  searchTint: '#E8EEF2',
  secondaryTabSelectedBg: '#F8E9EC',
  pageGround: '#F8F8F8',
  headerBlockBackground: 'rgba(255,255,255,0.88)',
  danger: '#8B0000',
  dangerSurface: '#FDECEC',
  success: '#1B5E20',
  linkBlue: '#065FD4',
  undoLink: '#8AB4F8',
};

export const darkColors: ThemeColors = {
  background: '#0F0F0F',
  surface: '#0F0F0F',
  surfaceVariant: '#272727',
  text: '#F1F1F1',
  textSecondary: '#AAAAAA',
  border: '#303030',
  accent: '#FF0000',
  onAccent: '#FFFFFF',
  subscribeBackground: '#F1F1F1',
  subscribeText: '#0F0F0F',
  selectedChipBackground: '#F1F1F1',
  selectedChipText: '#0F0F0F',
  playerBackground: '#000000',
  // Phase 13: was #1C262C — a blue-grey slab that read dirty against
  // the neutral dark page. YouTube's dark raised surface is the
  // neutral #212121; the search channel block now uses it.
  searchTint: '#212121',
  // Phase 13: was #3A2A2E — a muddy maroon-brown with no counterpart
  // in YouTube's dark scheme. The selected pill in dark is the same
  // neutral raised grey as the chips: #272727 (surfaceVariant).
  secondaryTabSelectedBg: '#272727',
  pageGround: '#0F0F0F',
  headerBlockBackground: 'rgba(15,15,15,0.88)',
  danger: '#F2B8B5',
  dangerSurface: '#3D1A1A',
  success: '#81C784',
  linkBlue: '#8AB4F8',
  undoLink: '#0B57D0',
};

/**
 * The ADVANCED UI palette (Phase 5, user order 29 Nov 2026): the
 * warm cream interface that pairs with the Settings "Advanced UI"
 * toggle. The classic interface keeps lightColors/darkColors
 * untouched (YouTube parity); this palette only takes over when
 * the user switches the Advanced UI on. Warm paper tones, deep
 * brown ink, gold-leaning link colour; the live accent stays the
 * same truthful red.
 */
export const creamColors: ThemeColors = {
  // LIGHT cream (user correction, 29 Nov 2026): the first pass was
  // "tooo creamy" — the Advanced ground is now a near-white warm
  // tint, with the cream warmth carried by the borders, chips and
  // raised surfaces instead of the whole page.
  background: '#FDFBF6',
  surface: '#FFFFFF',
  surfaceVariant: '#F5F0E4',
  text: '#2A2019',
  textSecondary: '#7C6C58',
  border: '#EAE1CE',
  accent: '#E8112D',
  onAccent: '#FFFFFF',
  subscribeBackground: '#2A2019',
  subscribeText: '#FFF8EA',
  selectedChipBackground: '#2A2019',
  selectedChipText: '#FFF8EA',
  playerBackground: '#000000',
  searchTint: '#F4EEE0',
  secondaryTabSelectedBg: '#F7EBD0',
  pageGround: '#FAF7EF',
  headerBlockBackground: 'rgba(253,251,246,0.92)',
  danger: '#93392F',
  dangerSurface: '#FAEDE5',
  success: '#2F6B33',
  linkBlue: '#8A5A13',
  undoLink: '#FFD9A3',
};

/**
 * Tokens proven by the native Android app screenshots
 * (docs/reference/REFERENCE_UI.md, screenshots 01–07). App only —
 * the PWA keeps the mobile-web values in `layout`/`radii` above.
 */
export const nativeApp = {
  /**
   * Bottom nav (CORRECTED 29 Nov 2026, deepest audit): the shipped
   * bar has 4 slots WITH text labels — Home · Shorts · Subscriptions
   * · You (avatar). Labels were turned ON by the user (28 Nov 2026,
   * readability first) and Shorts returned the same day (registry
   * channels only). The earlier record here (icon-only, no Shorts)
   * described a superseded decision and contradicted the code.
   */
  bottomNav: {
    showLabels: true,
    slotCount: 4,
    slots: ['Home', 'Shorts', 'Subscriptions', 'You'] as const,
    profileSlot: 'avatar' as const,
  },
  /** Secondary tab row under the top bar: Home / Subs / Music / Live / More. */
  secondaryTabs: {
    textSize: 16,
    selectedPalePill: true, // selected = pale pill bg; unselected = plain text
    // Phase 9 W2: token follows the measured layout — the round-2 pixel
    // pass set item horizontal padding to 12 (spacing.md); the old 16
    // disagreed with the code, so the token now records 12.
    horizontalPadding: 12,
  },
  /** Home feed card (screenshot 01). */
  feedCard: {
    thumbnailFullBleed: true, // edge-to-edge on Home
    bodyPadding: spacing.md + 4, // ≈16
    badgeInset: 8,
    liveBadgeRadius: 6,
    /** Inline engagement row inside the card body: like/comment/save/more. */
    engagementRow: { iconSize: 24, iconGap: 20, showCounts: false },
  },
  /** Inset thumbnails used by Subscriptions/Search shelves (screenshots 02–03). */
  shelfCard: {
    thumbnailInset: spacing.md + 4, // ≈16 side margins
    thumbnailRadius: radii.card, // 12
    carouselCardWidthRatio: 0.78, // next card peeks at the edge
  },
  /** Subscriptions channel rail (screenshot 02). */
  avatarRail: { avatarSize: 64, liveDotSize: 14, nameFontSize: 12 },
  /** Stacked playlist rows on the You/Library page (screenshot 04). */
  stackedPlaylist: {
    thumbnailWidthRatio: 0.4,
    stackOffset: 6, // offset layer peeking behind the thumbnail's top edge
  },
  /**
   * Watch page sheet + live chat (screenshots 05–07). Drag handle
   * corrected to ≈90×5 by direct screenshot measurement (the earlier
   * catalogue estimate of 48×4 was wrong — screenshot wins).
   */
  watchSheet: {
    topRadius: 20,
    dragHandleWidth: 90,
    dragHandleHeight: 5,
    /**
     * Comments sheet height as a fraction of screen height (user
     * order, 29 Nov 2026: "Comment page da pop up full screen te na
     * jave, hun half nalo vadd ho reha hai"): the comments popup
     * must NEVER go full screen and never exceed HALF the screen.
     * The height is fixed for the whole interaction — when the
     * keyboard opens it takes room from the LIST area, never by
     * growing or shrinking the sheet itself.
     */
    commentsHeightRatio: 0.5,
  },
  chatCard: { radius: 16, padding: spacing.md },
  chatSheet: {
    avatarSize: 36,
    badgeHeight: 20, // e.g. top-fan crown pill after a handle
    noticeRadius: radii.card, // 12
    reactionButtonSize: 56, // floating heart circle
    /**
     * Sheet heights as a fraction of screen height (round-2 ref-5):
     * default leaves the player visible above (~28% of the screen);
     * expanded is the drag-up state.
     */
    defaultHeightRatio: 0.72,
    expandedHeightRatio: 0.92,
    /** Drag distance (dp) past which a release snaps open/closed. */
    dragSnapThreshold: 90,
  },
  /** Search channel-result block (round-2 ref-3 / §3). */
  searchChannel: {
    headerHeight: 56,
    pillHeight: 48,
    avatarSize: 88,
    nameFontSize: 20,
    buttonHeight: 44,
    buttonGap: 12,
    tint: '#E8EEF2', // pale blue-grey; mirrors lightColors.searchTint
  },
} as const;

export const theme = {
  layout,
  radii,
  spacing,
  typography,
  nativeApp,
  light: lightColors,
  dark: darkColors,
  cream: creamColors,
} as const;
