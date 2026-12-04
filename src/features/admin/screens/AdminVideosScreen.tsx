import AsyncStorage from '@react-native-async-storage/async-storage';
import { useFocusEffect, useNavigation, type NavigationProp } from '@react-navigation/native';
import * as ImagePicker from 'expo-image-picker';
import React, { useCallback, useEffect, useState, useMemo } from 'react';
import {
  FlatList,
  Image,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { EmptyState } from '../../../components/common/EmptyState';
import { isCustomThumbnail } from '../../../components/video/cardData';
import { radii, spacing, typography, useTheme, type ThemeColors } from '../../../theme';
import type { AdminStackParamList } from '../../../navigation/types';
import type { Category, SamagamSession, Video } from '../../../types/database';
import { validateVideoUrlOrId } from '../../../lib/youtube';
import {
  createSession,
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
import { APP_REGISTRY_CHANNELS, useActiveChannels } from '../../channels/channelsService';
import { useChannelAvatars } from '../../channels/useChannelAvatars';
import {
  ADMIN_PRESENTER_CHANNEL_ID,
  ADMIN_PRESENTER_TITLE,
  fetchPresenterProfile,
  isAdminPresenter,
} from '../../channel/presenter';
import {
  ThumbnailCropSheet,
  fullPhotoDataUri,
  fullPhotoHqDataUri,
  isSixteenNineish,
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
  formatDateTime,
  formatDuration,
  publishStateChip,
  friendlyError,
} from '../components/AdminUi';
import { DateTimeField } from '../components/DateTimeField';
import { formatDateTimeHuman } from '../components/dateTimeFormat';
import { sessionStartVerdict } from '../sessionStartRule';
import {
  PresenterPickerSheet,
  PresenterRow,
  presenterPickForVideo,
  presenterPickLabel,
  resolvePresenterPick,
} from '../components/PresenterPickerSheet';

/** Persisted per-video Go LIVE presenter picks (P0-5): a pick made
 *  once is remembered, so a repeat go-live never re-asks. */
const LIVE_PICKS_KEY = 'hs.admin.livePicks.v1';

/** Today at 16:00 local, as an ISO string — the schedule default. */
function defaultStartIso(): string {
  const d = new Date();
  d.setHours(16, 0, 0, 0);
  return d.toISOString();
}

type PresenterContext = { video: Video; from: 'row' | 'live' | 'schedule' };

function VideosContent({ ctx }: { ctx: AdminContext }) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const adminStyles = useMemo(() => createAdminStyles(colors), [colors]);
  const navigation = useNavigation<NavigationProp<AdminStackParamList>>();
  // Resolved channel logos for the rows' presenter lines — the
  // static registry carries avatarUrl: null for 7 of 9 channels.
  const { channels: resolvedChannels } = useActiveChannels();
  const resolvedAvatarById = useMemo(() => {
    const map = new Map<string, string | null>();
    for (const c of resolvedChannels) map.set(c.youtubeChannelId, c.avatarUrl);
    return map;
  }, [resolvedChannels]);
  // Presenter-logo fallback for channels OUTSIDE the panel
  // (presenter-DP fix, 30 Nov 2026): a fetch-and-add recording's
  // own channel is often not in the registry ∪ DB panel, so its
  // presenter line showed the initial letter while the channel
  // has a real YouTube DP. Resolved through the same cached
  // channels.list batch as the panel (see useChannelAvatars).
  const [videos, setVideos] = useState<Video[] | null>(null);
  const outsidePanelChannelIds = useMemo(() => {
    const ids: string[] = [];
    for (const v of videos ?? []) {
      if (v.channel_id && !isAdminPresenter(v.channel_id) && !resolvedAvatarById.get(v.channel_id)) {
        ids.push(v.channel_id);
      }
    }
    return ids;
  }, [videos, resolvedAvatarById]);
  const outsidePanelAvatars = useChannelAvatars(outsidePanelChannelIds);
  const [categories, setCategories] = useState<Category[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  // Title edit (user, 29 Nov 2026): the admin renames a recording by
  // hand — now opened by tapping the row's title itself.
  const [editingTitleFor, setEditingTitleFor] = useState<string | null>(null);
  const [videoTitleDraft, setVideoTitleDraft] = useState('');
  // Library search (P2-2): appears once the library is big enough
  // to need it.
  const [search, setSearch] = useState('');

  // Go LIVE presenter picks, persisted per video (P0-5). A video
  // with no stored pick defaults to its OWN presenter (P0-4).
  const [liveChannelByVideo, setLiveChannelByVideo] = useState<Record<string, string>>({});
  useEffect(() => {
    void AsyncStorage.getItem(LIVE_PICKS_KEY)
      .then((raw) => {
        if (!raw) return;
        try {
          const parsed = JSON.parse(raw) as Record<string, string>;
          if (parsed && typeof parsed === 'object') setLiveChannelByVideo(parsed);
        } catch {
          // A corrupt cache just means defaults — never a crash.
        }
      })
      .catch(() => undefined);
  }, []);
  const persistLivePicks = (next: Record<string, string>) => {
    setLiveChannelByVideo(next);
    void AsyncStorage.setItem(LIVE_PICKS_KEY, JSON.stringify(next)).catch(() => undefined);
  };
  const setLivePick = (videoId: string, pick: string) =>
    persistLivePicks({ ...liveChannelByVideo, [videoId]: pick });
  const clearLivePick = (videoId: string) => {
    if (!(videoId in liveChannelByVideo)) return;
    const next = { ...liveChannelByVideo };
    delete next[videoId];
    persistLivePicks(next);
  };
  const effectiveLivePick = (video: Video): string =>
    liveChannelByVideo[video.id] ?? presenterPickForVideo(video);

  // Sheets: Make-live (P0-5), More (P0-3: menu / category / schedule
  // modes), and the shared presenter sheet (P0-4).
  const [liveFor, setLiveFor] = useState<Video | null>(null);
  // BACKDATED LIVE (user, 3 Dec 2026): the make-live sheet's
  // optional "Samagam started at" — null means Now (the one-tap
  // default, unchanged); a past time counts the session from
  // that moment so everyone joins at the live position.
  const [liveStartedAtIso, setLiveStartedAtIso] = useState<string | null>(null);
  const [liveStartError, setLiveStartError] = useState<string | null>(null);
  const [moreFor, setMoreFor] = useState<Video | null>(null);
  const [moreMode, setMoreMode] = useState<'menu' | 'category' | 'schedule'>('menu');
  const [presenterContext, setPresenterContext] = useState<PresenterContext | null>(null);
  const [sheetStartIso, setSheetStartIso] = useState<string>(defaultStartIso);
  const [sheetPick, setSheetPick] = useState<string>('original');
  const [sheetError, setSheetError] = useState<string | null>(null);
  const [sheetBusy, setSheetBusy] = useState(false);

  // Admin DP cache for presenter lines (admin-presented rows show
  // the uploader's real photo, fetched once per uploader).
  const [presenterDps, setPresenterDps] = useState<Record<string, string | null>>({});
  useEffect(() => {
    const missing = new Set<string>();
    for (const v of videos ?? []) {
      if (isAdminPresenter(v.channel_id) && v.created_by && !(v.created_by in presenterDps)) {
        missing.add(v.created_by);
      }
    }
    if (missing.size === 0) return;
    let cancelled = false;
    void (async () => {
      const entries: Record<string, string | null> = {};
      for (const id of missing) {
        const profile = await fetchPresenterProfile(id).catch(() => null);
        entries[id] = profile?.avatarUrl ?? null;
      }
      if (!cancelled) setPresenterDps((prev) => ({ ...prev, ...entries }));
    })();
    return () => {
      cancelled = true;
    };
  }, [videos, presenterDps]);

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

  const onGoLive = async (video: Video, pick: string, startedAtIso?: string | null) => {
    // Backdated start (the sheet's "Samagam started at"): allowed
    // while the recording would still be playing; an already-
    // finished window is refused before anything is written.
    const backdateEndIso =
      startedAtIso && video.duration_seconds != null
        ? new Date(Date.parse(startedAtIso) + video.duration_seconds * 1000).toISOString()
        : null;
    const backdateVerdict = startedAtIso
      ? sessionStartVerdict(startedAtIso, backdateEndIso, Date.now())
      : null;
    if (backdateVerdict?.problem) {
      setError(backdateVerdict.problem);
      return;
    }
    setBusyId(video.id);
    setError(null);
    setNotice(null);
    try {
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
        startedAtIso ?? null,
      );
      setNotice(
        backdateVerdict?.liveNow && startedAtIso
          ? `LIVE now: "${video.title}" — counting from ${formatDateTime(startedAtIso)}, so everyone joining is at the live position (about ${formatDuration(backdateVerdict.elapsedSeconds)} in)${
              isAdminPick
                ? `, presented as ${ADMIN_PRESENTER_TITLE}`
                : pickedChannel
                  ? `, presented under ${pickedChannel.title}`
                  : ''
            }.`
          : `LIVE now: "${video.title}" — it is playing as a session from this moment${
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

  const categoryName = (id: string | null) =>
    id ? (categories.find((c) => c.id === id)?.name ?? 'Unknown category') : 'No category';

  // ── Presenter of an existing video (P0-4): applies immediately ──
  const applyPresenter = async (video: Video, pick: string) => {
    setBusyId(video.id);
    setError(null);
    setNotice(null);
    try {
      if (pick === 'original') {
        if (video.youtube_video_id) {
          // Recover the TRUE origin channel from YouTube — the row's
          // stored channel may be an earlier pick.
          const meta = await validateVideoUrlOrId(video.youtube_video_id);
          if (!meta) {
            setError('Could not fetch the original channel from YouTube — try again.');
            return;
          }
          const updated = await setVideoChannel(video, meta.channelId, meta.channelTitle, ctx.userId);
          if (updated.channel_id !== meta.channelId) {
            setError('Could not change the presenter — try again.');
            return;
          }
          setVideos((prev) => prev?.map((v) => (v.id === updated.id ? updated : v)) ?? prev);
          clearLivePick(video.id);
          setNotice(`Now presented by ${meta.channelTitle}: "${video.title}"`);
          return;
        }
        setNotice(`Already presented by the recorded channel: "${video.title}"`);
        return;
      }
      const resolved = resolvePresenterPick(pick, video);
      const updated = await setVideoChannel(video, resolved.channelId, resolved.channelTitle, ctx.userId);
      if (updated.channel_id !== resolved.channelId) {
        setError('Could not change the presenter — try again.');
        return;
      }
      setVideos((prev) => prev?.map((v) => (v.id === updated.id ? updated : v)) ?? prev);
      clearLivePick(video.id);
      setNotice(`Now presented by ${presenterPickLabel(pick, video)}: "${video.title}"`);
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setBusyId(null);
    }
  };

  const handlePresenterPick = (context: PresenterContext, pick: string) => {
    if (context.from === 'live') {
      setLivePick(context.video.id, pick);
    } else if (context.from === 'schedule') {
      setSheetPick(pick);
    } else {
      void applyPresenter(context.video, pick);
    }
  };

  // ── Schedule from the library (P1-2) ─────────────────────────────
  const openScheduleSheet = (video: Video) => {
    setSheetStartIso(defaultStartIso());
    setSheetPick(presenterPickForVideo(video));
    setSheetError(null);
    setMoreMode('schedule');
  };

  const onScheduleFromSheet = async (video: Video) => {
    if (sheetBusy) return;
    // Backdated starts are allowed while the session would still
    // be running (see sessionStartRule) — only an already-
    // finished window is refused.
    const sheetEndIso =
      video.duration_seconds != null
        ? new Date(Date.parse(sheetStartIso) + video.duration_seconds * 1000).toISOString()
        : null;
    const sheetVerdict = sessionStartVerdict(sheetStartIso, sheetEndIso, Date.now());
    if (sheetVerdict.problem) {
      setSheetError(sheetVerdict.problem);
      return;
    }
    setSheetBusy(true);
    setSheetError(null);
    try {
      let v = video;
      const presenter = resolvePresenterPick(sheetPick, v);
      if (sheetPick !== 'original') {
        try {
          v = await setVideoChannel(v, presenter.channelId, presenter.channelTitle, ctx.userId);
        } catch {
          // The session carries the presenter regardless.
        }
      }
      if (v.publish_state !== 'published') {
        v = await setVideoPublishState(v, 'published', ctx.userId);
      }
      const endIso =
        v.duration_seconds != null
          ? new Date(Date.parse(sheetStartIso) + v.duration_seconds * 1000).toISOString()
          : null;
      await createSession(
        {
          videoId: v.id,
          title: null,
          scheduledStartAt: sheetStartIso,
          scheduledEndAt: endIso,
          channelId: presenter.channelId,
          channelTitle: presenter.channelTitle,
        },
        ctx.userId,
      );
      setMoreFor(null);
      setNotice(
        sheetVerdict.liveNow
          ? `Session LIVE now: "${v.title}" counts from ${formatDateTime(sheetStartIso)} — everyone joining is at the live position (about ${formatDuration(sheetVerdict.elapsedSeconds)} in).`
          : `Session scheduled: "${v.title}" starts ${formatDateTime(sheetStartIso)} — it shows as UPCOMING, then NOW PLAYING at that time.`,
      );
      await load();
    } catch (err) {
      setSheetError(friendlyError(err));
    } finally {
      setSheetBusy(false);
    }
  };

  // Custom thumbnail: tapping the row's PICTURE starts the change.
  // A photo that is already 16:9 applies immediately (P1-1) with an
  // Undo; anything else opens the 16:9 crop sheet, as before. The
  // saved value runs through the same setVideoThumbnail pipeline.
  const [cropFor, setCropFor] = useState<{ video: Video; source: CropSource } | null>(null);
  const [thumbUndo, setThumbUndo] = useState<{ video: Video; previousUrl: string } | null>(null);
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
      if (isSixteenNineish(source)) {
        const dataUri = await fullPhotoDataUri(source);
        // SW v146: the HQ twin for the temporary R2 copy — its
        // failure never fails the save (null = base64 only).
        const hqDataUri = await fullPhotoHqDataUri(source).catch(() => null);
        const previous = video.thumbnail_url;
        await runRowAction(
          video,
          async () => {
            await setVideoThumbnail(video.id, dataUri, ctx.userId, hqDataUri);
            return { ...video, thumbnail_url: dataUri };
          },
          `Thumbnail saved: "${video.title}" — your photo was already the right shape (16:9), so no crop was needed.`,
        );
        if (previous) setThumbUndo({ video, previousUrl: previous });
        return;
      }
      setCropFor({ video, source });
    } catch (err) {
      setError(friendlyError(err));
    }
  };

  const undoThumbnail = () => {
    const undo = thumbUndo;
    if (!undo) return;
    setThumbUndo(null);
    void runRowAction(
      undo.video,
      async () => {
        await setVideoThumbnail(undo.video.id, undo.previousUrl, ctx.userId);
        return { ...undo.video, thumbnail_url: undo.previousUrl };
      },
      `Thumbnail put back as it was: "${undo.video.title}"`,
    );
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
      `Now using YouTube's picture: "${video.title}"`,
    );
  };

  /** The row's presenter identity: avatar + name, or null when the
   *  recording carries no presenter worth naming. */
  const presenterLineFor = (
    video: Video,
  ): { name: string; avatarUrl: string | null; letter: string } | null => {
    if (isAdminPresenter(video.channel_id)) {
      return {
        name: ADMIN_PRESENTER_TITLE,
        avatarUrl: video.created_by ? (presenterDps[video.created_by] ?? null) : null,
        letter: 'A',
      };
    }
    if (video.channel_id) {
      const reg = APP_REGISTRY_CHANNELS.find((c) => c.youtubeChannelId === video.channel_id);
      if (reg) {
        return {
          name: video.channel_title ?? reg.title,
          avatarUrl: resolvedAvatarById.get(video.channel_id) ?? reg.avatarUrl,
          letter: reg.title.charAt(0),
        };
      }
      // Outside the panel (fetch-and-add's own channel): the DP
      // resolved by the fallback hook above, else the initial.
      if (video.channel_title) {
        return {
          name: video.channel_title,
          avatarUrl: outsidePanelAvatars.get(video.channel_id) ?? null,
          letter: video.channel_title.charAt(0),
        };
      }
    }
    if (video.channel_title) {
      return { name: video.channel_title, avatarUrl: null, letter: video.channel_title.charAt(0) };
    }
    return null;
  };

  const visibleVideos = useMemo(() => {
    const all = videos ?? [];
    const q = search.trim().toLowerCase();
    if (!q) return all;
    return all.filter((v) => v.title.toLowerCase().includes(q));
  }, [videos, search]);

  const renderVideo = ({ item: video }: { item: Video }) => {
    const chip = publishStateChip(video.publish_state);
    const busy = busyId === video.id;
    const presenter = presenterLineFor(video);
    return (
      <View style={styles.card}>
        <View style={styles.cardTop}>
          <Pressable
            onPress={() => void pickThumbnailFor(video)}
            disabled={busy}
            accessibilityRole="button"
            accessibilityLabel={`Change thumbnail for "${video.title}"`}
            style={styles.thumbWrap}
          >
            {video.thumbnail_url ? (
              <Image source={{ uri: video.thumbnail_url }} style={styles.thumb} />
            ) : (
              <View style={[styles.thumb, styles.thumbEmpty]} />
            )}
            <View style={styles.thumbBadge}>
              <MaterialIcons name="edit" size={11} color="#FFFFFF" />
              <Text style={styles.thumbBadgeText}>photo</Text>
            </View>
          </Pressable>
          <View style={styles.cardText}>
            <Pressable
              onPress={() => {
                setVideoTitleDraft(video.title);
                setEditingTitleFor(video.id);
              }}
              accessibilityRole="button"
              accessibilityLabel={`Edit title: "${video.title}"`}
            >
              <Text style={styles.title} numberOfLines={2}>
                {video.title}
              </Text>
            </Pressable>
            <Text style={styles.meta}>
              {formatDuration(video.duration_seconds)} · {categoryName(video.category_id)}
            </Text>
            {presenter ? (
              <View style={styles.presenterLine}>
                {presenter.avatarUrl ? (
                  <Image source={{ uri: presenter.avatarUrl }} style={styles.presenterAvatar} />
                ) : (
                  <View style={[styles.presenterAvatar, styles.presenterAvatarFallback]}>
                    <Text style={styles.presenterAvatarLetter}>{presenter.letter}</Text>
                  </View>
                )}
                <Text style={styles.meta} numberOfLines={1}>
                  {presenter.name}
                </Text>
              </View>
            ) : null}
            <Chip label={chip.label} tone={chip.tone} />
          </View>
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

        <View style={styles.actions}>
          {liveByVideo.has(video.id) ? (
            <ConfirmButton
              title="End LIVE"
              confirmTitle="Tap again to end LIVE"
              disabled={busy}
              onConfirm={() => void onEndLive(video)}
            />
          ) : (
            <AdminButton
              title="Go LIVE"
              variant="primary"
              disabled={busy}
              onPress={() => {
                setLiveStartedAtIso(null);
                setLiveStartError(null);
                setLiveFor(video);
              }}
            />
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
          <Pressable
            style={styles.moreButton}
            onPress={() => {
              setMoreMode('menu');
              setSheetError(null);
              setMoreFor(video);
            }}
            disabled={busy}
            accessibilityRole="button"
            accessibilityLabel={`More actions for "${video.title}"`}
          >
            <MaterialIcons name="more-horiz" size={22} color={colors.text} />
          </Pressable>
        </View>
      </View>
    );
  };

  const closeMore = () => {
    setMoreFor(null);
    setMoreMode('menu');
    setSheetError(null);
  };

  const sheetRow = (
    icon: string,
    label: string,
    onPress: () => void,
    accessibilityLabel?: string,
  ) => (
    <Pressable
      key={label}
      style={styles.sheetRow}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
    >
      <MaterialIcons name={icon as never} size={24} color={colors.text} />
      <Text style={styles.sheetRowLabel}>{label}</Text>
      <MaterialIcons name="chevron-right" size={20} color={colors.textSecondary} />
    </Pressable>
  );

  return (
    <>
      <FlatList
        style={styles.screen}
        contentContainerStyle={styles.screenContent}
        data={visibleVideos}
        keyExtractor={(v) => v.id}
        renderItem={renderVideo}
        ListHeaderComponent={
          <View style={styles.headerBlock}>
            <View style={styles.addBox}>
              <AdminButton
                title="Add video"
                variant="primary"
                onPress={() => navigation.navigate('AdminAddVideo')}
              />
              <Text style={styles.help}>YouTube link or upload a file — step by step.</Text>
              <Text style={styles.help}>
                Publish puts a video on Home. Go LIVE plays it as a Samagam session, together
                for everyone.
              </Text>
            </View>

            {error ? <ErrorBanner message={error} onRetry={load} /> : null}
            {notice ? <Text style={styles.notice}>{notice}</Text> : null}
            {thumbUndo ? (
              <View style={styles.undoRow}>
                <Text style={[styles.help, styles.undoText]}>
                  Thumbnail changed for “{thumbUndo.video.title}”.
                </Text>
                <AdminButton title="Undo" onPress={undoThumbnail} />
              </View>
            ) : null}

            <View style={styles.listHeader}>
              <SectionTitle>Library ({videos?.length ?? 0})</SectionTitle>
              <AdminButton title="Refresh" onPress={load} />
            </View>
            {(videos?.length ?? 0) > 20 ? (
              <TextInput
                style={adminStyles.input}
                value={search}
                onChangeText={setSearch}
                placeholder="Search the library by title…"
                placeholderTextColor={colors.textSecondary}
                autoCapitalize="none"
                autoCorrect={false}
                accessibilityLabel="Search the library by title"
              />
            ) : null}
          </View>
        }
        ListEmptyComponent={
          videos == null ? (
            <LoadingView label="Loading videos…" />
          ) : search.trim() ? (
            <EmptyState
              title="No matches"
              message="No recording's title matches that search."
            />
          ) : (
            <EmptyState
              title="No recordings yet"
              message="Add the first samagam with the Add video button above. Drafts stay hidden from the public feed until you publish them."
            />
          )
        }
      />

      {/* ── Make LIVE sheet (P0-5): presenter + the start confirm ── */}
      <Modal
        visible={liveFor != null}
        transparent
        animationType="slide"
        onRequestClose={() => setLiveFor(null)}
      >
        <View style={styles.backdrop}>
          <Pressable
            style={styles.backdropFill}
            onPress={() => setLiveFor(null)}
            accessibilityRole="button"
            accessibilityLabel="Close"
          />
          <View style={styles.sheet}>
            <View style={styles.handle} />
            {liveFor ? (
              <>
                <View style={styles.sheetVideoRow}>
                  {liveFor.thumbnail_url ? (
                    <Image source={{ uri: liveFor.thumbnail_url }} style={styles.sheetThumb} />
                  ) : (
                    <View style={[styles.sheetThumb, styles.thumbEmpty]} />
                  )}
                  <Text style={styles.sheetVideoTitle} numberOfLines={2}>
                    {liveFor.title}
                  </Text>
                </View>
                <Text style={styles.help}>
                  {liveFor.duration_seconds != null
                    ? `It will play now as a session, for its full length (${formatDuration(liveFor.duration_seconds)}), and show as NOW PLAYING.`
                    : 'It will play now as a session and show as NOW PLAYING. Its length is not measured yet — it is measured when the session is created, and a session cannot start until its real length is known.'}
                </Text>
                {liveStartedAtIso == null ? (
                  <Pressable
                    style={styles.startedAtRow}
                    onPress={() => {
                      setLiveStartedAtIso(new Date().toISOString());
                      setLiveStartError(null);
                    }}
                    accessibilityRole="button"
                    accessibilityLabel="Samagam started earlier — set its start time"
                  >
                    <MaterialIcons name="history" size={18} color={colors.textSecondary} />
                    <Text style={styles.startedAtText}>
                      Samagam started earlier — set its start time
                    </Text>
                  </Pressable>
                ) : (
                  <>
                    <DateTimeField
                      label="Samagam started at"
                      value={liveStartedAtIso}
                      onChange={(iso) => {
                        setLiveStartedAtIso(iso);
                        const endIso =
                          liveFor.duration_seconds != null
                            ? new Date(
                                Date.parse(iso) + liveFor.duration_seconds * 1000,
                              ).toISOString()
                            : null;
                        setLiveStartError(
                          sessionStartVerdict(iso, endIso, Date.now()).problem,
                        );
                      }}
                    />
                    <Text style={styles.help}>
                      {liveFor.duration_seconds != null
                        ? `Ends ${formatDateTimeHuman(new Date(Date.parse(liveStartedAtIso) + liveFor.duration_seconds * 1000).toISOString())} — the recording's real length. The session counts from the time above, so everyone joining is at the live position.`
                        : 'The session counts from the time above, so everyone joining is at the live position.'}
                    </Text>
                    {liveStartError ? (
                      <Text style={styles.sheetError}>{liveStartError}</Text>
                    ) : null}
                    <Pressable
                      style={styles.cancelRow}
                      onPress={() => {
                        setLiveStartedAtIso(null);
                        setLiveStartError(null);
                      }}
                      accessibilityRole="button"
                    >
                      <Text style={styles.cancelText}>Use Now instead</Text>
                    </Pressable>
                  </>
                )}
                <PresenterRow
                  pick={effectiveLivePick(liveFor)}
                  video={liveFor}
                  adminAvatarUrl={ctx.profile.avatar_url ?? null}
                  onPress={() => setPresenterContext({ video: liveFor, from: 'live' })}
                />
                <Pressable
                  style={styles.startLiveButton}
                  onPress={() => {
                    if (liveStartError) return;
                    const target = liveFor;
                    const pick = effectiveLivePick(target);
                    const startedAt = liveStartedAtIso;
                    setLiveFor(null);
                    setLiveStartedAtIso(null);
                    setLiveStartError(null);
                    void onGoLive(target, pick, startedAt);
                  }}
                  accessibilityRole="button"
                  accessibilityLabel="Start LIVE now"
                >
                  <Text style={styles.startLiveText}>Start LIVE now</Text>
                </Pressable>
                <Pressable
                  style={styles.cancelRow}
                  onPress={() => setLiveFor(null)}
                  accessibilityRole="button"
                >
                  <Text style={styles.cancelText}>Cancel</Text>
                </Pressable>
              </>
            ) : null}
          </View>
        </View>
      </Modal>

      {/* ── More sheet (P0-3): menu / category / schedule ── */}
      <Modal visible={moreFor != null} transparent animationType="slide" onRequestClose={closeMore}>
        <View style={styles.backdrop}>
          <Pressable
            style={styles.backdropFill}
            onPress={closeMore}
            accessibilityRole="button"
            accessibilityLabel="Close"
          />
          <View style={styles.sheet}>
            <View style={styles.handle} />
            {moreFor && moreMode === 'menu' ? (
              <>
                <Text style={styles.sheetTitle} numberOfLines={1}>
                  {moreFor.title}
                </Text>
                {sheetRow('person', 'Presented by…', () =>
                  setPresenterContext({ video: moreFor, from: 'row' }),
                )}
                {sheetRow('event', 'Schedule…', () => openScheduleSheet(moreFor))}
                {sheetRow('label', 'Category…', () => setMoreMode('category'))}
                {moreFor.youtube_video_id &&
                isCustomThumbnail(moreFor.thumbnail_url, moreFor.youtube_video_id)
                  ? sheetRow('image', "Use YouTube's picture", () => {
                      const target = moreFor;
                      closeMore();
                      resetThumbnail(target);
                    })
                  : null}
                <View style={styles.sheetDelete}>
                  <ConfirmButton
                    title="Delete"
                    confirmTitle="Tap again to delete"
                    disabled={busyId === moreFor.id}
                    onConfirm={() => {
                      const target = moreFor;
                      closeMore();
                      void runRowAction(
                        target,
                        () => deleteVideo(target, ctx.userId),
                        `Deleted: "${target.title}"`,
                      );
                    }}
                  />
                </View>
                <Pressable style={styles.cancelRow} onPress={closeMore} accessibilityRole="button">
                  <Text style={styles.cancelText}>Cancel</Text>
                </Pressable>
              </>
            ) : null}

            {moreFor && moreMode === 'category' ? (
              <>
                <Text style={styles.sheetTitle}>Category</Text>
                {[null, ...categories.map((c) => c.id)].map((id) => {
                  const label = id == null ? 'No category' : categoryName(id);
                  const selected = moreFor.category_id === id;
                  return (
                    <Pressable
                      key={id ?? 'none'}
                      style={styles.sheetRow}
                      onPress={() => {
                        const target = moreFor;
                        closeMore();
                        void runRowAction(
                          target,
                          () => setVideoCategory(target, id, id == null ? null : label, ctx.userId),
                          `Category set to ${label}: "${target.title}"`,
                        );
                      }}
                      accessibilityRole="radio"
                      accessibilityState={{ selected }}
                    >
                      <MaterialIcons
                        name={selected ? 'check-circle' : 'radio-button-unchecked'}
                        size={22}
                        color={selected ? colors.accent : colors.textSecondary}
                      />
                      <Text style={styles.sheetRowLabel}>{label}</Text>
                    </Pressable>
                  );
                })}
                {categories.length === 0 ? (
                  <Text style={styles.help}>
                    No categories exist yet — create them on the Categories screen.
                  </Text>
                ) : null}
                <Pressable
                  style={styles.cancelRow}
                  onPress={() => setMoreMode('menu')}
                  accessibilityRole="button"
                >
                  <Text style={styles.cancelText}>Back</Text>
                </Pressable>
              </>
            ) : null}

            {moreFor && moreMode === 'schedule' ? (
              <>
                <Text style={styles.sheetTitle}>Schedule this recording</Text>
                <Text style={styles.help} numberOfLines={2}>
                  {moreFor.title}
                </Text>
                <DateTimeField
                  label="Starts"
                  value={sheetStartIso}
                  onChange={(iso) => {
                    setSheetStartIso(iso);
                    setSheetError(null);
                  }}
                />
                <Text style={styles.help}>
                  A start time that has already passed is fine — the session is LIVE right
                  away, counting from that time, as long as the recording would still be
                  playing.
                </Text>
                <Text style={styles.help}>
                  {moreFor.duration_seconds != null
                    ? `Ends ${formatDateTimeHuman(new Date(Date.parse(sheetStartIso) + moreFor.duration_seconds * 1000).toISOString())} — the recording's real length.`
                    : "The end is the start plus the recording's real length, measured when the session is created."}
                </Text>
                <PresenterRow
                  pick={sheetPick}
                  video={moreFor}
                  adminAvatarUrl={ctx.profile.avatar_url ?? null}
                  onPress={() => setPresenterContext({ video: moreFor, from: 'schedule' })}
                />
                {sheetError ? <Text style={styles.sheetError}>{sheetError}</Text> : null}
                <AdminButton
                  title={sheetBusy ? 'Scheduling…' : 'Schedule'}
                  variant="primary"
                  disabled={sheetBusy}
                  onPress={() => void onScheduleFromSheet(moreFor)}
                />
                <Pressable
                  style={styles.cancelRow}
                  onPress={() => setMoreMode('menu')}
                  accessibilityRole="button"
                >
                  <Text style={styles.cancelText}>Back</Text>
                </Pressable>
              </>
            ) : null}
          </View>
        </View>
      </Modal>

      <PresenterPickerSheet
        visible={presenterContext != null}
        onClose={() => setPresenterContext(null)}
        value={
          presenterContext == null
            ? 'original'
            : presenterContext.from === 'row'
              ? presenterPickForVideo(presenterContext.video)
              : presenterContext.from === 'live'
                ? effectiveLivePick(presenterContext.video)
                : sheetPick
        }
        onPick={(pick) => {
          if (presenterContext) handlePresenterPick(presenterContext, pick);
        }}
        adminAvatarUrl={ctx.profile.avatar_url ?? null}
        originalTitle={presenterContext?.video.channel_title ?? null}
        showOriginal={
          presenterContext == null ||
          presenterContext.from !== 'row' ||
          presenterContext.video.source !== 'hosted' ||
          presenterPickForVideo(presenterContext.video) === 'original'
        }
      />
      <ThumbnailCropSheet
        source={cropFor?.source ?? null}
        onCancel={() => setCropFor(null)}
        onDone={(dataUri, hqDataUri) => {
          const target = cropFor;
          setCropFor(null);
          if (!target) return;
          void runRowAction(
            target.video,
            async () => {
              await setVideoThumbnail(target.video.id, dataUri, ctx.userId, hqDataUri);
              return { ...target.video, thumbnail_url: dataUri };
            },
            `Thumbnail saved — cards for "${target.video.title}" will show your photo.`,
          );
        }}
      />
    </>
  );
}

/** Admin — Videos: the library. Rows carry two primary actions
 *  (Go LIVE / Publish) plus a More sheet (Presented by, Schedule,
 *  Category, picture, Delete); the thumbnail picture and the title
 *  are themselves the edit buttons (spec P0-3). */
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
  undoRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  undoText: { flex: 1 },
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
  thumbWrap: { position: 'relative' },
  thumb: { width: 120, height: 68, borderRadius: radii.badge, backgroundColor: colors.surfaceVariant },
  thumbEmpty: { backgroundColor: colors.surfaceVariant },
  thumbBadge: {
    position: 'absolute',
    right: 4,
    bottom: 4,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    backgroundColor: 'rgba(0,0,0,0.65)',
    borderRadius: radii.pill,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  thumbBadgeText: { fontSize: 10, fontWeight: '600', color: '#FFFFFF' },
  cardText: { flex: 1, gap: spacing.xs },
  title: { ...typography.cardTitle, color: colors.text },
  meta: { ...typography.metadata, color: colors.textSecondary },
  presenterLine: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  presenterAvatar: { width: 18, height: 18, borderRadius: 9, backgroundColor: colors.surfaceVariant },
  presenterAvatarFallback: { alignItems: 'center', justifyContent: 'center' },
  presenterAvatarLetter: { fontSize: 9, fontWeight: '700', color: colors.textSecondary },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm, alignItems: 'center' },
  moreButton: {
    width: 44,
    height: 44,
    borderRadius: radii.pill,
    backgroundColor: colors.surfaceVariant,
    alignItems: 'center',
    justifyContent: 'center',
  },
  picker: {
    gap: spacing.sm,
    borderTopWidth: 1,
    borderTopColor: colors.border,
    paddingTop: spacing.md,
  },
  pickerLabel: { ...typography.chip, color: colors.text },
  pickerOptions: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  // Sheets (Make LIVE + More) — the CardActionSheet visual pattern.
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end' },
  backdropFill: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 },
  sheet: {
    zIndex: 1,
    backgroundColor: colors.surface,
    borderTopLeftRadius: radii.card,
    borderTopRightRadius: radii.card,
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.xxl,
    paddingTop: spacing.sm,
    gap: spacing.md,
  },
  handle: {
    alignSelf: 'center',
    width: 36,
    height: 4,
    borderRadius: radii.pill,
    backgroundColor: colors.border,
  },
  sheetTitle: { ...typography.sectionTitle, color: colors.text },
  sheetVideoRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  sheetThumb: { width: 96, height: 54, borderRadius: radii.badge, backgroundColor: colors.surfaceVariant },
  sheetVideoTitle: { ...typography.cardTitle, color: colors.text, flex: 1 },
  sheetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.lg,
    minHeight: 52,
    paddingVertical: spacing.sm,
  },
  sheetRowLabel: { fontSize: 15, fontWeight: '500', color: colors.text, flex: 1 },
  sheetDelete: { alignItems: 'flex-start' },
  sheetError: { ...typography.body, color: colors.danger },
  startLiveButton: {
    backgroundColor: colors.accent,
    borderRadius: radii.pill,
    minHeight: 52,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: spacing.lg,
  },
  startLiveText: { ...typography.chip, color: '#FFFFFF', fontSize: 15 },
  cancelRow: { minHeight: 48, alignItems: 'center', justifyContent: 'center' },
  cancelText: { ...typography.chip, color: colors.textSecondary },
  startedAtRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    minHeight: 40,
  },
  startedAtText: { ...typography.chip, color: colors.textSecondary },
});
