import { useFocusEffect } from '@react-navigation/native';
import * as ImagePicker from 'expo-image-picker';
import React, { useCallback, useMemo, useState } from 'react';
import { Image, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { EmptyState } from '../../../components/common/EmptyState';
import { useServerClock } from '../../sessions/hooks/useServerClock';
import { deriveStatus, sessionControlOf } from '../../sessions/stateMachine';
import { spacing, typography, useTheme, type ThemeColors } from '../../../theme';
import type { SessionStatus, Video } from '../../../types/database';
import {
  cancelSession,
  controlSession,
  createSession,
  createSessionTemplate,
  deleteSessionTemplate,
  isSessionControlUnavailable,
  isTemplatesUnavailable,
  listPublishedVideos,
  listSessionsWithVideo,
  endSessionNow,
  listSessionTemplates,
  listTemplateSessions,
  resolveVideoForQuickCreate,
  setSessionTemplateActive,
  setVideoChannel,
  setVideoDescription,
  setVideoPublishState,
  setVideoThumbnail,
  updateSessionTitle,
  updateVideoTitle,
  type SessionTemplateWithVideo,
  type SessionWithVideo,
} from '../adminService';
import { shareContent, shareFeedback } from '../../../lib/share';
import { sessionShareUrl } from '../../../navigation/linking';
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
  AdminScroll,
  Chip,
  ConfirmButton,
  ErrorBanner,
  LoadingView,
  SESSION_STATUS_LABEL,
  SectionTitle,
  createAdminStyles,
  formatDateTime,
  formatDuration,
  sessionStatusTone,
  friendlyError,
} from '../components/AdminUi';

const STATUS_ORDER: SessionStatus[] = ['now_playing', 'upcoming', 'completed', 'cancelled'];

function todayLocalDate(): string {
  const d = new Date();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}

/** Auto-format while typing (audit C9): digits only, separators
 *  inserted — 20261128 → "2026-11-28", 1600 → "16:00". Removes the
 *  whole class of "wrong separator" errors on the daily-use form. */
function maskDate(value: string): string {
  const d = value.replace(/\D/g, '').slice(0, 8);
  if (d.length <= 4) return d;
  if (d.length <= 6) return `${d.slice(0, 4)}-${d.slice(4)}`;
  return `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}`;
}

function maskTime(value: string): string {
  const d = value.replace(/\D/g, '').slice(0, 4);
  if (d.length <= 2) return d;
  return `${d.slice(0, 2)}:${d.slice(2)}`;
}

/** Combine a YYYY-MM-DD date and HH:MM time (device-local) into an ISO string. */
function toIso(dateStr: string, timeStr: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr) || !/^\d{2}:\d{2}$/.test(timeStr)) return null;
  const [y, mo, da] = dateStr.split('-').map(Number);
  const [h, mi] = timeStr.split(':').map(Number);
  if (h > 23 || mi > 59) return null;
  const d = new Date(`${dateStr}T${timeStr}:00`);
  if (Number.isNaN(d.getTime())) return null;
  // Round-trip check: JS silently rolls 30 Feb → 2 Mar; reject that.
  if (d.getFullYear() !== y || d.getMonth() + 1 !== mo || d.getDate() !== da) return null;
  return d.toISOString();
}

/** Split an ISO instant back into local YYYY-MM-DD / HH:MM fields. */
function splitLocal(iso: string): { date: string; time: string } {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    time: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
  };
}

/** Weekday labels in Postgres dow numbering (0 = Sunday … 6 = Saturday). */
const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** '04:00:00' (as stored) → '04:00' for display. */
function shortTime(localTime: string): string {
  return localTime.slice(0, 5);
}

/** Human summary of a template's weekday set: null/empty = every day. */
function weekdaySummary(weekdays: number[] | null): string {
  if (!weekdays || weekdays.length === 0) return 'Every day';
  return [...weekdays]
    .sort((a, b) => a - b)
    .map((d) => WEEKDAY_LABELS[d] ?? String(d))
    .join(' · ');
}

function SessionsContent({ ctx }: { ctx: AdminContext }) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const adminStyles = useMemo(() => createAdminStyles(colors), [colors]);
  // Server-clock tick (30s): the list below groups sessions by their
  // EFFECTIVE (derived) status, so a session whose start time arrives
  // moves UPCOMING → NOW PLAYING here on its own — the stored status
  // column is only ever written at create ('upcoming') / cancel time
  // and would otherwise leave this screen permanently stale.
  const { nowMs } = useServerClock(30_000);
  const [sessions, setSessions] = useState<SessionWithVideo[] | null>(null);
  const [publishedVideos, setPublishedVideos] = useState<Video[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  // Create-form state
  const [videoId, setVideoId] = useState<string | null>(null);
  // Full-form channel pick (APK v3 item 8, user 30 Nov 2026): the
  // Quick Create picker existed since v82, but this full form's
  // createSession never passed a channel — same picker, same
  // 'original' default, wired through createSession's channel args.
  // Presenter everywhere (user, 30 Nov 2026): the pick may also be
  // 'admin' — the session is presented by the admin ("Uploaded by
  // Admin" + their DP on every surface), as in the Hosted flow.
  const [formChannelPick, setFormChannelPick] = useState<string>('original');
  const pickedFormChannel = (video: Video) =>
    formChannelPick === ADMIN_PRESENTER_CHANNEL_ID
      ? { channelId: ADMIN_PRESENTER_CHANNEL_ID, channelTitle: ADMIN_PRESENTER_TITLE }
      : formChannelPick === 'original'
        ? { channelId: video.channel_id ?? null, channelTitle: video.channel_title ?? null }
        : (() => {
            const found = APP_REGISTRY_CHANNELS.find((c) => c.youtubeChannelId === formChannelPick);
            return found
              ? { channelId: found.youtubeChannelId, channelTitle: found.title }
              : { channelId: video.channel_id ?? null, channelTitle: video.channel_title ?? null };
          })();
  const [title, setTitle] = useState('');
  const [startDate, setStartDate] = useState(todayLocalDate());
  const [startTime, setStartTime] = useState('');
  const [endDate, setEndDate] = useState('');
  const [endTime, setEndTime] = useState('');
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  // "Now" for the future-start check, refreshed on focus and each
  // minute — kept in state so validation stays a pure function of it.
  const [nowTs, setNowTs] = useState(0);

  // Quick-create state (user order, 29 Nov 2026): the SIMPLE path —
  // paste a link, see the video, pick a date/time, one button. The
  // full scheduling form below stays for the cases that need it.
  const [quickUrl, setQuickUrl] = useState('');
  const [quickVideo, setQuickVideo] = useState<Video | null>(null);
  const [quickTitle, setQuickTitle] = useState('');
  // Simple-flow completion (user spec, 29 Nov 2026): description is
  // edited in this same flow, and the END date/time is auto-filled
  // (start + the recording's length) but hand-editable — once the
  // admin touches the end fields, auto-fill leaves them alone.
  const [quickDesc, setQuickDesc] = useState('');
  const [quickEndDate, setQuickEndDate] = useState(todayLocalDate());
  const [quickEndTime, setQuickEndTime] = useState('16:00');
  const [quickEndTouched, setQuickEndTouched] = useState(false);
  // Channel pick (user, 29 Nov 2026): 'original' = the channel the
  // recording came from (the default); otherwise a registry
  // channel's YouTube id. The session is presented under the pick.
  // 'admin' (presenter everywhere, user 30 Nov 2026) presents it by
  // the admin — "Uploaded by Admin" + their DP, as in Hosted.
  const [quickChannelPick, setQuickChannelPick] = useState<string>('original');
  const pickedQuickChannel = (video: Video) =>
    quickChannelPick === ADMIN_PRESENTER_CHANNEL_ID
      ? { channelId: ADMIN_PRESENTER_CHANNEL_ID, channelTitle: ADMIN_PRESENTER_TITLE }
      : quickChannelPick === 'original'
        ? { channelId: video.channel_id ?? null, channelTitle: video.channel_title ?? null }
        : (() => {
            const found = APP_REGISTRY_CHANNELS.find((c) => c.youtubeChannelId === quickChannelPick);
            return found
              ? { channelId: found.youtubeChannelId, channelTitle: found.title }
              : { channelId: video.channel_id ?? null, channelTitle: video.channel_title ?? null };
          })();
  const [quickDate, setQuickDate] = useState(todayLocalDate());
  const [quickTime, setQuickTime] = useState('16:00');
  // Admin presenter (presenter everywhere): mirror the Hosted flow —
  // when the pick is 'admin', the sentinel is ALSO written,
  // best-effort, to the video row, so the Watch page and cards
  // present the admin too, not only the session surfaces.
  const applyAdminPresenterToVideo = async (video: Video, pick: string) => {
    if (pick !== ADMIN_PRESENTER_CHANNEL_ID) return;
    try {
      await setVideoChannel(video, ADMIN_PRESENTER_CHANNEL_ID, ADMIN_PRESENTER_TITLE, ctx.userId);
    } catch {
      // Session is what matters; the video row write is a bonus.
    }
  };
  // A picked custom thumbnail (compressed JPEG data URI), saved onto
  // the video when the session is created — same pipeline as the
  // Videos / Hosted screens.
  const [quickThumb, setQuickThumb] = useState<string | null>(null);
  const [quickBusy, setQuickBusy] = useState<'fetch' | 'create' | 'live' | 'save' | null>(null);
  const [quickError, setQuickError] = useState<string | null>(null);
  const [quickNotice, setQuickNotice] = useState<string | null>(null);

  useFocusEffect(
    useCallback(() => {
      setNowTs(Date.now());
      const t = setInterval(() => setNowTs(Date.now()), 60000);
      return () => clearInterval(t);
    }, []),
  );

  const load = useCallback(async () => {
    setError(null);
    try {
      const [sess, pubs] = await Promise.all([listSessionsWithVideo(), listPublishedVideos()]);
      setSessions(sess);
      setPublishedVideos(pubs);
    } catch (err) {
      setError(friendlyError(err));
    }
  }, []);

  // ── Recurring templates (Phase 6 §B, migration 0013) ─────────────
  // Loaded separately from the sessions list on purpose: until the
  // user applies 0013 the session_templates table does not exist,
  // and that must degrade to a plain "not enabled yet" panel — never
  // break the one-off scheduling this screen exists for.
  const [templates, setTemplates] = useState<SessionTemplateWithVideo[] | null>(null);
  const [templatesUnavailable, setTemplatesUnavailable] = useState(false);
  const [templateSessions, setTemplateSessions] = useState<SessionWithVideo[]>([]);
  const [tplVideoId, setTplVideoId] = useState<string | null>(null);
  const [tplTitle, setTplTitle] = useState('');
  const [tplTime, setTplTime] = useState('04:00');
  const [tplTimezone, setTplTimezone] = useState('Asia/Kolkata');
  const [tplWeekdays, setTplWeekdays] = useState<number[]>([]);
  const [tplWindow, setTplWindow] = useState('');
  const [tplBusy, setTplBusy] = useState(false);
  const [tplError, setTplError] = useState<string | null>(null);

  const loadTemplates = useCallback(async () => {
    try {
      const [tpls, tplSessions] = await Promise.all([
        listSessionTemplates(),
        listTemplateSessions(),
      ]);
      setTemplates(tpls);
      setTemplateSessions(tplSessions);
      setTemplatesUnavailable(false);
    } catch (err) {
      if (isTemplatesUnavailable(err)) {
        setTemplatesUnavailable(true);
        setTemplates([]);
        setTemplateSessions([]);
      } else {
        setError(friendlyError(err));
      }
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      void load();
      void loadTemplates();
    }, [load, loadTemplates]),
  );

  // Live validation + preview, computed from the fields as typed —
  // problems are shown BEFORE submit, not discovered after it.
  const schedule = useMemo(() => {
    const problems: string[] = [];
    const startIso = startTime.trim() ? toIso(startDate.trim(), startTime.trim()) : null;
    if (!startTime.trim()) {
      problems.push('Enter a start time.');
    } else if (!startIso) {
      problems.push('Start date/time is not a real date — use YYYY-MM-DD and HH:MM (24-hour).');
    } else if (nowTs > 0 && new Date(startIso).getTime() <= nowTs) {
      problems.push('Start must be in the future.');
    }
    let endIso: string | null = null;
    if (endDate.trim() || endTime.trim()) {
      endIso = toIso(endDate.trim() || startDate.trim(), endTime.trim());
      if (!endIso) {
        problems.push('End date/time is not a real date — use YYYY-MM-DD and HH:MM (24-hour).');
      } else if (startIso && endIso <= startIso) {
        problems.push('End must be after the start.');
      }
    }
    return { problems, startIso, endIso };
  }, [startDate, startTime, endDate, endTime, nowTs]);

  const fillEndPlus2h = useCallback(() => {
    if (!schedule.startIso) return;
    const end = new Date(new Date(schedule.startIso).getTime() + 2 * 60 * 60 * 1000);
    const parts = splitLocal(end.toISOString());
    setEndDate(parts.date);
    setEndTime(parts.time);
  }, [schedule.startIso]);

  const grouped = useMemo(() => {
    const map = new Map<SessionStatus, SessionWithVideo[]>();
    for (const status of STATUS_ORDER) map.set(status, []);
    for (const s of sessions ?? []) {
      // Group by the EFFECTIVE status derived from the server clock
      // (same state machine as the user-facing screens), not the raw
      // stored column — stored is written only at create/cancel.
      const effective = deriveStatus({
        storedStatus: s.status,
        scheduledStartAt: s.scheduled_start_at,
        scheduledEndAt: s.scheduled_end_at,
        durationSeconds: s.video?.duration_seconds ?? null,
        nowMs,
        // Admin live control counts here too (hosted sessions only):
        // a session held in an admin pause is still NOW PLAYING, not
        // completed, however far past its nominal end it is held.
        control: s.video?.source === 'hosted' ? sessionControlOf(s) : null,
      });
      map.get(effective)?.push(s);
    }
    return map;
  }, [sessions, nowMs]);

  const onCreate = async () => {
    // Same-frame double-tap guard: the button disables on `creating`,
    // but the disabled prop only applies after a re-render, so two
    // taps in one frame could both reach createSession (that is how
    // the twin 27 Nov 5:15 pm sessions were made, 4 s apart).
    if (creating) return;
    setFormError(null);
    setNotice(null);
    if (!videoId) {
      setFormError('Choose a published video first.');
      return;
    }
    const startIso = toIso(startDate.trim(), startTime.trim());
    if (!startIso) {
      setFormError('Enter the start date as YYYY-MM-DD and the start time as HH:MM (24-hour).');
      return;
    }
    if (new Date(startIso).getTime() <= Date.now()) {
      setFormError('Start must be in the future.');
      return;
    }
    let endIso: string | null = null;
    if (endDate.trim() || endTime.trim()) {
      endIso = toIso(endDate.trim() || startDate.trim(), endTime.trim());
      if (!endIso) {
        setFormError('Enter the end date as YYYY-MM-DD and the end time as HH:MM (24-hour).');
        return;
      }
      if (endIso <= startIso) {
        setFormError('End must be after the start.');
        return;
      }
    }
    setCreating(true);
    try {
      const selectedVideo = publishedVideos.find((v) => v.id === videoId) ?? null;
      if (selectedVideo) await applyAdminPresenterToVideo(selectedVideo, formChannelPick);
      const session = await createSession(
        {
          videoId,
          title: title.trim() ? title.trim() : null,
          scheduledStartAt: startIso,
          scheduledEndAt: endIso,
          ...(selectedVideo ? pickedFormChannel(selectedVideo) : {}),
        },
        ctx.userId,
      );
      const video = publishedVideos.find((v) => v.id === videoId) ?? null;
      setSessions((prev) => [
        {
          ...session,
          video: video
            ? {
                id: video.id,
                title: video.title,
                youtube_video_id: video.youtube_video_id,
                thumbnail_url: video.thumbnail_url,
                duration_seconds: video.duration_seconds,
                source: video.source ?? 'youtube',
              }
            : null,
        },
        ...(prev ?? []),
      ]);
      setTitle('');
      setStartTime('');
      setEndDate('');
      setEndTime('');
      // Clear the video + start date too (audit P2, 28 Nov 2026):
      // leaving them selected made a second tap an exact duplicate
      // of the session just created.
      setVideoId(null);
      setStartDate('');
      setNotice(
        `Session scheduled for ${formatDateTime(startIso)}. Use "Share app link" on its card below to send the sangat a link that opens this session in the app.`,
      );
    } catch (err) {
      setFormError(friendlyError(err));
    } finally {
      setCreating(false);
    }
  };

  // ── Quick create ─────────────────────────────────────────────────
  // Editing the link after a fetch discards the resolved video: the
  // preview on screen must always be the video the link points to.
  const onQuickUrlChange = (value: string) => {
    setQuickUrl(value);
    setQuickNotice(null);
    if (quickVideo) {
      setQuickVideo(null);
      setQuickThumb(null);
    }
  };

  // Auto end = start + the recording's length, split back into
  // local date/time parts for the (editable) end fields.
  const autoEndParts = (dateStr: string, timeStr: string, durationSeconds: number | null) => {
    const startIso = toIso(dateStr.trim(), timeStr.trim());
    if (!startIso || !durationSeconds) return null;
    const end = new Date(Date.parse(startIso) + durationSeconds * 1000);
    const pad = (n: number) => String(n).padStart(2, '0');
    return {
      date: `${end.getFullYear()}-${pad(end.getMonth() + 1)}-${pad(end.getDate())}`,
      time: `${pad(end.getHours())}:${pad(end.getMinutes())}`,
    };
  };
  const syncQuickEnd = (
    dateStr: string,
    timeStr: string,
    durationSeconds: number | null,
    touched: boolean,
  ) => {
    if (touched) return;
    const parts = autoEndParts(dateStr, timeStr, durationSeconds);
    if (parts) {
      setQuickEndDate(parts.date);
      setQuickEndTime(parts.time);
    }
  };
  const onQuickDateChange = (v: string) => {
    const d = maskDate(v);
    setQuickDate(d);
    syncQuickEnd(d, quickTime, quickVideo?.duration_seconds ?? null, quickEndTouched);
  };
  const onQuickTimeChange = (v: string) => {
    const t = maskTime(v);
    setQuickTime(t);
    syncQuickEnd(quickDate, t, quickVideo?.duration_seconds ?? null, quickEndTouched);
  };

  const onQuickFetch = async () => {
    if (quickBusy) return;
    const input = quickUrl.trim();
    setQuickError(null);
    setQuickNotice(null);
    if (!input) {
      setQuickError('Paste a YouTube link first.');
      return;
    }
    setQuickBusy('fetch');
    try {
      const { video, reused } = await resolveVideoForQuickCreate(input, ctx.userId);
      setQuickVideo(video);
      setQuickTitle(video.title);
      setQuickDesc(video.description ?? '');
      setQuickThumb(null);
      setQuickEndTouched(false);
      setQuickChannelPick('original');
      syncQuickEnd(quickDate, quickTime, video.duration_seconds, false);
      setQuickNotice(
        reused
          ? 'That video is already in the library — using the existing copy below.'
          : 'Video added to the library. Check it below, then create the session.',
      );
    } catch (err) {
      setQuickVideo(null);
      setQuickError(friendlyError(err));
    } finally {
      setQuickBusy(null);
    }
  };

  // Pick → CROP sheet (APK v3 item 9) → data URI held in quickThumb;
  // the photo is only SAVED (setVideoThumbnail) when the session is
  // created (applyQuickEdits). Same flow as AdminVideosScreen /
  // AdminHostedScreen.
  const [quickCropSource, setQuickCropSource] = useState<CropSource | null>(null);
  const onQuickPickThumb = async () => {
    const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!permission.granted) {
      setQuickError('Photo access is needed to choose a thumbnail.');
      return;
    }
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      quality: 1,
    });
    if (result.canceled || !result.assets?.[0]) return;
    try {
      setQuickCropSource(await resolveCropSource(result.assets[0]));
    } catch (err) {
      setQuickError(friendlyError(err));
    }
  };

  // Everything the admin changed in this one flow — recording title,
  // description, custom thumbnail — written to the video row itself,
  // so it shows the same everywhere (user spec, 29 Nov 2026).
  const applyQuickEdits = async (video: Video): Promise<Video> => {
    let v = video;
    const nextTitle = quickTitle.trim();
    if (nextTitle && nextTitle !== v.title) {
      v = await updateVideoTitle(v, nextTitle, ctx.userId);
    }
    if (quickDesc !== (v.description ?? '')) {
      v = await setVideoDescription(v, quickDesc, ctx.userId);
    }
    if (quickThumb) {
      await setVideoThumbnail(v.id, quickThumb, ctx.userId);
      v = { ...v, thumbnail_url: quickThumb };
    }
    return v;
  };

  const onQuickCreate = async () => {
    // Same-frame double-tap guard, same as the full form's onCreate.
    if (quickBusy || !quickVideo) return;
    setQuickError(null);
    setQuickNotice(null);
    const startIso = toIso(quickDate.trim(), quickTime.trim());
    if (!startIso) {
      setQuickError('Enter the date as YYYY-MM-DD and the time as HH:MM (24-hour).');
      return;
    }
    if (new Date(startIso).getTime() <= Date.now()) {
      setQuickError('Start must be in the future — pick a later date or time.');
      return;
    }
    // End: the admin's fields win (auto-filled from the recording's
    // length, hand-editable). Fall back to the auto value if the
    // fields were somehow cleared.
    const endIso =
      toIso(quickEndDate.trim(), quickEndTime.trim()) ??
      (quickVideo.duration_seconds
        ? new Date(Date.parse(startIso) + quickVideo.duration_seconds * 1000).toISOString()
        : null);
    if (endIso && Date.parse(endIso) <= Date.parse(startIso)) {
      setQuickError('The end must be after the start — check the end date/time.');
      return;
    }
    setQuickBusy('create');
    try {
      let video = quickVideo;
      // Sessions only show for published videos, so publishing is
      // part of this one tap — not a separate trip to the Videos
      // screen.
      if (video.publish_state !== 'published') {
        video = await setVideoPublishState(video, 'published', ctx.userId);
      }
      video = await applyQuickEdits(video);
      await applyAdminPresenterToVideo(video, quickChannelPick);
      const session = await createSession(
        {
          videoId: video.id,
          title: null,
          scheduledStartAt: startIso,
          scheduledEndAt: endIso,
          ...pickedQuickChannel(video),
        },
        ctx.userId,
      );
      const videoRef = {
        id: video.id,
        title: video.title,
        youtube_video_id: video.youtube_video_id,
        thumbnail_url: video.thumbnail_url,
        duration_seconds: video.duration_seconds,
        source: video.source ?? 'youtube',
      };
      setSessions((prev) => [{ ...session, video: videoRef }, ...(prev ?? [])]);
      setPublishedVideos((prev) =>
        prev.some((v) => v.id === video.id)
          ? prev.map((v) => (v.id === video.id ? video : v))
          : [video, ...prev],
      );
      // Success line lives in the quick panel itself (the shared
      // notice renders below the full form — too far from the tap).
      setQuickNotice(
        `Session created — UPCOMING, starts ${formatDateTime(startIso)}${endIso ? `, ends ${formatDateTime(endIso)}` : ''}.`,
      );
      // Reset the panel clean, ready for the next link.
      setQuickUrl('');
      setQuickVideo(null);
      setQuickTitle('');
      setQuickDesc('');
      setQuickThumb(null);
      setQuickEndTouched(false);
      setQuickDate(todayLocalDate());
      setQuickTime('16:00');
    } catch (err) {
      setQuickError(friendlyError(err));
    } finally {
      setQuickBusy(null);
    }
  };

  // GO LIVE from Quick Create (user, 29 Nov 2026): same one-tap path
  // as onQuickCreate — publish + thumbnail — but the session starts
  // THIS moment; no date/time to fill. The scheduled Create session
  // button stays for sessions planned ahead.
  const onQuickGoLive = async () => {
    if (quickBusy || !quickVideo) return;
    setQuickError(null);
    setQuickNotice(null);
    setQuickBusy('live');
    try {
      let video = quickVideo;
      if (video.publish_state !== 'published') {
        video = await setVideoPublishState(video, 'published', ctx.userId);
      }
      video = await applyQuickEdits(video);
      await applyAdminPresenterToVideo(video, quickChannelPick);
      const startIso = new Date().toISOString();
      const endIso = video.duration_seconds
        ? new Date(Date.parse(startIso) + video.duration_seconds * 1000).toISOString()
        : null;
      const session = await createSession(
        {
          videoId: video.id,
          title: null,
          scheduledStartAt: startIso,
          scheduledEndAt: endIso,
          ...pickedQuickChannel(video),
        },
        ctx.userId,
      );
      const videoRef = {
        id: video.id,
        title: video.title,
        youtube_video_id: video.youtube_video_id,
        thumbnail_url: video.thumbnail_url,
        duration_seconds: video.duration_seconds,
        source: video.source ?? 'youtube',
      };
      setSessions((prev) => [{ ...session, video: videoRef }, ...(prev ?? [])]);
      setPublishedVideos((prev) =>
        prev.some((v) => v.id === video.id)
          ? prev.map((v) => (v.id === video.id ? video : v))
          : [video, ...prev],
      );
      setQuickNotice(`LIVE now: "${video.title}" — playing as a session from this moment.`);
      setQuickUrl('');
      setQuickVideo(null);
      setQuickTitle('');
      setQuickDesc('');
      setQuickThumb(null);
      setQuickEndTouched(false);
    } catch (err) {
      setQuickError(friendlyError(err));
    } finally {
      setQuickBusy(null);
    }
  };

  // SAVE (draft) — the flow's other ending (user spec, 29 Nov 2026):
  // the recording + every edit is saved to the library as a draft;
  // no session is created. Publish / schedule / Go LIVE can all
  // happen later from Admin → Videos.
  const onQuickSaveDraft = async () => {
    if (quickBusy || !quickVideo) return;
    setQuickError(null);
    setQuickNotice(null);
    setQuickBusy('save');
    try {
      const video = await applyQuickEdits(quickVideo);
      setQuickNotice(
        video.publish_state === 'published'
          ? `Saved: "${video.title}" — it was already public; your edits are saved.`
          : `Saved as draft: "${video.title}" — publish, schedule or Go LIVE any time from Admin → Videos.`,
      );
      setQuickUrl('');
      setQuickVideo(null);
      setQuickTitle('');
      setQuickDesc('');
      setQuickThumb(null);
      setQuickEndTouched(false);
    } catch (err) {
      setQuickError(friendlyError(err));
    } finally {
      setQuickBusy(null);
    }
  };

  const onEndNow = async (session: SessionWithVideo) => {
    setBusyId(session.id);
    setError(null);
    setNotice(null);
    try {
      await endSessionNow(session, ctx.userId);
      setSessions((prev) =>
        (prev ?? []).map((s) =>
          s.id === session.id ? { ...s, scheduled_end_at: new Date().toISOString() } : s,
        ),
      );
      setNotice('Session ended — it now reads COMPLETED.');
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setBusyId(null);
    }
  };

  // Edit-title state (Phase 13): which session's title is being
  // edited + the draft text. The create form always had a title
  // field; existing sessions previously could not be retitled at all
  // (their cards only offered Cancel).
  const [editingTitleId, setEditingTitleId] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState('');

  const onSaveTitle = async (session: SessionWithVideo) => {
    setBusyId(session.id);
    setError(null);
    setNotice(null);
    try {
      const next = titleDraft.trim() ? titleDraft.trim() : null;
      await updateSessionTitle(session, next, ctx.userId);
      setSessions((prev) =>
        (prev ?? []).map((s) => (s.id === session.id ? { ...s, title: next } : s)),
      );
      setEditingTitleId(null);
      setNotice(
        next
          ? `Session title updated to "${next}".`
          : 'Session title cleared — the recording title will be shown.',
      );
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setBusyId(null);
    }
  };

  // Share the session's app link (Phase 13): the deep link that
  // opens THIS app on the session (…/session/<id>) — the admin sends
  // it to the sangat instead of a YouTube link.
  const onShareSession = async (session: SessionWithVideo) => {
    const outcome = await shareContent(
      session.title ?? session.video?.title ?? 'Samagam',
      sessionShareUrl(session.id),
    );
    const feedback = shareFeedback(outcome);
    if (feedback) setNotice(feedback);
  };

  const onCancel = async (session: SessionWithVideo) => {
    setBusyId(session.id);
    setError(null);
    setNotice(null);
    try {
      await cancelSession(session, ctx.userId);
      setSessions((prev) =>
        (prev ?? []).map((s) => (s.id === session.id ? { ...s, status: 'cancelled' } : s)),
      );
      setNotice('Session cancelled.');
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setBusyId(null);
    }
  };

  // ── Live control (Phase 6 §C, migration 0015) ────────────────────
  // Pause / resume / seek for a HOSTED session that is playing now.
  // The RPC does every check server-side (admin, live, clamps); this
  // handler only calls it and reports honestly. Until 0015 is
  // applied the RPC does not exist — that answer is a notice, not an
  // error: the feature is simply not enabled yet.
  const onControl = async (
    session: SessionWithVideo,
    action: 'pause' | 'resume' | 'seek',
    deltaSeconds: number | null = null,
  ) => {
    setBusyId(session.id);
    setError(null);
    setNotice(null);
    try {
      await controlSession(session.id, action, deltaSeconds, ctx.userId);
      await load();
      setNotice(
        action === 'pause'
          ? 'Session paused — every viewer is held at the same position.'
          : action === 'resume'
            ? 'Session resumed — playback continues from the held position for everyone.'
            : `Session position shifted by ${deltaSeconds ?? 0} seconds for everyone.`,
      );
    } catch (err) {
      if (isSessionControlUnavailable(err)) {
        setNotice(
          'Live control is not enabled yet — migration 0015_session_control.sql still needs to be applied in the Supabase SQL Editor.',
        );
      } else {
        setError(friendlyError(err));
      }
    } finally {
      setBusyId(null);
    }
  };

  // ── Template handlers ────────────────────────────────────────────
  const toggleTplWeekday = (dow: number) => {
    setTplWeekdays((prev) =>
      prev.includes(dow) ? prev.filter((d) => d !== dow) : [...prev, dow].sort((a, b) => a - b),
    );
  };

  const onCreateTemplate = async () => {
    if (tplBusy) return;
    setTplError(null);
    setNotice(null);
    if (!tplVideoId) {
      setTplError('Choose a published video first.');
      return;
    }
    if (!/^\d{2}:\d{2}$/.test(tplTime.trim())) {
      setTplError('Enter the daily time as HH:MM (24-hour).');
      return;
    }
    const [hh, mm] = tplTime.trim().split(':').map(Number);
    if (hh > 23 || mm > 59) {
      setTplError('Enter the daily time as HH:MM (24-hour).');
      return;
    }
    let windowMinutes: number | null = null;
    if (tplWindow.trim()) {
      const parsed = Number(tplWindow.trim());
      if (!Number.isInteger(parsed) || parsed <= 0) {
        setTplError('Window must be a whole number of minutes (or blank).');
        return;
      }
      windowMinutes = parsed;
    }
    if (!tplTimezone.trim()) {
      setTplError('Enter a timezone (IANA name, e.g. Asia/Kolkata).');
      return;
    }
    setTplBusy(true);
    try {
      await createSessionTemplate(
        {
          videoId: tplVideoId,
          title: tplTitle.trim() ? tplTitle.trim() : null,
          localTime: tplTime.trim(),
          timezone: tplTimezone.trim(),
          weekdays: tplWeekdays.length > 0 ? tplWeekdays : null,
          windowMinutes,
        },
        ctx.userId,
      );
      setTplTitle('');
      setTplWindow('');
      setTplVideoId(null);
      await loadTemplates();
      setNotice(
        'Recurring session saved. Its upcoming sessions appear on the calendar automatically (the materialiser runs every 30 minutes once pg_cron is enabled).',
      );
    } catch (err) {
      setTplError(friendlyError(err));
    } finally {
      setTplBusy(false);
    }
  };

  const onToggleTemplate = async (template: SessionTemplateWithVideo) => {
    setBusyId(template.id);
    setError(null);
    setNotice(null);
    try {
      await setSessionTemplateActive(template, !template.active, ctx.userId);
      await loadTemplates();
      setNotice(
        template.active
          ? 'Recurring session deactivated — no new sessions will be created from it.'
          : 'Recurring session activated.',
      );
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setBusyId(null);
    }
  };

  const onDeleteTemplate = async (template: SessionTemplateWithVideo) => {
    setBusyId(template.id);
    setError(null);
    setNotice(null);
    try {
      await deleteSessionTemplate(template, ctx.userId);
      await loadTemplates();
      setNotice(
        'Recurring session deleted. Sessions it already created stay on the calendar (cancel them individually if needed).',
      );
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setBusyId(null);
    }
  };

  // Materialised sessions still ahead of us (derived, server clock) —
  // what the sangat will actually get from the templates.
  const upcomingTemplateSessions = useMemo(
    () =>
      templateSessions.filter((s) => {
        const effective = deriveStatus({
          storedStatus: s.status,
          scheduledStartAt: s.scheduled_start_at,
          scheduledEndAt: s.scheduled_end_at,
          durationSeconds: s.video?.duration_seconds ?? null,
          nowMs,
          control: s.video?.source === 'hosted' ? sessionControlOf(s) : null,
        });
        return effective === 'upcoming' || effective === 'now_playing';
      }),
    [templateSessions, nowMs],
  );

  return (
    <AdminScroll>
      <View style={styles.form}>
        <SectionTitle>Quick create — paste a link</SectionTitle>
        <Text style={styles.help}>
          The one simple flow: paste a link → Fetch brings the title, length and thumbnail →
          fix the title, description or thumbnail right here → pick the start (the end is
          filled automatically from the length — change it only if you want) → finish with
          Publish, Go LIVE now, or Save as draft. No other screen, nothing else to fill.
        </Text>

        <Text style={adminStyles.fieldLabel}>YouTube link</Text>
        <TextInput
          style={adminStyles.input}
          value={quickUrl}
          onChangeText={onQuickUrlChange}
          placeholder="https://youtu.be/…"
          placeholderTextColor={colors.textSecondary}
          autoCapitalize="none"
          autoCorrect={false}
          accessibilityLabel="YouTube link"
        />
        <AdminButton
          title={quickBusy === 'fetch' ? 'Fetching…' : 'Fetch video'}
          variant="primary"
          disabled={quickBusy != null || !quickUrl.trim()}
          onPress={() => void onQuickFetch()}
        />

        {quickError ? <ErrorBanner message={quickError} /> : null}
        {quickNotice ? <Text style={styles.notice}>{quickNotice}</Text> : null}

        {quickVideo ? (
          <>
            <View style={styles.quickPreview}>
              {(quickThumb ?? quickVideo.thumbnail_url) ? (
                <Image
                  source={{ uri: (quickThumb ?? quickVideo.thumbnail_url) as string }}
                  style={styles.quickThumb}
                />
              ) : (
                <View style={[styles.quickThumb, styles.quickThumbEmpty]} />
              )}
              <View style={styles.quickMeta}>
                <Text style={styles.cardTitle} numberOfLines={2}>
                  {quickTitle.trim() ? quickTitle : quickVideo.title}
                </Text>
                <Text style={styles.meta}>
                  Length {formatDuration(quickVideo.duration_seconds)}
                  {quickVideo.publish_state !== 'published'
                    ? ' · will be published when you create the session'
                    : ''}
                </Text>
                {quickThumb ? (
                  <Text style={styles.meta}>Custom thumbnail chosen — saved on create.</Text>
                ) : null}
              </View>
            </View>

            <View style={styles.actions}>
              <AdminButton
                title={quickThumb ? 'Change thumbnail photo' : 'Change thumbnail (optional)'}
                disabled={quickBusy != null}
                onPress={() => void onQuickPickThumb()}
              />
              {quickThumb ? (
                <AdminButton
                  title="Remove custom thumbnail"
                  disabled={quickBusy != null}
                  onPress={() => setQuickThumb(null)}
                />
              ) : null}
            </View>

            <Text style={adminStyles.fieldLabel}>Recording title</Text>
            <TextInput
              style={adminStyles.input}
              value={quickTitle}
              onChangeText={setQuickTitle}
              placeholder={quickVideo.title}
              placeholderTextColor={colors.textSecondary}
              accessibilityLabel="Recording title"
            />

            <Text style={adminStyles.fieldLabel}>Description (shown under the video)</Text>
            <TextInput
              style={[adminStyles.input, styles.descInput]}
              value={quickDesc}
              onChangeText={setQuickDesc}
              placeholder="Write the description the sangat will read…"
              placeholderTextColor={colors.textSecondary}
              multiline
              numberOfLines={4}
              accessibilityLabel="Description (shown under the video)"
            />

            <Text style={adminStyles.fieldLabel}>Session channel</Text>
            <Text style={styles.help}>
              The session shows under this channel. Default: the channel this recording
              originally came from
              {quickVideo.channel_title ? ` — ${quickVideo.channel_title}` : ''}. Pick another
              only if the samagam is being presented by a different channel. “Uploaded by
              Admin” shows your profile photo with that label instead of a channel.
            </Text>
            <Pressable
              style={[styles.channelOption, quickChannelPick === 'admin' && styles.channelOptionOn]}
              onPress={() => setQuickChannelPick('admin')}
              accessibilityRole="radio"
              accessibilityState={{ selected: quickChannelPick === 'admin' }}
            >
              <Text style={styles.channelOptionText}>Uploaded by Admin</Text>
            </Pressable>
            <Pressable
              style={[styles.channelOption, quickChannelPick === 'original' && styles.channelOptionOn]}
              onPress={() => setQuickChannelPick('original')}
              accessibilityRole="radio"
              accessibilityState={{ selected: quickChannelPick === 'original' }}
            >
              <Text style={styles.channelOptionText}>
                Original channel{quickVideo.channel_title ? ` — ${quickVideo.channel_title}` : ''}
              </Text>
            </Pressable>
            {APP_REGISTRY_CHANNELS.filter((c) => c.youtubeChannelId).map((c) => (
              <Pressable
                key={c.youtubeChannelId}
                style={[
                  styles.channelOption,
                  quickChannelPick === c.youtubeChannelId && styles.channelOptionOn,
                ]}
                onPress={() => setQuickChannelPick(c.youtubeChannelId)}
                accessibilityRole="radio"
                accessibilityState={{ selected: quickChannelPick === c.youtubeChannelId }}
              >
                <Text style={styles.channelOptionText}>{c.title}</Text>
              </Pressable>
            ))}

            <View style={styles.dateRow}>
              <View style={styles.dateField}>
                <Text style={adminStyles.fieldLabel}>Start date</Text>
                <TextInput
                  style={adminStyles.input}
                  value={quickDate}
                  onChangeText={onQuickDateChange}
                  maxLength={10}
                  placeholder="YYYY-MM-DD"
                  placeholderTextColor={colors.textSecondary}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="numbers-and-punctuation"
                />
              </View>
              <View style={styles.dateField}>
                <Text style={adminStyles.fieldLabel}>Start time</Text>
                <TextInput
                  style={adminStyles.input}
                  value={quickTime}
                  onChangeText={onQuickTimeChange}
                  maxLength={5}
                  placeholder="16:00"
                  placeholderTextColor={colors.textSecondary}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="numbers-and-punctuation"
                />
              </View>
            </View>
            <View style={styles.dateRow}>
              <View style={styles.dateField}>
                <Text style={adminStyles.fieldLabel}>End date (auto)</Text>
                <TextInput
                  style={adminStyles.input}
                  value={quickEndDate}
                  onChangeText={(v) => {
                    setQuickEndTouched(true);
                    setQuickEndDate(maskDate(v));
                  }}
                  maxLength={10}
                  placeholder="YYYY-MM-DD"
                  placeholderTextColor={colors.textSecondary}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="numbers-and-punctuation"
                />
              </View>
              <View style={styles.dateField}>
                <Text style={adminStyles.fieldLabel}>End time (auto)</Text>
                <TextInput
                  style={adminStyles.input}
                  value={quickEndTime}
                  onChangeText={(v) => {
                    setQuickEndTouched(true);
                    setQuickEndTime(maskTime(v));
                  }}
                  maxLength={5}
                  placeholder="18:00"
                  placeholderTextColor={colors.textSecondary}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="numbers-and-punctuation"
                />
              </View>
            </View>
            <Text style={styles.help}>
              Dates are YYYY-MM-DD and times 24-hour HH:MM in your device&rsquo;s local time.
              The end is filled automatically — start + the recording&rsquo;s length — and
              follows the start until you change it yourself.
              {quickEndTouched ? ' You changed the end by hand; it will stay as you set it.' : ''}
            </Text>

            <AdminButton
              title={quickBusy === 'create' ? 'Publishing…' : 'Publish — create session'}
              variant="primary"
              disabled={quickBusy != null}
              onPress={() => void onQuickCreate()}
            />
            <AdminButton
              title={quickBusy === 'live' ? 'Going LIVE…' : 'Go LIVE now — no date/time'}
              disabled={quickBusy != null}
              onPress={() => void onQuickGoLive()}
            />
            <AdminButton
              title={quickBusy === 'save' ? 'Saving…' : 'Save as draft'}
              disabled={quickBusy != null}
              onPress={() => void onQuickSaveDraft()}
            />
            <Text style={styles.help}>
              Publish makes the session at the start time above. “Go LIVE now” starts it this
              very moment. “Save as draft” only saves the recording + your edits to the
              library — no session yet.
            </Text>
          </>
        ) : null}
      </View>

      <View style={styles.form}>
        <SectionTitle>Schedule a session</SectionTitle>
        <Text style={styles.help}>
          A session plays one published recording together, in sync, at the scheduled time. It
          is labelled UPCOMING, then NOW PLAYING, then COMPLETED — a prerecorded samagam is
          never presented as a newly originated live broadcast.
        </Text>

        <Text style={adminStyles.fieldLabel}>Published video</Text>
        {publishedVideos.length === 0 ? (
          <Text style={styles.help}>
            No published videos yet — publish one on the Videos screen first.
          </Text>
        ) : (
          <View style={styles.videoOptions}>
            {publishedVideos.map((v) => {
              const selected = videoId === v.id;
              return (
                <Pressable
                  key={v.id}
                  style={({ pressed }) => [
                    styles.videoRow,
                    selected && styles.videoRowSelected,
                    pressed && styles.videoRowPressed,
                  ]}
                  onPress={() => setVideoId(v.id)}
                  accessibilityRole="radio"
                  accessibilityState={{ selected }}
                  accessibilityLabel={v.title}
                >
                  <MaterialIcons
                    name={selected ? 'radio-button-checked' : 'radio-button-unchecked'}
                    size={22}
                    color={selected ? colors.text : colors.textSecondary}
                  />
                  <Text style={styles.videoRowTitle} numberOfLines={2}>
                    {v.title}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        )}

        <Text style={adminStyles.fieldLabel}>
          Session title (optional — defaults to the video title)
        </Text>
        <TextInput
          style={adminStyles.input}
          value={title}
          onChangeText={setTitle}
          placeholder="YouTube Gurbani"
          placeholderTextColor={colors.textSecondary}
          accessibilityLabel="YouTube Gurbani"
        />

        <Text style={adminStyles.fieldLabel}>Session channel</Text>
        <Text style={styles.help}>
          The session shows under this channel. Default: the channel this recording originally
          came from. Pick another only if the samagam is being presented by a different channel.
          “Uploaded by Admin” shows your profile photo with that label instead of a channel.
        </Text>
        {(() => {
          const selectedVideo = publishedVideos.find((v) => v.id === videoId) ?? null;
          return (
            <>
              <Pressable
                style={[styles.channelOption, formChannelPick === 'admin' && styles.channelOptionOn]}
                onPress={() => setFormChannelPick('admin')}
                accessibilityRole="radio"
                accessibilityState={{ selected: formChannelPick === 'admin' }}
              >
                <Text style={styles.channelOptionText}>Uploaded by Admin</Text>
              </Pressable>
              <Pressable
                style={[styles.channelOption, formChannelPick === 'original' && styles.channelOptionOn]}
                onPress={() => setFormChannelPick('original')}
                accessibilityRole="radio"
                accessibilityState={{ selected: formChannelPick === 'original' }}
              >
                <Text style={styles.channelOptionText}>
                  Original channel{selectedVideo?.channel_title ? ` — ${selectedVideo.channel_title}` : ''}
                </Text>
              </Pressable>
              {APP_REGISTRY_CHANNELS.filter((c) => c.youtubeChannelId).map((c) => (
                <Pressable
                  key={c.youtubeChannelId}
                  style={[
                    styles.channelOption,
                    formChannelPick === c.youtubeChannelId && styles.channelOptionOn,
                  ]}
                  onPress={() => setFormChannelPick(c.youtubeChannelId)}
                  accessibilityRole="radio"
                  accessibilityState={{ selected: formChannelPick === c.youtubeChannelId }}
                >
                  <Text style={styles.channelOptionText}>{c.title}</Text>
                </Pressable>
              ))}
            </>
          );
        })()}

        <Text style={styles.help}>
          Dates are YYYY-MM-DD and times are 24-hour HH:MM, in your device&rsquo;s local time.
        </Text>
        <View style={styles.dateRow}>
          <View style={styles.dateField}>
            <Text style={adminStyles.fieldLabel}>Start date</Text>
            <TextInput
              style={adminStyles.input}
              value={startDate}
              onChangeText={(v) => setStartDate(maskDate(v))}
              maxLength={10}
              placeholder="YYYY-MM-DD"
              placeholderTextColor={colors.textSecondary}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="numbers-and-punctuation"
            />
          </View>
          <View style={styles.dateField}>
            <Text style={adminStyles.fieldLabel}>Start time</Text>
            <TextInput
              style={adminStyles.input}
              value={startTime}
              onChangeText={(v) => setStartTime(maskTime(v))}
              maxLength={5}
              placeholder="17:00"
              placeholderTextColor={colors.textSecondary}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="numbers-and-punctuation"
            />
          </View>
        </View>

        <View style={styles.dateRow}>
          <View style={styles.dateField}>
            <Text style={adminStyles.fieldLabel}>End date (optional)</Text>
            <TextInput
              style={adminStyles.input}
              value={endDate}
              onChangeText={(v) => setEndDate(maskDate(v))}
              maxLength={10}
              placeholder="Same as start date"
              placeholderTextColor={colors.textSecondary}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="numbers-and-punctuation"
            />
          </View>
          <View style={styles.dateField}>
            <Text style={adminStyles.fieldLabel}>End time (optional)</Text>
            <TextInput
              style={adminStyles.input}
              value={endTime}
              onChangeText={(v) => setEndTime(maskTime(v))}
              maxLength={5}
              placeholder="19:00"
              placeholderTextColor={colors.textSecondary}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="numbers-and-punctuation"
            />
          </View>
        </View>

        {schedule.startIso ? (
          <AdminButton
            title="Set end to 2 hours after start"
            disabled={creating}
            onPress={fillEndPlus2h}
          />
        ) : null}

        {schedule.startIso ? (
          <View style={styles.previewBox}>
            <Text style={styles.previewText}>
              Starts: {formatDateTime(schedule.startIso)}
              {schedule.endIso ? `\nEnds: ${formatDateTime(schedule.endIso)}` : ''}
            </Text>
          </View>
        ) : null}

        {schedule.problems.length > 0 ? (
          <View style={styles.problemsBox}>
            {schedule.problems.map((p) => (
              <Text key={p} style={styles.problemText}>
                {p}
              </Text>
            ))}
          </View>
        ) : null}

        {formError ? <ErrorBanner message={formError} /> : null}
        <AdminButton
          title={creating ? 'Scheduling…' : 'Schedule session'}
          variant="primary"
          disabled={creating || !videoId || schedule.problems.length > 0}
          onPress={onCreate}
        />
        {!videoId ? (
          <Text style={styles.help}>Choose a published video above to enable scheduling.</Text>
        ) : null}
      </View>

      {/* ── Recurring sessions (Phase 6 §B) ─────────────────────── */}
      <View style={styles.form}>
        <SectionTitle>Recurring sessions</SectionTitle>
        {templatesUnavailable ? (
          <Text style={styles.help}>
            Recurring sessions are not enabled yet — migration 0013_scheduling.sql still needs
            to be applied in the Supabase SQL Editor. One-off scheduling above works as before.
          </Text>
        ) : templates == null ? (
          <LoadingView label="Loading recurring sessions…" />
        ) : (
          <>
            <Text style={styles.help}>
              A recurring session plays the same recording at the same local time on the
              chosen days — the daily Amritvela pattern. Upcoming sessions are created
              automatically; you never schedule each day by hand.
            </Text>

            <Text style={adminStyles.fieldLabel}>Published video</Text>
            {publishedVideos.length === 0 ? (
              <Text style={styles.help}>
                No published videos yet — publish one on the Videos screen first.
              </Text>
            ) : (
              <View style={styles.videoOptions}>
                {publishedVideos.map((v) => {
                  const selected = tplVideoId === v.id;
                  return (
                    <Pressable
                      key={v.id}
                      style={({ pressed }) => [
                        styles.videoRow,
                        selected && styles.videoRowSelected,
                        pressed && styles.videoRowPressed,
                      ]}
                      onPress={() => setTplVideoId(v.id)}
                      accessibilityRole="radio"
                      accessibilityState={{ selected }}
                      accessibilityLabel={v.title}
                    >
                      <MaterialIcons
                        name={selected ? 'radio-button-checked' : 'radio-button-unchecked'}
                        size={22}
                        color={selected ? colors.text : colors.textSecondary}
                      />
                      <Text style={styles.videoRowTitle} numberOfLines={2}>
                        {v.title}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            )}

            <Text style={adminStyles.fieldLabel}>
              Session title (optional — defaults to the video title)
            </Text>
            <TextInput
              style={adminStyles.input}
              value={tplTitle}
              onChangeText={setTplTitle}
              placeholder="Amritvela Samagam"
              placeholderTextColor={colors.textSecondary}
              accessibilityLabel="Recurring session title"
            />

            <View style={styles.dateRow}>
              <View style={styles.dateField}>
                <Text style={adminStyles.fieldLabel}>Time of day (HH:MM)</Text>
                <TextInput
                  style={adminStyles.input}
                  value={tplTime}
                  onChangeText={(v) => setTplTime(maskTime(v))}
                  maxLength={5}
                  placeholder="04:00"
                  placeholderTextColor={colors.textSecondary}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="numbers-and-punctuation"
                />
              </View>
              <View style={styles.dateField}>
                <Text style={adminStyles.fieldLabel}>Timezone</Text>
                <TextInput
                  style={adminStyles.input}
                  value={tplTimezone}
                  onChangeText={setTplTimezone}
                  placeholder="Asia/Kolkata"
                  placeholderTextColor={colors.textSecondary}
                  autoCapitalize="none"
                  autoCorrect={false}
                  accessibilityLabel="Recurring session timezone"
                />
              </View>
            </View>

            <Text style={adminStyles.fieldLabel}>Days (none selected = every day)</Text>
            <View style={styles.weekdayRow}>
              {WEEKDAY_LABELS.map((label, dow) => {
                const selected = tplWeekdays.includes(dow);
                return (
                  <Pressable
                    key={label}
                    style={({ pressed }) => [
                      styles.weekdayChip,
                      selected && styles.weekdayChipSelected,
                      pressed && styles.videoRowPressed,
                    ]}
                    onPress={() => toggleTplWeekday(dow)}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: selected }}
                    accessibilityLabel={label}
                  >
                    <Text
                      style={[
                        styles.weekdayChipText,
                        selected && styles.weekdayChipTextSelected,
                      ]}
                    >
                      {label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <Text style={adminStyles.fieldLabel}>
              Window in minutes (optional — only used when the recording length is unknown)
            </Text>
            <TextInput
              style={adminStyles.input}
              value={tplWindow}
              onChangeText={setTplWindow}
              placeholder="e.g. 120"
              placeholderTextColor={colors.textSecondary}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="number-pad"
            />

            {tplError ? <ErrorBanner message={tplError} /> : null}
            <AdminButton
              title={tplBusy ? 'Saving…' : 'Save recurring session'}
              variant="primary"
              disabled={tplBusy || !tplVideoId}
              onPress={() => void onCreateTemplate()}
            />
            {!tplVideoId ? (
              <Text style={styles.help}>Choose a published video above to enable saving.</Text>
            ) : null}

            {templates.length > 0 ? (
              <>
                <SectionTitle>Saved recurring sessions ({templates.length})</SectionTitle>
                {templates.map((template) => (
                  <View key={template.id} style={styles.card}>
                    <Text style={styles.cardTitle} numberOfLines={2}>
                      {template.title ?? template.video?.title ?? 'Untitled recurring session'}
                    </Text>
                    <Text style={styles.meta}>
                      {`${shortTime(template.local_time)} · ${template.timezone} · ${weekdaySummary(template.weekdays)}`}
                    </Text>
                    {template.video ? (
                      <Text style={styles.meta}>Recording: {template.video.title}</Text>
                    ) : null}
                    <View style={styles.actions}>
                      <Chip
                        label={template.active ? 'ACTIVE' : 'OFF'}
                        tone={template.active ? 'dark' : 'outline'}
                      />
                      <AdminButton
                        title={template.active ? 'Deactivate' : 'Activate'}
                        disabled={busyId === template.id}
                        onPress={() => void onToggleTemplate(template)}
                      />
                      <ConfirmButton
                        title="Delete"
                        confirmTitle="Tap again to delete"
                        disabled={busyId === template.id}
                        onConfirm={() => void onDeleteTemplate(template)}
                      />
                    </View>
                  </View>
                ))}
              </>
            ) : null}

            {upcomingTemplateSessions.length > 0 ? (
              <>
                <SectionTitle>
                  Upcoming from recurring sessions ({upcomingTemplateSessions.length})
                </SectionTitle>
                {upcomingTemplateSessions.map((s) => (
                  <View key={s.id} style={styles.card}>
                    <Text style={styles.cardTitle} numberOfLines={2}>
                      {s.title ?? s.video?.title ?? 'Untitled session'}
                    </Text>
                    <Text style={styles.meta}>
                      {`Starts ${formatDateTime(s.scheduled_start_at)}`}
                      {s.occurrence_date ? ` · Occurrence ${s.occurrence_date}` : ''}
                    </Text>
                  </View>
                ))}
              </>
            ) : null}
          </>
        )}
      </View>

      {error ? <ErrorBanner message={error} onRetry={load} /> : null}
      {notice ? <Text style={styles.notice}>{notice}</Text> : null}

      <View style={styles.listHeader}>
        <SectionTitle>Sessions ({sessions?.length ?? 0})</SectionTitle>
        <AdminButton title="Refresh" onPress={load} />
      </View>

      {sessions == null ? (
        <LoadingView label="Loading sessions…" />
      ) : sessions.length === 0 ? (
        <EmptyState
          title="No sessions scheduled"
          message="Schedule the first synchronized Samagam session above."
        />
      ) : (
        STATUS_ORDER.map((status) => {
          const rows = grouped.get(status) ?? [];
          if (rows.length === 0) return null;
          return (
            <View key={status} style={styles.group}>
              <View style={styles.groupHeader}>
                <Chip label={SESSION_STATUS_LABEL[status]} tone={sessionStatusTone(status)} />
                <Text style={styles.groupCount}>{rows.length}</Text>
              </View>
              {rows.map((session) => (
                <View key={session.id} style={styles.card}>
                  <Text style={styles.cardTitle} numberOfLines={2}>
                    {session.title ?? session.video?.title ?? 'Untitled session'}
                  </Text>
                  <Text style={styles.meta}>
                    Starts {formatDateTime(session.scheduled_start_at)}
                    {session.scheduled_end_at
                      ? ` · Ends ${formatDateTime(session.scheduled_end_at)}`
                      : ''}
                  </Text>
                  {session.video ? (
                    <Text style={styles.meta}>Recording: {session.video.title}</Text>
                  ) : null}
                  {editingTitleId === session.id ? (
                    <View style={styles.titleEditor}>
                      <TextInput
                        style={adminStyles.input}
                        value={titleDraft}
                        onChangeText={setTitleDraft}
                        placeholder="Session title (blank = recording title)"
                        placeholderTextColor={colors.textSecondary}
                        accessibilityLabel="Session title (blank = recording title)"
                      />
                      <View style={styles.actions}>
                        <AdminButton
                          title={busyId === session.id ? 'Saving…' : 'Save title'}
                          variant="primary"
                          disabled={busyId === session.id}
                          onPress={() => void onSaveTitle(session)}
                        />
                        <AdminButton
                          title="Discard"
                          disabled={busyId === session.id}
                          onPress={() => setEditingTitleId(null)}
                        />
                      </View>
                    </View>
                  ) : (
                    <View style={styles.actions}>
                      <AdminButton
                        title="Edit title"
                        disabled={busyId === session.id}
                        onPress={() => {
                          setTitleDraft(session.title ?? '');
                          setEditingTitleId(session.id);
                        }}
                      />
                      <AdminButton
                        title="Share app link"
                        disabled={busyId === session.id}
                        onPress={() => void onShareSession(session)}
                      />
                    </View>
                  )}
                  {status === 'now_playing' && session.video?.source === 'hosted' ? (
                    <>
                      {session.paused_at ? (
                        <View style={styles.actions}>
                          <Chip label="PAUSED" tone="accent" />
                        </View>
                      ) : null}
                      <View style={styles.actions}>
                        {session.paused_at ? (
                          <AdminButton
                            title={busyId === session.id ? 'Working…' : 'Resume'}
                            variant="primary"
                            disabled={busyId === session.id}
                            onPress={() => void onControl(session, 'resume')}
                          />
                        ) : (
                          <AdminButton
                            title={busyId === session.id ? 'Working…' : 'Pause'}
                            disabled={busyId === session.id}
                            onPress={() => void onControl(session, 'pause')}
                          />
                        )}
                        <AdminButton
                          title="Back 60s"
                          disabled={busyId === session.id}
                          onPress={() => void onControl(session, 'seek', -60)}
                        />
                        <AdminButton
                          title="Forward 60s"
                          disabled={busyId === session.id}
                          onPress={() => void onControl(session, 'seek', 60)}
                        />
                      </View>
                    </>
                  ) : null}
                  {status === 'upcoming' || status === 'now_playing' ? (
                    <View style={styles.actions}>
                      {status === 'now_playing' ? (
                        <ConfirmButton
                          title="End now"
                          confirmTitle="Tap again to end the live session"
                          disabled={busyId === session.id}
                          onConfirm={() => void onEndNow(session)}
                        />
                      ) : null}
                      <ConfirmButton
                        title="Cancel session"
                        confirmTitle="Tap again to cancel"
                        disabled={busyId === session.id}
                        onConfirm={() => void onCancel(session)}
                      />
                    </View>
                  ) : null}
                </View>
              ))}
            </View>
          );
        })
      )}
      <ThumbnailCropSheet
        source={quickCropSource}
        onCancel={() => setQuickCropSource(null)}
        onDone={(dataUri) => {
          setQuickCropSource(null);
          setQuickThumb(dataUri);
          setQuickError(null);
        }}
      />
    </AdminScroll>
  );
}

/** Admin — Sessions: schedule synchronized Samagam sessions from published videos. */
export function AdminSessionsScreen() {
  return <AdminGate>{(ctx) => <SessionsContent ctx={ctx} />}</AdminGate>;
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  form: { gap: spacing.md },
  quickPreview: { flexDirection: 'row', gap: spacing.md, alignItems: 'center' },
  quickThumb: { width: 120, height: 68, borderRadius: 8, backgroundColor: colors.surfaceVariant },
  quickThumbEmpty: { borderWidth: 1, borderColor: colors.border },
  quickMeta: { flex: 1, gap: spacing.xs },
  help: { ...typography.body, color: colors.textSecondary },
  descInput: { minHeight: 96, textAlignVertical: 'top' },
  channelOption: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 10,
    paddingVertical: 10,
    paddingHorizontal: 12,
    marginTop: 8,
  },
  channelOptionOn: { borderColor: colors.accent, backgroundColor: colors.surfaceVariant },
  channelOptionText: { ...typography.body, color: colors.text },
  notice: { ...typography.body, color: colors.success },
  videoOptions: { gap: spacing.sm },
  videoRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    minHeight: 48,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  videoRowSelected: { borderColor: colors.text, backgroundColor: colors.surfaceVariant },
  videoRowPressed: { opacity: 0.75 },
  videoRowTitle: { ...typography.body, color: colors.text, flex: 1 },
  dateRow: { flexDirection: 'row', gap: spacing.md },
  dateField: { flex: 1 },
  weekdayRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  weekdayChip: {
    minHeight: 40,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
    alignItems: 'center',
    justifyContent: 'center',
  },
  weekdayChipSelected: { borderColor: colors.text, backgroundColor: colors.surfaceVariant },
  weekdayChipText: { ...typography.body, color: colors.textSecondary },
  weekdayChipTextSelected: { color: colors.text, fontWeight: '600' },
  previewBox: {
    backgroundColor: colors.surfaceVariant,
    borderRadius: 12,
    padding: spacing.md,
  },
  previewText: { ...typography.body, color: colors.text },
  problemsBox: {
    backgroundColor: colors.dangerSurface,
    borderRadius: 12,
    padding: spacing.md,
    gap: spacing.xs,
  },
  problemText: { ...typography.body, color: colors.danger },
  listHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  group: { gap: spacing.sm },
  groupHeader: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  groupCount: { ...typography.metadata, color: colors.textSecondary },
  card: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 12,
    padding: spacing.md,
    gap: spacing.xs,
    backgroundColor: colors.surface,
  },
  cardTitle: { ...typography.cardTitle, color: colors.text },
  meta: { ...typography.metadata, color: colors.textSecondary },
  actions: { flexDirection: 'row', marginTop: spacing.sm, gap: spacing.sm, flexWrap: 'wrap' },
  titleEditor: { gap: spacing.sm, marginTop: spacing.sm },
});
