import { useFocusEffect, useNavigation, type NavigationProp } from '@react-navigation/native';
import React, { useCallback, useMemo, useState } from 'react';
import { Image, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { EmptyState } from '../../../components/common/EmptyState';
import { useServerClock } from '../../sessions/hooks/useServerClock';
import { deriveStatus, sessionControlOf } from '../../sessions/stateMachine';
import { spacing, typography, useTheme, type ThemeColors } from '../../../theme';
import type { AdminStackParamList } from '../../../navigation/types';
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
  setSessionTemplateActive,
  setVideoChannel,
  updateSessionTitle,
  type SessionTemplateWithVideo,
  type SessionWithVideo,
} from '../adminService';
import { shareContent, shareFeedback } from '../../../lib/share';
import { sessionShareUrl } from '../../../navigation/linking';
import {
  ADMIN_PRESENTER_CHANNEL_ID,
  ADMIN_PRESENTER_TITLE,
} from '../../channel/presenter';
import { DateTimeField } from '../components/DateTimeField';
import { formatTimeHuman } from '../components/dateTimeFormat';
import { sessionStartVerdict } from '../sessionStartRule';
import {
  PresenterPickerSheet,
  PresenterRow,
  resolvePresenterPick,
} from '../components/PresenterPickerSheet';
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
  const [presenterSheetOpen, setPresenterSheetOpen] = useState(false);
  const pickedFormChannel = (video: Video) => resolvePresenterPick(formChannelPick, video);
  const [title, setTitle] = useState('');
  // Start/end as ISO instants from the shared DateTimeField (P0-2)
  // — no typed date/time fields anywhere. The end is DERIVED
  // (start + the recording's real length); endOverrideIso is the
  // admin's hand change, behind the "Change end" expander.
  const [startIso, setStartIso] = useState<string | null>(null);
  const [endOverrideIso, setEndOverrideIso] = useState<string | null>(null);
  const [endChangeOpen, setEndChangeOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  // "Now" for the start-time validation (the backdated-live rule),
  // refreshed on focus and each minute — kept in state so
  // validation stays a pure function of it.
  const [nowTs, setNowTs] = useState(0);

  // Admin presenter helper (presenter everywhere, user 30 Nov
  // 2026): when a channel pick is 'admin', mirror the Hosted flow —
  // the sentinel is ALSO written, best-effort, to the video row, so
  // the Watch page and cards present the admin too, not only the
  // session surfaces.
  const applyAdminPresenterToVideo = async (video: Video, pick: string) => {
    if (pick !== ADMIN_PRESENTER_CHANNEL_ID) return;
    try {
      await setVideoChannel(video, ADMIN_PRESENTER_CHANNEL_ID, ADMIN_PRESENTER_TITLE, ctx.userId);
    } catch {
      // Session is what matters; the video row write is a bonus.
    }
  };
  const navigation = useNavigation<NavigationProp<AdminStackParamList>>();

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
  // Time-zone picklist (P2-1): India first (the app's daily use),
  // then the device's own zone when different, then UTC. No free
  // text — a typo'd IANA name used to fail only at creation time.
  const tzOptions = useMemo(() => {
    let deviceTz = '';
    try {
      deviceTz = Intl.DateTimeFormat().resolvedOptions().timeZone ?? '';
    } catch {
      deviceTz = '';
    }
    const options = [{ value: 'Asia/Kolkata', label: 'India (IST)' }];
    if (deviceTz && deviceTz !== 'Asia/Kolkata') {
      options.push({ value: deviceTz, label: deviceTz.replace(/_/g, ' ') });
    }
    if (deviceTz !== 'UTC') options.push({ value: 'UTC', label: 'UTC' });
    return options;
  }, []);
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

  // Live validation + preview, computed as the fields change —
  // problems are shown BEFORE submit, not discovered after it. The
  // end shown/used is the override when the admin set one, else
  // start + the selected recording's real length (the known-end
  // rule); when the length is unknown the service derives it at
  // creation, exactly as before.
  const selectedFormVideo = useMemo(
    () => publishedVideos.find((v) => v.id === videoId) ?? null,
    [publishedVideos, videoId],
  );
  const schedule = useMemo(() => {
    const problems: string[] = [];
    const autoEndIso =
      startIso && selectedFormVideo?.duration_seconds
        ? new Date(
            Date.parse(startIso) + selectedFormVideo.duration_seconds * 1000,
          ).toISOString()
        : null;
    const endIso = endOverrideIso ?? autoEndIso;
    // BACKDATED LIVE (user, 3 Dec 2026): a start that has already
    // passed is fine while the session would still be running —
    // it goes LIVE immediately at the elapsed position. Only a
    // start whose END has also passed is a problem.
    const verdict = startIso ? sessionStartVerdict(startIso, endIso, nowTs) : null;
    if (!startIso) {
      problems.push('Pick a start date and time.');
    } else if (verdict?.problem) {
      problems.push(verdict.problem);
    }
    if (endOverrideIso && startIso && endOverrideIso <= startIso) {
      problems.push('End must be after the start.');
    }
    return { problems, startIso, endIso, autoEndIso, verdict };
  }, [startIso, endOverrideIso, selectedFormVideo, nowTs]);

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
    if (!startIso) {
      setFormError('Pick a start date and time.');
      return;
    }
    // Backdated starts are allowed while the session would still
    // be running (see sessionStartRule) — only an already-finished
    // window is refused.
    const startVerdict = sessionStartVerdict(startIso, schedule.endIso, Date.now());
    if (startVerdict.problem) {
      setFormError(startVerdict.problem);
      return;
    }
    const endIso = schedule.endIso;
    if (endIso && endIso <= startIso) {
      setFormError('End must be after the start.');
      return;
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
      setStartIso(null);
      setEndOverrideIso(null);
      setEndChangeOpen(false);
      // Clear the video too (audit P2, 28 Nov 2026): leaving it
      // selected made a second tap an exact duplicate of the
      // session just created.
      setVideoId(null);
      setNotice(
        startVerdict.liveNow
          ? `Session is LIVE now — it counts from ${formatDateTime(startIso)}, so everyone joining is at the live position (about ${formatDuration(startVerdict.elapsedSeconds)} in). Use "Share app link" on its card below to send the sangat a link that opens this session in the app.`
          : `Session scheduled for ${formatDateTime(startIso)}. Use "Share app link" on its card below to send the sangat a link that opens this session in the app.`,
      );
    } catch (err) {
      setFormError(friendlyError(err));
    } finally {
      setCreating(false);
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
        <SectionTitle>Add a recording</SectionTitle>
        <Text style={styles.help}>
          YouTube link or upload a file — step by step. It ends with publish, Go LIVE now,
          schedule, or save as draft, so most new samagams never need the form below at all.
        </Text>
        <AdminButton
          title="Add video"
          variant="primary"
          onPress={() => navigation.navigate('AdminAddVideo')}
        />
      </View>

      <View style={styles.form}>
        <SectionTitle>Schedule a session</SectionTitle>
        <Text style={styles.help}>
          A session plays one recording at a set time, together for everyone — live chat on,
          real watching count.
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
                  {v.thumbnail_url ? (
                    <Image source={{ uri: v.thumbnail_url }} style={styles.videoThumb} />
                  ) : (
                    <View style={[styles.videoThumb, styles.videoThumbEmpty]} />
                  )}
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
          placeholder={selectedFormVideo?.title ?? 'Session title'}
          placeholderTextColor={colors.textSecondary}
          accessibilityLabel="Session title (optional)"
        />

        <PresenterRow
          pick={formChannelPick}
          video={selectedFormVideo}
          adminAvatarUrl={ctx.profile.avatar_url ?? null}
          onPress={() => setPresenterSheetOpen(true)}
        />
        <Text style={styles.help}>
          Who this session shows under. Default: the channel this recording originally came
          from.
        </Text>

        <DateTimeField
          label="Starts"
          value={startIso}
          onChange={(iso) => {
            setStartIso(iso);
            setFormError(null);
          }}
        />
        <Text style={styles.help}>
          A start time that has already passed is fine — the session goes LIVE right away,
          counting from that time, as long as the recording would still be playing.
        </Text>
        {schedule.endIso ? (
          <Text style={styles.help}>
            Ends {formatDateTime(schedule.endIso)}
            {endOverrideIso ? ' — set by you.' : " — the recording's real length."}
          </Text>
        ) : (
          <Text style={styles.help}>
            The end is the start plus the recording&rsquo;s real length.
          </Text>
        )}
        {endChangeOpen ? (
          <>
            <DateTimeField
              label="Ends"
              value={schedule.endIso ?? startIso}
              onChange={(iso) => {
                setEndOverrideIso(iso);
                setFormError(null);
              }}
            />
            {endOverrideIso ? (
              <AdminButton
                title="Use the real length again"
                onPress={() => setEndOverrideIso(null)}
              />
            ) : null}
          </>
        ) : (
          <Pressable
            style={styles.changeEndRow}
            onPress={() => setEndChangeOpen(true)}
            accessibilityRole="button"
            accessibilityLabel="Change the end time"
          >
            <MaterialIcons name="edit" size={18} color={colors.textSecondary} />
            <Text style={styles.changeEndText}>Change end</Text>
          </Pressable>
        )}

        {schedule.startIso ? (
          <View style={styles.previewBox}>
            <Text style={styles.previewText}>
              Starts: {formatDateTime(schedule.startIso)}
              {schedule.endIso ? `\nEnds: ${formatDateTime(schedule.endIso)}` : ''}
              {schedule.verdict?.liveNow
                ? `\nThis start has already passed — the session will be LIVE right away, playing at the live position (about ${formatDuration(schedule.verdict.elapsedSeconds)} in).`
                : ''}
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
        <PresenterPickerSheet
          visible={presenterSheetOpen}
          onClose={() => setPresenterSheetOpen(false)}
          value={formChannelPick}
          onPick={setFormChannelPick}
          adminAvatarUrl={ctx.profile.avatar_url ?? null}
          originalTitle={selectedFormVideo?.channel_title ?? null}
        />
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
                      {v.thumbnail_url ? (
                        <Image source={{ uri: v.thumbnail_url }} style={styles.videoThumb} />
                      ) : (
                        <View style={[styles.videoThumb, styles.videoThumbEmpty]} />
                      )}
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

            <DateTimeField
              label="Starts at"
              mode="time"
              value={tplTime}
              onChange={setTplTime}
            />

            <Text style={adminStyles.fieldLabel}>Time zone</Text>
            <View style={styles.weekdayRow}>
              {tzOptions.map((option) => {
                const selected = tplTimezone === option.value;
                return (
                  <Pressable
                    key={option.value}
                    style={({ pressed }) => [
                      styles.weekdayChip,
                      selected && styles.weekdayChipSelected,
                      pressed && styles.videoRowPressed,
                    ]}
                    onPress={() => setTplTimezone(option.value)}
                    accessibilityRole="radio"
                    accessibilityState={{ selected }}
                    accessibilityLabel={option.label}
                  >
                    <Text
                      style={[
                        styles.weekdayChipText,
                        selected && styles.weekdayChipTextSelected,
                      ]}
                    >
                      {option.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <Text style={adminStyles.fieldLabel}>Days</Text>
            <View style={styles.weekdayRow}>
              <Pressable
                style={({ pressed }) => [
                  styles.weekdayChip,
                  tplWeekdays.length === 0 && styles.weekdayChipSelected,
                  pressed && styles.videoRowPressed,
                ]}
                onPress={() => setTplWeekdays([])}
                accessibilityRole="radio"
                accessibilityState={{ selected: tplWeekdays.length === 0 }}
                accessibilityLabel="Every day"
              >
                <Text
                  style={[
                    styles.weekdayChipText,
                    tplWeekdays.length === 0 && styles.weekdayChipTextSelected,
                  ]}
                >
                  Every day
                </Text>
              </Pressable>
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
              Length in minutes (optional — only used when the recording length is unknown)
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
                      {`${formatTimeHuman(shortTime(template.local_time))} · ${template.timezone} · ${weekdaySummary(template.weekdays)}`}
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
    </AdminScroll>
  );
}

/** Admin — Sessions: schedule synchronized Samagam sessions from published videos. */
export function AdminSessionsScreen() {
  return <AdminGate>{(ctx) => <SessionsContent ctx={ctx} />}</AdminGate>;
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  form: { gap: spacing.md },
  help: { ...typography.body, color: colors.textSecondary },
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
  videoThumb: { width: 64, height: 36, borderRadius: 6, backgroundColor: '#000' },
  videoThumbEmpty: { backgroundColor: '#222' },
  changeEndRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 10,
    minHeight: 44,
  },
  changeEndText: { ...typography.body, fontWeight: '600' },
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
