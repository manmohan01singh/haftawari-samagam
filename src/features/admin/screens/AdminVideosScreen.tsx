import { useFocusEffect } from '@react-navigation/native';
import * as ImagePicker from 'expo-image-picker';
import React, { useCallback, useState, useMemo } from 'react';
import { FlatList, Image, StyleSheet, Text, TextInput, View } from 'react-native';
import { EmptyState } from '../../../components/common/EmptyState';
import { isCustomThumbnail } from '../../../components/video/cardData';
import { radii, spacing, typography, useTheme, type ThemeColors } from '../../../theme';
import type { Category, SamagamSession, Video } from '../../../types/database';
import { isYouTubeConfigured } from '../../../lib/youtube';
import {
  addVideoFromYouTube,
  deleteVideo,
  listAllVideos,
  listCategories,
  endSessionNow,
  goLiveNow,
  listSessionsForAdmin,
  setVideoCategory,
  setVideoChannel,
  setVideoPublishState,
  setVideoThumbnail,
  updateVideoTitle,
} from '../adminService';
import { deriveStatus } from '../../sessions/stateMachine';
import { APP_REGISTRY_CHANNELS } from '../../channels/channelsService';
import {
  ADMIN_PRESENTER_CHANNEL_ID,
  ADMIN_PRESENTER_TITLE,
} from '../../channel/presenter';
import {
  ThumbnailCropSheet,
  resolveCropSource,
  type CropSource,
} from '../components/ThumbnailCropSheet';
import { AdminGate, type AdminContext } from '../components/AdminGate';
import {
  AdminButton,
  Chip,
  ConfirmButton,
  ErrorBanner,
  LoadingView,
  SectionTitle,
  createAdminStyles,
  formatDuration,
  publishStateChip,
  friendlyError,
} from '../components/AdminUi';

function VideosContent({ ctx }: { ctx: AdminContext }) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const adminStyles = useMemo(() => createAdminStyles(colors), [colors]);
  const [videos, setVideos] = useState<Video[] | null>(null);
  const [categories, setCategories] = useState<Category[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [urlInput, setUrlInput] = useState('');
  const [adding, setAdding] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [categoryPickerFor, setCategoryPickerFor] = useState<string | null>(null);
  // Go-LIVE channel pick (APK v3 item 8, user 30 Nov 2026): the
  // Quick Create picker existed since v82, but this screen's Go
  // LIVE always ran under the recording's original channel. Same
  // picker, per video: 'original' (default) or a registry channel's
  // YouTube id, passed to goLiveNow as the channel override.
  // Presenter everywhere (user, 30 Nov 2026): the pick may also be
  // 'admin' — the session is then presented by the admin ("Uploaded
  // by Admin" + their DP on every surface), exactly as the Hosted
  // flow's presenter picker has offered since item 10.
  const [liveChannelPickerFor, setLiveChannelPickerFor] = useState<string | null>(null);
  const [liveChannelByVideo, setLiveChannelByVideo] = useState<Record<string, string>>({});
  // Title edit (user, 29 Nov 2026): the admin renames a recording by
  // hand — this is the title shown under the player and on cards.
  const [editingTitleFor, setEditingTitleFor] = useState<string | null>(null);
  const [videoTitleDraft, setVideoTitleDraft] = useState('');

  const [allSessions, setAllSessions] = useState<SamagamSession[]>([]);
  const [loadedAtMs, setLoadedAtMs] = useState<number>(0);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [vids, cats, sess] = await Promise.all([
        listAllVideos(),
        listCategories(),
        listSessionsForAdmin().catch(() => [] as SamagamSession[]),
      ]);
      setVideos(vids);
      setCategories(cats);
      setAllSessions(sess);
      setLoadedAtMs(Date.now());
    } catch (err) {
      setError(friendlyError(err));
    }
  }, []);

  // Which video is LIVE right now (derived with the same state
  // machine the app uses everywhere — never the stored word alone).
  const liveByVideo = useMemo(() => {
    const map = new Map<string, SamagamSession>();
    if (!videos) return map;
    const durationOf = new Map(videos.map((v) => [v.id, v.duration_seconds]));
    for (const s of allSessions) {
      if (map.has(s.video_id)) continue;
      const status = deriveStatus({
        storedStatus: s.status,
        scheduledStartAt: s.scheduled_start_at,
        scheduledEndAt: s.scheduled_end_at,
        durationSeconds: durationOf.get(s.video_id) ?? null,
        nowMs: loadedAtMs,
      });
      if (status === 'now_playing') map.set(s.video_id, s);
    }
    return map;
  }, [videos, allSessions, loadedAtMs]);

  const onGoLive = async (video: Video) => {
    setBusyId(video.id);
    setError(null);
    setNotice(null);
    try {
      const pick = liveChannelByVideo[video.id] ?? 'original';
      const isAdminPick = pick === ADMIN_PRESENTER_CHANNEL_ID;
      const pickedChannel =
        !isAdminPick && pick !== 'original'
          ? APP_REGISTRY_CHANNELS.find((c) => c.youtubeChannelId === pick)
          : undefined;
      // Admin presenter: mirror the Hosted flow — the sentinel goes
      // to BOTH rows: best-effort on the video row (so the Watch
      // page and cards present the admin too) and on the session
      // row via goLiveNow's channel override.
      if (isAdminPick) {
        try {
          await setVideoChannel(
            video,
            ADMIN_PRESENTER_CHANNEL_ID,
            ADMIN_PRESENTER_TITLE,
            ctx.userId,
          );
        } catch {
          // Session is what matters; the video row write is a bonus.
        }
      }
      await goLiveNow(
        video,
        ctx.userId,
        isAdminPick
          ? { channelId: ADMIN_PRESENTER_CHANNEL_ID, channelTitle: ADMIN_PRESENTER_TITLE }
          : pickedChannel
            ? { channelId: pickedChannel.youtubeChannelId, channelTitle: pickedChannel.title }
            : null,
      );
      setNotice(
        `LIVE now: "${video.title}" — it is playing as a session from this moment${
          isAdminPick
            ? `, presented as ${ADMIN_PRESENTER_TITLE}`
            : pickedChannel
              ? `, presented under ${pickedChannel.title}`
              : ''
        }.`,
      );
      await load();
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setBusyId(null);
    }
  };

  const onEndLive = async (video: Video) => {
    const session = liveByVideo.get(video.id);
    if (!session) return;
    setBusyId(video.id);
    setError(null);
    setNotice(null);
    try {
      await endSessionNow(session, ctx.userId);
      setNotice(`Live ended: "${video.title}" — the session now reads COMPLETED.`);
      await load();
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setBusyId(null);
    }
  };

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  const runRowAction = async (video: Video, action: () => Promise<Video | void>, done: string) => {
    setBusyId(video.id);
    setError(null);
    setNotice(null);
    try {
      const updated = await action();
      setVideos((prev) =>
        prev == null
          ? prev
          : updated
            ? prev.map((v) => (v.id === updated.id ? updated : v))
            : prev.filter((v) => v.id !== video.id),
      );
      setNotice(done);
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setBusyId(null);
    }
  };

  const onAdd = async () => {
    const input = urlInput.trim();
    if (!input || adding) return;
    setAdding(true);
    setError(null);
    setNotice(null);
    try {
      const video = await addVideoFromYouTube(input, ctx.userId);
      setVideos((prev) => [video, ...(prev ?? [])]);
      setUrlInput('');
      setNotice(`Added as draft: "${video.title}". Publish it when ready.`);
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setAdding(false);
    }
  };

  const categoryName = (id: string | null) =>
    id ? (categories.find((c) => c.id === id)?.name ?? 'Unknown category') : 'No category';

  // Custom thumbnail (user request, 29 Nov 2026): any catalogue video
  // can carry the admin's own photo as its thumbnail, saved through
  // setVideoThumbnail. Cards honour it via listThumbnailUrl /
  // isCustomThumbnail; the player's own YouTube overlay is YouTube's
  // and is not affected. Since APK v3 item 9 the pick opens the
  // 16:9 CROP sheet first (crop or full photo); the sheet hands back
  // the same 640w JPEG data URI the old direct pipeline produced.
  const [cropFor, setCropFor] = useState<{ video: Video; source: CropSource } | null>(null);
  const pickThumbnailFor = async (video: Video) => {
    const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!permission.granted) {
      setError('Photo access is needed to choose a thumbnail.');
      return;
    }
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      quality: 1,
    });
    if (result.canceled || !result.assets?.[0]) return;
    try {
      const source = await resolveCropSource(result.assets[0]);
      setCropFor({ video, source });
    } catch (err) {
      setError(friendlyError(err));
    }
  };

  const resetThumbnail = (video: Video) => {
    if (!video.youtube_video_id) return;
    const original = `https://i.ytimg.com/vi/${video.youtube_video_id}/maxresdefault.jpg`;
    void runRowAction(
      video,
      async () => {
        await setVideoThumbnail(video.id, original, ctx.userId);
        return { ...video, thumbnail_url: original };
      },
      `Thumbnail reset to the YouTube original: "${video.title}"`,
    );
  };

  // Virtualised list (deepest-audit fix): the library used to be a
  // ScrollView + .map() — every card mounted at once. The add form,
  // banners and list header ride as ListHeaderComponent; loading and
  // empty states as ListEmptyComponent.
  const renderVideo = ({ item: video }: { item: Video }) => {
    const chip = publishStateChip(video.publish_state);
    const busy = busyId === video.id;
    return (
<View style={styles.card}>
            <View style={styles.cardTop}>
              {video.thumbnail_url ? (
                <Image source={{ uri: video.thumbnail_url }} style={styles.thumb} />
              ) : (
                <View style={[styles.thumb, styles.thumbEmpty]} />
              )}
              <View style={styles.cardText}>
                <Text style={styles.title} numberOfLines={2}>
                  {video.title}
                </Text>
                <Text style={styles.meta}>
                  {formatDuration(video.duration_seconds)} · {categoryName(video.category_id)}
                </Text>
                <Text style={styles.metaSmall}>YouTube ID: {video.youtube_video_id}</Text>
                <Chip label={chip.label} tone={chip.tone} />
              </View>
            </View>

            <View style={styles.actions}>
              <AdminButton
                title="Edit title"
                disabled={busy}
                onPress={() => {
                  setVideoTitleDraft(video.title);
                  setEditingTitleFor(video.id);
                }}
              />
              {liveByVideo.has(video.id) ? (
                <ConfirmButton
                  title="End LIVE"
                  confirmTitle="Tap again to end LIVE"
                  disabled={busy}
                  onConfirm={() => void onEndLive(video)}
                />
              ) : (
                <>
                  <AdminButton
                    title="Go LIVE"
                    variant="primary"
                    disabled={busy}
                    onPress={() => void onGoLive(video)}
                  />
                  <AdminButton
                    title={
                      (liveChannelByVideo[video.id] ?? 'original') !== 'original'
                        ? 'Live channel ✓'
                        : 'Live channel'
                    }
                    disabled={busy}
                    onPress={() =>
                      setLiveChannelPickerFor((cur) => (cur === video.id ? null : video.id))
                    }
                  />
                </>
              )}
              {video.publish_state === 'published' ? (
                <AdminButton
                  title="Unpublish"
                  disabled={busy}
                  onPress={() =>
                    runRowAction(
                      video,
                      () => setVideoPublishState(video, 'unpublished', ctx.userId),
                      `Unpublished: "${video.title}"`,
                    )
                  }
                />
              ) : (
                <AdminButton
                  title="Publish"
                  variant="primary"
                  disabled={busy}
                  onPress={() =>
                    runRowAction(
                      video,
                      () => setVideoPublishState(video, 'published', ctx.userId),
                      `Published: "${video.title}"`,
                    )
                  }
                />
              )}
              <AdminButton
                title="Category"
                disabled={busy}
                onPress={() =>
                  setCategoryPickerFor((cur) => (cur === video.id ? null : video.id))
                }
              />
              <AdminButton
                title="Thumbnail"
                disabled={busy}
                onPress={() => void pickThumbnailFor(video)}
              />
              {video.youtube_video_id &&
              isCustomThumbnail(video.thumbnail_url, video.youtube_video_id) ? (
                <AdminButton
                  title="Reset thumb"
                  disabled={busy}
                  onPress={() => resetThumbnail(video)}
                />
              ) : null}
              <ConfirmButton
                title="Delete"
                confirmTitle="Tap again to delete"
                disabled={busy}
                onConfirm={() =>
                  runRowAction(
                    video,
                    () => deleteVideo(video, ctx.userId),
                    `Deleted: "${video.title}"`,
                  )
                }
              />
            </View>

            {editingTitleFor === video.id ? (
              <View style={styles.picker}>
                <Text style={styles.pickerLabel}>
                  Recording title (shown under the player and on cards):
                </Text>
                <TextInput
                  style={adminStyles.input}
                  value={videoTitleDraft}
                  onChangeText={setVideoTitleDraft}
                  placeholder="Recording title"
                  placeholderTextColor={colors.textSecondary}
                  accessibilityLabel="Recording title"
                />
                <View style={styles.pickerOptions}>
                  <AdminButton
                    title={busy ? 'Saving…' : 'Save title'}
                    variant="primary"
                    disabled={busy}
                    onPress={() => {
                      setEditingTitleFor(null);
                      void runRowAction(
                        video,
                        () => updateVideoTitle(video, videoTitleDraft, ctx.userId),
                        `Title updated: "${videoTitleDraft.trim()}"`,
                      );
                    }}
                  />
                  <AdminButton
                    title="Discard"
                    disabled={busy}
                    onPress={() => setEditingTitleFor(null)}
                  />
                </View>
              </View>
            ) : null}

            {liveChannelPickerFor === video.id ? (
              <View style={styles.picker}>
                <Text style={styles.pickerLabel}>
                  Go LIVE under this channel (default: the recording&apos;s original channel).
                  “Uploaded by Admin” presents it under your profile photo instead of a channel:
                </Text>
                <View style={styles.pickerOptions}>
                  {[ADMIN_PRESENTER_CHANNEL_ID, 'original', ...APP_REGISTRY_CHANNELS.filter((c) => c.youtubeChannelId).map((c) => c.youtubeChannelId)].map(
                    (id) => {
                      const label =
                        id === ADMIN_PRESENTER_CHANNEL_ID
                          ? ADMIN_PRESENTER_TITLE
                          : id === 'original'
                            ? `Original channel${video.channel_title ? ` — ${video.channel_title}` : ''}`
                            : (APP_REGISTRY_CHANNELS.find((c) => c.youtubeChannelId === id)?.title ?? id);
                      const selected = (liveChannelByVideo[video.id] ?? 'original') === id;
                      return (
                        <AdminButton
                          key={id}
                          title={selected ? `✓ ${label}` : label}
                          variant={selected ? 'primary' : 'secondary'}
                          disabled={busy}
                          onPress={() => {
                            setLiveChannelByVideo((prev) => ({ ...prev, [video.id]: id }));
                            setLiveChannelPickerFor(null);
                          }}
                        />
                      );
                    },
                  )}
                </View>
              </View>
            ) : null}

            {categoryPickerFor === video.id ? (
              <View style={styles.picker}>
                <Text style={styles.pickerLabel}>Set category:</Text>
                <View style={styles.pickerOptions}>
                  {[null, ...categories.map((c) => c.id)].map((id) => {
                    const label = id == null ? 'No category' : categoryName(id);
                    const selected = video.category_id === id;
                    return (
                      <AdminButton
                        key={id ?? 'none'}
                        title={selected ? `✓ ${label}` : label}
                        variant={selected ? 'primary' : 'secondary'}
                        disabled={busy}
                        onPress={() => {
                          setCategoryPickerFor(null);
                          void runRowAction(
                            video,
                            () => setVideoCategory(video, id, id == null ? null : label, ctx.userId),
                            `Category set to ${label}: "${video.title}"`,
                          );
                        }}
                      />
                    );
                  })}
                </View>
                {categories.length === 0 ? (
                  <Text style={styles.meta}>
                    No categories exist yet — create them on the Categories screen.
                  </Text>
                ) : null}
              </View>
            ) : null}
          </View>
    );
  };

  return (
    <>
    <FlatList
      style={styles.screen}
      contentContainerStyle={styles.screenContent}
      data={videos ?? []}
      keyExtractor={(v) => v.id}
      renderItem={renderVideo}
      ListHeaderComponent={
        <View style={styles.headerBlock}>

    <View style={styles.addBox}>
      <SectionTitle>Add a samagam recording</SectionTitle>
      <Text style={styles.help}>
        Paste a YouTube link or video ID. The title, thumbnail and duration are fetched from
        the official YouTube Data API — the recording itself always plays in the official
        embedded player.
      </Text>
      {!isYouTubeConfigured ? (
        <ErrorBanner message="YouTube Data API is not configured (no API key set), so metadata cannot be fetched." />
      ) : null}
      <Text style={adminStyles.fieldLabel}>YouTube link or video ID</Text>
      <TextInput
        style={adminStyles.input}
        value={urlInput}
        onChangeText={setUrlInput}
        placeholder="https://www.youtube.com/watch?v=…"
        placeholderTextColor={colors.textSecondary}
        autoCapitalize="none"
        autoCorrect={false}
        accessibilityLabel="https://www.youtube.com/watch?v=…"
      />
      <AdminButton
        title={adding ? 'Fetching from YouTube…' : 'Fetch & add as draft'}
        variant="primary"
        disabled={adding || !urlInput.trim() || !isYouTubeConfigured}
        onPress={onAdd}
      />
      <Text style={styles.notice}>
        Note: adding + Publish only lists a video on Home as a normal video. To play a video LIVE
        as a Samagam session (NOW PLAYING), tap “Go LIVE” on the video below — or schedule one
        in Admin → Sessions.
      </Text>
    </View>

    {error ? <ErrorBanner message={error} onRetry={load} /> : null}
    {notice ? <Text style={styles.notice}>{notice}</Text> : null}

    <View style={styles.listHeader}>
      <SectionTitle>Library ({videos?.length ?? 0})</SectionTitle>
      <AdminButton title="Refresh" onPress={load} />
    </View>
        </View>
      }
      ListEmptyComponent={
        videos == null ? (
          <LoadingView label="Loading videos…" />
        ) : (
          <EmptyState
            title="No recordings yet"
            message="Add the first samagam above. Drafts stay hidden from the public feed until you publish them."
          />
        )
      }
    />
      <ThumbnailCropSheet
        source={cropFor?.source ?? null}
        onCancel={() => setCropFor(null)}
        onDone={(dataUri) => {
          const target = cropFor;
          setCropFor(null);
          if (!target) return;
          void runRowAction(
            target.video,
            async () => {
              await setVideoThumbnail(target.video.id, dataUri, ctx.userId);
              return { ...target.video, thumbnail_url: dataUri };
            },
            `Thumbnail saved — cards for "${target.video.title}" will show your photo.`,
          );
        }}
      />
    </>
  );
}

/** Admin — Videos: add real samagams via the YouTube API, publish/unpublish, categorise, delete. */
export function AdminVideosScreen() {
  return <AdminGate>{(ctx) => <VideosContent ctx={ctx} />}</AdminGate>;
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.background, width: '100%', maxWidth: 960, alignSelf: 'center' },
  screenContent: { padding: spacing.lg, gap: spacing.lg, paddingBottom: spacing.xxl },
  headerBlock: { gap: spacing.lg },
  addBox: { gap: spacing.md },
  help: { ...typography.body, color: colors.textSecondary },
  notice: { ...typography.body, color: colors.success },
  listHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  card: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.card,
    padding: spacing.md,
    gap: spacing.md,
    backgroundColor: colors.surface,
  },
  cardTop: { flexDirection: 'row', gap: spacing.md },
  thumb: { width: 120, height: 68, borderRadius: radii.badge, backgroundColor: colors.surfaceVariant },
  thumbEmpty: { backgroundColor: colors.surfaceVariant },
  cardText: { flex: 1, gap: spacing.xs },
  title: { ...typography.cardTitle, color: colors.text },
  meta: { ...typography.metadata, color: colors.textSecondary },
  metaSmall: { ...typography.metadata, color: colors.textSecondary, fontSize: 11 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  picker: {
    gap: spacing.sm,
    borderTopWidth: 1,
    borderTopColor: colors.border,
    paddingTop: spacing.md,
  },
  pickerLabel: { ...typography.chip, color: colors.text },
  pickerOptions: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
});
