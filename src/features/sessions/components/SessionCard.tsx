import React, { memo, useMemo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Image } from 'expo-image';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { formatDuration } from '../../../components/video/VideoCard';
import { formatDateLine, resolveStoredThumbnail } from '../../../components/video/cardData';
import { ThumbnailImage } from '../../../components/video/ThumbnailImage';
import { layout, nativeApp, radii, spacing, typography, useTheme, type ThemeColors } from '../../../theme';
import { useAspectHeight } from '../../../lib/useAspectHeight';
import type { SessionStatus } from '../../../types/database';
import { useWatchingCount } from '../../presence/useWatchingCount';
import { formatCountdown, formatEndedAgo, formatSessionDateTime, formatStartedAgo, formatStreamedAgo } from '../format';
import { formatCount } from '../../../lib/format';
import { deriveEffectiveEndMs, isJustEnded, sessionControlOf } from '../stateMachine';
import type { SessionWithVideo } from '../sessionService';
import { SessionStatusBadge } from './SessionStatusBadge';

interface SessionCardProps {
  item: SessionWithVideo;
  /** Effective (server-clock derived) status — never the raw stored one alone. */
  effectiveStatus: Exclude<SessionStatus, 'cancelled'>;
  nowMs: number;
  onPress?: (sessionId: string) => void;
  /**
   * The local viewer's userId when signed in, forwarded to the
   * NOW PLAYING card's presence OBSERVER (never tracked — it only
   * lets a later real join reuse the observer's channel).
   */
  presenceKeyHint?: string | null;
  /**
   * Completed-session TOTAL joined (APK v3 item 5): the real count
   * of session_participants rows for this session, supplied by the
   * list screen ONLY when this viewer may read the full roster
   * (admin or a participant of the session — RLS honesty gate in
   * sessionService). Undefined/null = no honest number for this
   * viewer; the card then shows no joined figure at all.
   */
  totalJoined?: number | null;
  /**
   * The recording's OWN YouTube view count (steer #26, SW v112),
   * supplied by the list screen for COMPLETED sessions only.
   * Rendered as its own line, labelled as the recording's views
   * — alongside the "N joined" in the schedule line, never
   * merged with it. Undefined/null = unavailable; no line.
   */
  recordingViews?: number | null;
  /**
   * SW v137: when provided, the card grows the ⋯ every other card
   * family already has, opening the save-to-playlist flow for the
   * session's recording (sessions always carry a real videos row —
   * session.video_id — so the target is never unresolved). Receives
   * the recording's videos row id.
   */
  onSaveToPlaylist?: (videoId: string) => void;
}

/**
 * Session card in the reference shelf style: inset 16:9 thumbnail
 * (radius 12), status badge bottom-right, 2-line title, one grey
 * schedule line. All text comes from the real session + video rows.
 */
export const SessionCard = memo(function SessionCard({ item, effectiveStatus, nowMs, onPress, presenceKeyHint, totalJoined, recordingViews, onSaveToPlaylist }: SessionCardProps) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  // TV fix (SW v104): measured explicit height for the thumbnail box.
  const thumbAspect = useAspectHeight();
  const { session, video } = item;
  // NOW PLAYING cards show the REAL watching count (user, 29 Nov
  // 2026: the count must be on the card, not only inside the
  // session). Observed via presence WITHOUT joining — this card
  // never counts itself. Null until the first sync, and only ever
  // subscribed while the card's session is actually playing.
  const watchingCount = useWatchingCount(
    effectiveStatus === 'now_playing' ? session.id : null,
    presenceKeyHint,
  );
  const title = session.title?.trim() || video?.title?.trim() || 'Samagam';
  // List-sized thumbnail (hqdefault) — the stored URL is the full-res
  // original and was being loaded for every card in the list.
  // SW v146: the temporary HQ copy (R2) wins while it lives, with
  // the list-sized base as its error fallback.
  const thumb = video ? resolveStoredThumbnail(video) : null;
  const thumbnailUrl = thumb?.url ?? null;

  // Completed cards speak the session page's language (audit B9):
  // "Streamed … ago" from the effective end — now derived by the
  // state machine itself (catalogue #9, SW v111:
  // deriveEffectiveEndMs = min(window end, start + duration), plus
  // the hosted control shift), so the card, the badge and the list
  // grouping all measure from the one instant the status flipped.
  const control = sessionControlOf(session);
  const effectiveEndIso = new Date(
    deriveEffectiveEndMs({
      scheduledStartAt: session.scheduled_start_at,
      scheduledEndAt: session.scheduled_end_at,
      durationSeconds: video?.duration_seconds ?? null,
      nowMs,
      control,
    }),
  ).toISOString();
  // Catalogue #9: a session that ended within the last 30 minutes
  // is "just ended", not a plain COMPLETED — the flip minutes after
  // it was live must be visible on the card itself.
  const justEnded =
    effectiveStatus === 'completed' &&
    isJustEnded({
      storedStatus: session.status,
      scheduledStartAt: session.scheduled_start_at,
      scheduledEndAt: session.scheduled_end_at,
      durationSeconds: video?.duration_seconds ?? null,
      nowMs,
      control,
    });

  const scheduleLine =
    effectiveStatus === 'now_playing'
      ? watchingCount != null
        ? `${watchingCount} watching · ${formatStartedAgo(session.scheduled_start_at, nowMs)}`
        : formatStartedAgo(session.scheduled_start_at, nowMs)
      : effectiveStatus === 'upcoming'
        ? `${formatSessionDateTime(session.scheduled_start_at)} · ${formatCountdown(session.scheduled_start_at, nowMs)}`
        : effectiveStatus === 'completed'
          ? justEnded
            ? totalJoined != null
              ? `${formatEndedAgo(effectiveEndIso, nowMs)} · ${totalJoined} joined`
              : formatEndedAgo(effectiveEndIso, nowMs)
            : totalJoined != null
              ? `${formatStreamedAgo(effectiveEndIso, nowMs)} · ${totalJoined} joined`
              : formatStreamedAgo(effectiveEndIso, nowMs)
          : formatSessionDateTime(session.scheduled_start_at);

  return (
    <Pressable
      onPress={() => onPress?.(session.id)}
      style={({ pressed }) => [styles.card, pressed && styles.pressed]}
      accessibilityRole="button"
      accessibilityLabel={title}
    >
      <View style={styles.thumbnailWrap} onLayout={thumbAspect.onLayout}>
        {thumbnailUrl ? (
          <ThumbnailImage uri={thumbnailUrl} fallbackUri={thumb?.fallbackUrl} hqVideoId={thumb?.hqVideoId} style={[styles.thumbnail, thumbAspect.heightStyle]} contentFit="cover" cachePolicy="memory-disk" recyclingKey={session.id} />
        ) : (
          // No thumbnail on the row (e.g. a hosted phone recording
          // whose admin has not added one): the brand mark, exactly
          // as FeedCard falls back — never a bare grey rectangle
          // (mobile sweep, 27 Nov 2026: session thumbnails read as
          // broken blanks while Home cards showed the mark).
          <View style={[styles.thumbnail, styles.thumbnailEmpty, thumbAspect.heightStyle]}>
            <Image
              source={require('../../../../assets/icon.png')}
              style={styles.thumbnailFallbackMark}
              contentFit="contain"
            />
          </View>
        )}
        {/* Status badge bottom-RIGHT, matching the reference LIVE-pill
            position on shelf/feed thumbnails (REFERENCE_UI §1/§2);
            previously it sat bottom-left, unlike every other card. */}
        <View style={styles.badgeWrap} pointerEvents="none">
          <SessionStatusBadge status={effectiveStatus} justEnded={justEnded} />
        </View>
        {effectiveStatus === 'completed' && video?.duration_seconds != null ? (
          <View style={styles.durationBadge} pointerEvents="none">
            <Text style={styles.durationText}>{formatDuration(video.duration_seconds)}</Text>
          </View>
        ) : null}
      </View>
      <View style={styles.body}>
        <View style={styles.titleRow}>
          <Text style={[styles.title, styles.titleFlex]} numberOfLines={2}>
            {title}
          </Text>
          {onSaveToPlaylist ? (
            <Pressable
              style={styles.kebab}
              onPress={() => onSaveToPlaylist(session.video_id)}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={`More actions for ${title}`}
            >
              <MaterialIcons name="more-vert" size={20} color={colors.textSecondary} />
            </Pressable>
          ) : null}
        </View>
        <Text style={styles.schedule} numberOfLines={1}>
          {scheduleLine}
        </Text>
        {effectiveStatus === 'completed' && recordingViews != null ? (
          // Steer #26 (SW v112): the recording's own YouTube views
          // on their own line — the schedule line above keeps the
          // session's "N joined"; the two numbers are never merged.
          <Text style={styles.videoTitle} numberOfLines={1}>
            {`▷ ${formatCount(recordingViews)} views on YouTube`}
          </Text>
        ) : null}
        {video?.published_at && effectiveStatus !== 'completed' ? (
          // The recording's own date (fix round 6, R5-13): a title
          // carrying "(03/12/20)" beside a "Sun, 29 Nov" schedule
          // read as a contradiction — this line says plainly that
          // the date in the title is when it was RECORDED, and the
          // line above is when the sangat watches it together.
          <Text style={styles.videoTitle} numberOfLines={1}>
            {`Recorded ${formatDateLine(video.published_at)}`}
          </Text>
        ) : null}
        {video && effectiveStatus !== 'completed' ? (
          <Text style={styles.videoTitle} numberOfLines={1}>
            {video.title}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
});

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  card: {
    marginHorizontal: nativeApp.shelfCard.thumbnailInset,
    marginBottom: spacing.xl,
  },
  pressed: { opacity: 0.85 },
  thumbnailWrap: { position: 'relative' },
  thumbnail: {
    width: '100%',
    aspectRatio: layout.thumbnailAspectRatio,
    borderRadius: nativeApp.shelfCard.thumbnailRadius,
    backgroundColor: colors.surfaceVariant,
  },
  thumbnailEmpty: {
    backgroundColor: colors.surfaceVariant,
    alignItems: 'center',
    justifyContent: 'center',
  },
  thumbnailFallbackMark: { width: 56, height: 56, opacity: 0.9 },
  badgeWrap: { position: 'absolute', right: spacing.sm, bottom: spacing.sm },
  durationBadge: {
    position: 'absolute',
    left: spacing.sm,
    bottom: spacing.sm,
    backgroundColor: 'rgba(0,0,0,0.8)',
    borderRadius: radii.badge,
    paddingHorizontal: spacing.xs + 2,
    paddingVertical: 2,
  },
  durationText: { color: '#FFFFFF', fontSize: 12, fontWeight: '600' },
  body: { marginTop: spacing.md },
  titleRow: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.xs },
  titleFlex: { flex: 1 },
  kebab: { padding: 2, marginTop: 1 },
  title: { ...typography.cardTitle, color: colors.text },
  schedule: {
    ...typography.channelName,
    color: colors.textSecondary,
    marginTop: 2,
  },
  videoTitle: {
    ...typography.metadata,
    fontSize: 13,
    color: colors.textSecondary,
    marginTop: 1,
  },
});
