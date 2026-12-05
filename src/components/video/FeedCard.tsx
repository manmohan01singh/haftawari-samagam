import React, { memo, useCallback, useMemo } from 'react';
import { Pressable, StyleSheet, Text, View, useWindowDimensions, type LayoutChangeEvent } from 'react-native';
import { Image } from 'expo-image';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { layout, nativeApp, radii, spacing, typography, useTheme, type ThemeColors } from '../../theme';
import { useAspectHeight } from '../../lib/useAspectHeight';
import { formatDuration } from './VideoCard';
import { ICON_HIT_SLOP } from '../../lib/touch';
import type { CardVideoData } from './cardData';
import { ThumbnailImage } from './ThumbnailImage';
import { isAdminPresenter } from '../../features/channel/presenter';
import { avatarById } from '../../config/avatars';
import { AdminAvatarRing } from '../common/AdminAvatarRing';
import { LiveWatchingMetaText } from '../../features/presence/WatchingCount';
import { CardActionSheet, type CardMenuAction } from '../common/CardActionSheet';
import { IkOnkarMark } from '../layout/IkOnkarMark';
import {
  useAmbientEnabled,
  useAmbientField,
  useAmbientTint,
} from '../../features/home/ambient/useAmbientTint';
import { AmbientBackdrop } from '../../features/home/ambient/AmbientBackdrop';
import {
  AMBIENT_BLEED_BOTTOM_PX,
  AMBIENT_BLEED_SIDE_PX,
  AMBIENT_BLEED_TOP_PX,
} from '../../features/home/ambient/ambientMath';

interface FeedCardProps {
  data: CardVideoData;
  onPress?: () => void;
  /** Bookmark state + action (real saved_videos backend; archive rows only). */
  saved?: boolean;
  onToggleSave?: () => void;
  onShare?: () => void;
  /**
   * `feed` (default) = Home card per screenshot 01: full-bleed
   * thumbnail, FLAT white body (Phase 9 W2 / audit D4 — no shadow, no
   * rounded corners; cards separated by 16px of page ground), title
   * full-width ABOVE the avatar row, and the engagement row
   * right-aligned on the avatar row. QA issue 48 guardrail: only REAL
   * actions are rendered — Save shows only with a real saved_videos
   * handler, Share only with a real share handler, ••• only with real
   * menu actions (Phase 9 W2 / audit §7: no fallback to opening the
   * recording). Like/comment have no backend in this app and are NOT
   * rendered as dead icons; they are flagged in the QA report instead.
   * `upNext` = compact horizontal row (QA issue 57): small 16:9 thumb
   * at left, title + channel/meta at right, ⋮ at the far right.
   */
  variant?: 'feed' | 'upNext';
  /** Tapping the channel avatar (QA 32) — real channel destination only. */
  onChannelPress?: () => void;
  /** Real actions for the ⋮ kebab menu (QA 31/32). When provided, the
   * engagement-row kebab opens a CardActionSheet with these actions
   * instead of falling back to opening the recording. */
  menuActions?: CardMenuAction[];
  /**
   * The local viewer's userId when signed in, forwarded to a live
   * session card's presence OBSERVER (never tracked — it only lets a
   * later real join of the same session reuse the observer's
   * channel). See features/presence/useWatchingCount.
   */
  presenceKeyHint?: string | null;
  /**
   * Ambient homepage background (SW v135, user spec 3 Dec 2026;
   * true-glow architecture SW v142; lightened radial-dissolve
   * rebuild SW v144): Home passes this on its feed cards. When
   * the Settings toggle is ON and the theme is light, the card
   * carries a soft blurred GLOW of its own thumbnail around
   * the whole card (behind the thumbnail and the title/channel
   * area; the thumbnail image itself is never touched). Off /
   * dark mode / any other screen renders exactly as before.
   * Feed variant only.
   */
  ambient?: boolean;
}

/**
 * Home-feed card, geometry from the native-app reference
 * (docs/reference/REFERENCE_UI.md §1, screenshot 01).
 *
 * Engagement row: only actions with a real handler are rendered
 * (Phase 9 W2). Bookmark uses the real saved_videos handler, Share the
 * real share handler, ••• a real CardActionSheet menu — an action with
 * no handler is omitted, never wired to open the recording. No count
 * is ever shown or invented.
 */
export const FeedCard = memo(function FeedCard({
  data,
  onPress,
  saved,
  onToggleSave,
  onShare,
  variant = 'feed',
  onChannelPress,
  menuActions,
  presenceKeyHint,
  ambient = false,
}: FeedCardProps) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const isLive = data.broadcastState === 'live';
  const isUpNext = variant === 'upNext';
  // Ambient (SW v135; glow SW v142; field SW v152): the gate
  // is the Settings toggle + light theme. The glow's source
  // is the thumbnail's colour FIELD; the extracted tint is
  // its fallback colour. With the gate off the card below
  // renders byte-identically to SW v134.
  const ambientTint = useAmbientTint(ambient && !isUpNext ? data.thumbnailUrl : null);
  // SW v152: the colour FIELD is the glow's source now (the
  // tint survives as the fallback colour + diagnostics).
  const ambientField = useAmbientField(ambient && !isUpNext ? data.thumbnailUrl : null);
  const ambientEnabled = useAmbientEnabled();
  // The card's own measured width decides the glow's side
  // bleed: a full-bleed phone card (card width == window width)
  // bleeds only vertically — side bleed there would paint past
  // the screen edge — while a grid card (desktop/TV columns,
  // the centred wide session card) also bleeds into its side
  // gutters. Measured on the card itself, so every list context
  // (feed, sessions grid, search) gets the right geometry.
  const { width: windowWidth } = useWindowDimensions();
  const [cardWidth, setCardWidth] = React.useState(0);
  const onCardLayout = useCallback((e: LayoutChangeEvent) => {
    const w = e.nativeEvent.layout.width;
    if (w > 0) setCardWidth((prev) => (Math.abs(prev - w) < 1 ? prev : w));
  }, []);
  const glowLive = ambientEnabled && ambient && !isUpNext && !!data.thumbnailUrl;
  // SW v152 "feed cinematics" geometry: the glow box is the
  // THUMBNAIL's box grown by the bleeds only — 26 px above,
  // 14 px below, and (on grids) 20 px into the side gutters.
  // A full-bleed phone card's thumbnail already touches the
  // screen edges, so its field runs off-screen horizontally
  // (side bleed 0); a grid card bleeds into its gutters.
  const glowSideBleed =
    glowLive && cardWidth > 0 && cardWidth < windowWidth - 1 ? AMBIENT_BLEED_SIDE_PX : 0;
  // TV fix (SW v104): measured explicit heights for the thumbnail
  // boxes — aspectRatio alone is ignored by old TV Chromium, which
  // collapsed every card thumbnail on the TV Home feed.
  const thumbAspect = useAspectHeight();
  // The thumbnail's height for the SW v152 bleed geometry:
  // the measured aspect height once layout lands, the
  // aspect-ratio estimate from the card width before it.
  const glowThumbHeight =
    thumbAspect.height ?? (cardWidth > 0 ? cardWidth / layout.thumbnailAspectRatio : 0);
  const upNextAspect = useAspectHeight();
  const [menuOpen, setMenuOpen] = React.useState(false);
  const hasMenu = !!menuActions && menuActions.length > 0;

  const thumbnail = (
    <View style={styles.thumbnailWrap} onLayout={thumbAspect.onLayout}>
      {/* Placeholder behind the image (fix round 6, R5-5): while a
          thumbnail loads (or fails) the card shows the ੴ mark on
          the surface instead of a dead grey rectangle. */}
      <View style={styles.thumbnailPlaceholder} pointerEvents="none">
        <IkOnkarMark size={44} bare />
      </View>
      {data.thumbnailUrl ? (
        <ThumbnailImage
          recyclingKey={data.key}
          uri={data.thumbnailUrl}
          fallbackUri={data.thumbnailFallbackUrl}
          hqVideoId={data.hqVideoId}
          style={[styles.thumbnail, thumbAspect.heightStyle]}
          contentFit="cover"
          cachePolicy="memory-disk"
          transition={200}
          pointerEvents="none"
        />
      ) : (
        <View style={[styles.thumbnail, styles.thumbnailEmpty, thumbAspect.heightStyle]}>
          <Image
            source={require('../../../assets/icon.png')}
            style={styles.thumbnailFallbackMark}
            contentFit="contain"
          />
        </View>
      )}
      {isLive ? (
        <View style={styles.liveBadge} pointerEvents="none">
          <MaterialIcons name="sensors" size={14} color="#FFFFFF" />
          <Text style={styles.liveText}>LIVE</Text>
        </View>
      ) : data.nowPlayingSession ? (
        <View style={styles.liveBadge} pointerEvents="none">
          <Text style={styles.liveText}>NOW PLAYING</Text>
        </View>
      ) : data.upcomingSession ? (
        <View style={styles.upcomingBadge} pointerEvents="none">
          <MaterialIcons name="schedule" size={13} color="#FFFFFF" />
          <Text style={styles.liveText}>UPCOMING</Text>
        </View>
      ) : data.durationSeconds != null && data.durationSeconds > 0 ? (
        <View style={styles.durationBadge} pointerEvents="none">
          <Text style={styles.durationText}>{formatDuration(data.durationSeconds)}</Text>
        </View>
      ) : null}
    </View>
  );
  const avatarBuiltIn = avatarById(data.channelAvatarBuiltInId);
  // The avatar at a given render size — an admin-presented card
  // renders it inside the admin ring (below) at the ring's inner
  // size, a channel card at the full 40.
  const renderAvatar = (avatarSize: number) => {
    const sizeStyle = { width: avatarSize, height: avatarSize, borderRadius: avatarSize / 2 };
    return avatarBuiltIn ? (
      // Presenter's built-in pick (item E): transparent busts sit
      // on the surface-variant disc, framed from the top — the
      // UserAvatar built-in treatment.
      <View style={[sizeStyle, styles.avatarBuiltInDisc]}>
        <Image
          source={avatarBuiltIn.image}
          style={sizeStyle}
          contentFit="cover"
          contentPosition="top"
        />
      </View>
    ) : data.channelAvatarUrl ? (
      <Image
        source={{ uri: data.channelAvatarUrl }}
        style={sizeStyle}
        contentFit="cover"
        cachePolicy="memory-disk"
      />
    ) : (
      <View style={[sizeStyle, styles.avatarFallback]}>
        <Text style={styles.avatarInitial}>{data.channelLine.replace('@', '').charAt(0).toUpperCase()}</Text>
      </View>
    );
  };
  // Admin presenter (user order, 30 Nov 2026): the card's avatar
  // is the ADMIN's DP (his pick, his photo, or the fallback
  // initial), so it wears the red-and-white AdminAvatarRing. A
  // channel's own logo never does.
  const avatar = isAdminPresenter(data.channelId) ? (
    <AdminAvatarRing size={40}>{(inner) => renderAvatar(inner)}</AdminAvatarRing>
  ) : (
    renderAvatar(40)
  );
  if (isUpNext) {
    // QA issue 57: Up Next is a COMPACT HORIZONTAL row — small 16:9
    // thumbnail at left (~40% width, radius 8, duration/LIVE chip on
    // it), title + channel/meta lines at right, ⋮ at the far right.
    // (QA issue 61: titles use explicit tail ellipsis.)
    return (
      <>
      <Pressable
        onPress={onPress}
        style={({ pressed }) => [styles.upNextCard, pressed && styles.cardPressed]}
        accessibilityRole="button"
      >
        <View style={styles.upNextThumbWrap} onLayout={upNextAspect.onLayout}>
          {data.thumbnailUrl ? (
            <ThumbnailImage
              uri={data.thumbnailUrl}
              fallbackUri={data.thumbnailFallbackUrl}
              hqVideoId={data.hqVideoId}
              style={[styles.upNextThumb, upNextAspect.heightStyle]}
              contentFit="cover"
              cachePolicy="memory-disk"
              transition={150}
            />
          ) : (
            <View style={[styles.upNextThumb, styles.thumbnailEmpty, upNextAspect.heightStyle]}>
              <Image
                source={require('../../../assets/icon.png')}
                style={styles.upNextFallbackMark}
                contentFit="contain"
              />
            </View>
          )}
          {isLive ? (
            <View style={[styles.upNextBadge, styles.upNextLiveBadge]}>
              <Text style={styles.liveText}>LIVE</Text>
            </View>
          ) : data.durationSeconds != null && data.durationSeconds > 0 ? (
            <View style={styles.upNextBadge}>
              <Text style={styles.durationText}>{formatDuration(data.durationSeconds)}</Text>
            </View>
          ) : null}
        </View>
        <View style={styles.lines}>
          <Text style={styles.upNextTitle} numberOfLines={2} ellipsizeMode="tail">
            {data.title}
          </Text>
          {/* Channel line and meta as SEPARATE single-line texts:
              joined into one 2-line Text, a long handle
              (@bhaigursharansinghjiofficial) wrapped MID-WORD onto
              the second line instead of ellipsizing (mobile sweep,
              27 Nov 2026). One line each → tail ellipsis works. */}
          {data.channelLine ? (
            <Text style={styles.upNextMeta} numberOfLines={1} ellipsizeMode="tail">
              {data.channelLine}
            </Text>
          ) : null}
          {data.metaLine ? (
            <Text style={styles.upNextMetaSub} numberOfLines={1} ellipsizeMode="tail">
              {data.metaLine}
            </Text>
          ) : null}
        </View>
        {hasMenu ? (
          <Pressable
            onPress={() => setMenuOpen(true)}
            accessibilityLabel={`Video options for ${data.title.length > 60 ? `${data.title.slice(0, 57)}…` : data.title}`}
            accessibilityRole="button"
            style={styles.moreButton}
          >
            <MaterialIcons name="more-vert" size={20} color={colors.text} />
          </Pressable>
        ) : null}
      </Pressable>
      {hasMenu ? (
        <CardActionSheet visible={menuOpen} onClose={() => setMenuOpen(false)} actions={menuActions} />
      ) : null}
      </>
    );
  }

  // The card body's content (title + channel/meta row),
  // shared verbatim by the plain body and the SW v152 split
  // body — one source, so the two forms can never drift.
  const bodyInner = (
    <>
        <Text style={styles.title} numberOfLines={2} ellipsizeMode="tail">
          {data.title}
        </Text>
        <View style={styles.row}>
          {onChannelPress ? (
            <Pressable
              onPress={onChannelPress}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={`Open channel ${data.channelLine}`}
            >
              {avatar}
            </Pressable>
          ) : (
            avatar
          )}
          <View style={styles.lines}>
            <Text style={styles.handle} numberOfLines={1} ellipsizeMode="tail">
              {data.channelLine}
            </Text>
            {data.nowPlayingSession && data.sessionId ? (
              // A live Samagam session card shows the REAL watching
              // count (user, 29 Nov 2026: the count must be on the
              // card, not only inside the session) — observed, never
              // joined, so the card itself is never counted. Until
              // the first sync it renders the card's plain meta line
              // in the same slot, so the layout never jumps.
              <LiveWatchingMetaText
                sessionId={data.sessionId}
                presenceKeyHint={presenceKeyHint}
                startedAtMs={data.sessionStartAtMs ?? null}
                fallback={data.metaLine}
                style={styles.meta}
              />
            ) : data.metaLine ? (
              <Text style={styles.meta} numberOfLines={1} ellipsizeMode="tail">
                {data.metaLine}
              </Text>
            ) : null}
            {/* Second meta line (SW v112, steer #26): a
                completed-session card's recording views, labelled
                as the recording's own YouTube views and kept apart
                from the session's "N joined" in metaLine. */}
            {data.subMetaLine ? (
              <Text style={styles.meta} numberOfLines={1} ellipsizeMode="tail">
                {data.subMetaLine}
              </Text>
            ) : null}
          </View>
          {/* Engagement row (QA 48/69, Phase 9 W2): right-aligned,
              inside the card body, 24px icons with even spacing, no
              counts — and only real actions: each icon renders ONLY
              when its handler exists (audit §7 fallback fix). */}
          <View style={styles.engagement}>
            {onToggleSave ? (
              <Pressable
                onPress={onToggleSave}
                hitSlop={ICON_HIT_SLOP}
                accessibilityLabel={saved ? 'Remove from saved' : 'Save'}
                accessibilityState={{ selected: !!saved }}
                accessibilityRole="button"
              >
                <MaterialIcons name={saved ? 'bookmark' : 'bookmark-border'} size={24} color={colors.text} />
              </Pressable>
            ) : null}
            {onShare ? (
              <Pressable
                onPress={onShare}
                hitSlop={ICON_HIT_SLOP}
                accessibilityLabel="Share"
                accessibilityRole="button"
              >
                <MaterialIcons name="share" size={24} color={colors.text} />
              </Pressable>
            ) : null}
            {hasMenu ? (
              <Pressable
                onPress={() => setMenuOpen(true)}
                hitSlop={ICON_HIT_SLOP}
                accessibilityLabel={`Video options for ${data.title.length > 60 ? `${data.title.slice(0, 57)}…` : data.title}`}
                accessibilityRole="button"
              >
                <MaterialIcons name="more-horiz" size={24} color={colors.text} />
              </Pressable>
            ) : null}
          </View>
        </View>
    </>
  );

  return (
    <>
    <Pressable
      onPress={onPress}
      onLayout={onCardLayout}
      style={({ pressed }) => [styles.card, pressed && styles.cardPressed]}
      accessibilityRole="button"
    >
      {glowLive && glowThumbHeight > 0 ? (
        <View
          pointerEvents="none"
          style={[
            styles.ambientGlowBox,
            {
              // SW v152: the box hugs the thumbnail with the
              // bleeds only — 26 px above it, 14 px below its
              // bottom edge, the gutter bleed on grids. It
              // never reaches a text box: above, it dissolves
              // inside the previous card's bottom padding;
              // below, inside this body's top padding strip.
              top: -AMBIENT_BLEED_TOP_PX,
              height: glowThumbHeight + AMBIENT_BLEED_TOP_PX + AMBIENT_BLEED_BOTTOM_PX,
              left: -glowSideBleed,
              right: -glowSideBleed,
            },
          ]}
        >
          <AmbientBackdrop
            tint={ambientTint}
            field={ambientField}
            thumbnailUrl={data.thumbnailUrl as string}
            groundColor={colors.pageGround}
            sideBleed={glowSideBleed}
            thumbHeight={glowThumbHeight}
            boxWidth={cardWidth + glowSideBleed * 2}
            boxHeight={glowThumbHeight + AMBIENT_BLEED_TOP_PX + AMBIENT_BLEED_BOTTOM_PX}
          />
        </View>
      ) : null}
      {thumbnail}
      {glowLive ? (
        <>
          {/* SW v152 body split: the top padding strip is
              TRANSPARENT — the glow's below-tail (hard zero
              at 14 px) dissolves inside it — and everything
              carrying text sits in the FULLY OPAQUE content
              below, so no glyph ever stands on colour. Total
              body height is unchanged: strip (spacing.md) +
              content (paddingBottom spacing.md) = the old
              body's padding pair. */}
          <View style={styles.bodyStrip} />
          <View style={styles.bodyContent}>
            {bodyInner}
          </View>
        </>
      ) : (
        <View style={styles.body}>{bodyInner}</View>
      )}
    </Pressable>
    {hasMenu ? (
      <CardActionSheet visible={menuOpen} onClose={() => setMenuOpen(false)} actions={menuActions} />
    ) : null}
    </>
  );
});

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  // Phase 9 W2 (audit D4): the reference home card is FLAT — full-bleed
  // thumbnail with no corner radius, flat white body, no shadow; cards
  // are separated by 16px of page ground. (The round-2 floating-card
  // treatment — shadow, 16dp top / 20dp bottom radii, 12px gap — was
  // measured against the reference and rejected by the forensic audit.)
  card: {
    marginBottom: spacing.lg,
  },
  // Press feedback (P10): a pressed card dips to 0.92 opacity, the
  // same pressed-state language BottomNav/StackHeader already use.
  cardPressed: { opacity: 0.92 },
  thumbnailWrap: { position: 'relative' },
  thumbnailPlaceholder: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: 'center',
    justifyContent: 'center',
    opacity: 0.5,
  },
  thumbnail: {
    width: '100%',
    aspectRatio: layout.thumbnailAspectRatio,
    // Light placeholder while the image is in flight (QA issue 7) —
    // this was playerBackground (pure black), so every slow thumbnail
    // read as a black rectangle. Matches the skeleton colour.
    backgroundColor: colors.surfaceVariant,
  },
  thumbnailEmpty: {
    backgroundColor: colors.surfaceVariant,
    alignItems: 'center',
    justifyContent: 'center',
  },
  thumbnailFallbackMark: { width: 56, height: 56, opacity: 0.9 },
  upNextFallbackMark: { width: 30, height: 30, opacity: 0.9 },
  liveBadge: {
    position: 'absolute',
    right: nativeApp.feedCard.badgeInset,
    bottom: nativeApp.feedCard.badgeInset,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    backgroundColor: colors.accent,
    // Phase 9 W2 (audit D13): LIVE badge radius is radii.liveBadge (6)
    // everywhere; the round-2 ~8 estimate is superseded by the audit.
    borderRadius: radii.liveBadge,
    paddingHorizontal: 7,
    paddingVertical: 4,
  },
  liveText: { color: '#FFFFFF', fontSize: 13, fontWeight: '700' },
  upcomingBadge: {
    position: 'absolute',
    right: nativeApp.feedCard.badgeInset,
    bottom: nativeApp.feedCard.badgeInset,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    backgroundColor: 'rgba(0,0,0,0.8)',
    borderRadius: radii.liveBadge,
    paddingHorizontal: 7,
    paddingVertical: 4,
  },
  durationBadge: {
    position: 'absolute',
    right: nativeApp.feedCard.badgeInset,
    bottom: nativeApp.feedCard.badgeInset,
    backgroundColor: 'rgba(0,0,0,0.8)',
    // Phase 9 W2 (audit D13): duration badge radius is radii.badge (4)
    // everywhere — this previously (mis)used the LIVE badge token.
    borderRadius: radii.badge,
    paddingHorizontal: 6,
    paddingVertical: 3,
  },
  durationText: { color: '#FFFFFF', fontSize: 12, fontWeight: '600' },
  body: {
    backgroundColor: colors.surface,
    paddingHorizontal: nativeApp.feedCard.bodyPadding,
    paddingTop: spacing.md,
    paddingBottom: spacing.md,
  },
  // Ambient glow box (SW v142; dissolve SW v144; halo SW
  // v148; BLEEDS SW v152): wraps the THUMBNAIL with the
  // bleed margins only (offsets applied inline — the side
  // bleed is geometry-dependent). The glow layer inside
  // (AmbientBackdrop) is clipped to this box and shaped by
  // the field falloff, so the aura hugs the thumbnail —
  // above it, below it and (on grids) beside it — while
  // reaching exactly zero at every box edge: no visible
  // edge anywhere, and no reach into any text zone. Purely
  // visual: absolutely positioned, never affects layout.
  ambientGlowBox: {
    position: 'absolute',
  },
  // SW v152 split body, strip half: the old body's top
  // padding, TRANSPARENT — the glow's below-tail dissolves
  // inside it (hard zero at 14 px; the strip is 12). No
  // background of its own: what shows is the glow layer
  // beneath, over the page ground.
  bodyStrip: { height: spacing.md },
  // SW v152 split body, content half: FULLY OPAQUE theme
  // surface carrying every glyph the card has (title,
  // channel, meta) — the v152 guarantee is structural: the
  // glow cannot paint here, so text contrast is the plain
  // theme's, unconditionally. (The v142–v148 translucent
  // "body calm" at 0.96 is gone — shielding text from
  // colour painted beneath it was the four-round failure.)
  bodyContent: {
    backgroundColor: colors.surface,
    paddingHorizontal: nativeApp.feedCard.bodyPadding,
    paddingBottom: spacing.md,
  },
  // QA issue 52: reference card titles are ~15-16px, two lines max.
  // Phase 9 W2: values come from the typography.cardTitle token.
  title: { ...typography.cardTitle, color: colors.text },
  row: { flexDirection: 'row', alignItems: 'center', marginTop: 10, gap: spacing.md },
  avatar: { width: 40, height: 40, borderRadius: 20 },
  avatarBuiltInDisc: { backgroundColor: colors.surfaceVariant, overflow: 'hidden' },
  avatarFallback: {
    backgroundColor: colors.surfaceVariant,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarInitial: { fontSize: 16, fontWeight: '600', color: colors.textSecondary },
  lines: { flex: 1, minWidth: 0 },
  handle: { ...typography.channelName, color: colors.textSecondary },
  // Phase 9 W2 (audit D6): feed meta uses typography.metadataLg (13px,
  // reference ≈13–14); the 12px metadata token stays for compact rows.
  meta: { ...typography.metadataLg, color: colors.textSecondary, marginTop: 1 },
  engagement: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: nativeApp.feedCard.engagementRow.iconGap,
    flexShrink: 0,
  },
  // Up Next compact row (QA 57): horizontal, flat on the white sheet.
  upNextCard: {
    backgroundColor: colors.surface,
    flexDirection: 'row',
    alignItems: 'flex-start',
    paddingHorizontal: nativeApp.feedCard.bodyPadding,
    paddingVertical: spacing.sm + 2,
    gap: spacing.md,
  },
  upNextThumbWrap: { position: 'relative', width: '38%', maxWidth: 168 },
  upNextThumb: {
    width: '100%',
    aspectRatio: layout.thumbnailAspectRatio,
    borderRadius: 8,
    // Light placeholder while loading (was playerBackground black —
    // a slow Up Next row read as a black rectangle; same fix as the
    // feed thumbnail, QA issue 7 pattern).
    backgroundColor: colors.surfaceVariant,
  },
  upNextBadge: {
    position: 'absolute',
    right: 4,
    bottom: 4,
    backgroundColor: 'rgba(0,0,0,0.8)',
    borderRadius: radii.badge,
    paddingHorizontal: 4,
    paddingVertical: 2,
  },
  // LIVE keeps the unified radii.liveBadge (6) even in the compact row.
  upNextLiveBadge: { borderRadius: radii.liveBadge },
  upNextTitle: { fontSize: 15, lineHeight: 20, fontWeight: '600', color: colors.text },
  upNextMeta: { fontSize: 13, lineHeight: 18, color: colors.textSecondary, marginTop: 3 },
  upNextMetaSub: { fontSize: 13, lineHeight: 18, color: colors.textSecondary },
  // Phase 9 W2 (audit D15): the kebab's own box is ≥44×44 — the old
  // 20px glyph + hitSlop 8 gave a ≈36px target, below the minimum.
  moreButton: { marginTop: 1, minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
});
