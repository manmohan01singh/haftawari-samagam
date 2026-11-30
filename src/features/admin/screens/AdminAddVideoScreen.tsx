import { useNavigation, type NavigationProp } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import * as ImagePicker from 'expo-image-picker';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Image, Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { radii, spacing, typography, useTheme, type ThemeColors } from '../../../theme';
import type { AdminStackParamList, RootStackParamList } from '../../../navigation/types';
import type { HostedAsset, Video } from '../../../types/database';
import { isYouTubeConfigured } from '../../../lib/youtube';
import {
  createHostedVideoDraft,
  createSession,
  goLiveNow,
  recordHostedAssetSha256,
  resolveVideoForQuickCreate,
  saveContentAuthorization,
  setVideoChannel,
  setVideoDescription,
  setVideoDuration,
  setVideoPublishState,
  setVideoThumbnail,
  updateHostedAsset,
  updateVideoTitle,
  upsertHostedAsset,
  verifyHostedAsset,
} from '../adminService';
import { APP_REGISTRY_CHANNELS } from '../../channels/channelsService';
import {
  ADMIN_PRESENTER_CHANNEL_ID,
  ADMIN_PRESENTER_TITLE,
} from '../../channel/presenter';
import { probeVideoDuration } from '../../hosted/hostedProbe';
import { uploadOriginalToR2 } from '../../hosted/hostedUpload';
import { useHostedUpload } from '../../hosted/useHostedUpload';
import { HostedNotConfiguredError } from '../../hosted/hostedService';
import { hostedFileWarnings, parseMp4Layout } from '../../hosted/mp4Layout';
import {
  ThumbnailCropSheet,
  resolveCropSource,
  type CropSource,
} from '../components/ThumbnailCropSheet';
import { AdminGate, type AdminContext } from '../components/AdminGate';
import {
  AdminButton,
  AdminScroll,
  ErrorBanner,
  SectionTitle,
  createAdminStyles,
  formatDateTime,
  formatDuration,
  friendlyError,
} from '../components/AdminUi';

type Props = NativeStackScreenProps<AdminStackParamList, 'AdminAddVideo'>;

type SourceKind = 'youtube' | 'file';
type WhenKind = 'publish' | 'live' | 'schedule' | 'draft';

const STEP_TITLES = [
  'Where is the recording?',
  'Your video',
  'Title & description',
  'Thumbnail',
  'Presented by',
  'When should it appear?',
  'Check & deploy',
];

/** Show gate/rotation errors verbatim — their wording IS the explanation
 *  (same policy as AdminHostedScreen's displayError). */
function displayError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  if (
    raw.includes('cannot be published') ||
    raw.includes('R2_NOT_CONFIGURED') ||
    raw.includes('ONLY_READY_COPY') ||
    raw.includes('ASSET_IN_ACTIVE_SESSION') ||
    raw.includes('NO_READY_REPLACEMENT') ||
    raw.includes('OBJECT_NOT_FOUND') ||
    raw.includes('FILE_TOO_LARGE') ||
    raw.includes('UNSUPPORTED_MEDIA_TYPE') ||
    raw.includes('CONTENT_SIGNATURE_MISMATCH') ||
    raw.includes('CONTENT_SIGNATURE_CHECK_FAILED') ||
    raw.includes('Verification failed')
  ) {
    return raw;
  }
  return friendlyError(err);
}

// ── Date/time helpers (same small set the Sessions admin uses) ──────

function todayLocalDate(): string {
  const d = new Date();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}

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
  if (d.getFullYear() !== y || d.getMonth() + 1 !== mo || d.getDate() !== da) return null;
  return d.toISOString();
}

/** "started 2 h ago" for the resumable-upload banner. */
function formatAge(createdAt: number): string {
  const mins = Math.max(0, Math.round((Date.now() - createdAt) / 60_000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs} h ago`;
  return `${Math.round(hrs / 24)} d ago`;
}

/** One big radio-style choice card — the wizard's only decision widget. */
function OptionCard({
  selected,
  icon,
  avatarUrl,
  avatarLetter,
  title,
  sub,
  onPress,
  disabled,
}: {
  selected: boolean;
  icon?: string;
  avatarUrl?: string | null;
  avatarLetter?: string;
  title: string;
  sub?: string;
  onPress: () => void;
  disabled?: boolean;
}) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  return (
    <Pressable
      style={[styles.optionCard, selected && styles.optionCardOn, disabled && styles.optionDisabled]}
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="radio"
      accessibilityState={{ selected, disabled: !!disabled }}
      accessibilityLabel={sub ? `${title}. ${sub}` : title}
    >
      {avatarUrl ? (
        <Image source={{ uri: avatarUrl }} style={styles.optionAvatar} />
      ) : avatarLetter ? (
        <View style={[styles.optionAvatar, styles.optionAvatarFallback]}>
          <Text style={styles.optionAvatarLetter}>{avatarLetter}</Text>
        </View>
      ) : icon ? (
        <MaterialIcons
          name={icon as never}
          size={28}
          color={selected ? colors.accent : colors.textSecondary}
        />
      ) : null}
      <View style={styles.optionText}>
        <Text style={styles.optionTitle}>{title}</Text>
        {sub ? <Text style={styles.optionSub}>{sub}</Text> : null}
      </View>
      <MaterialIcons
        name={selected ? 'radio-button-checked' : 'radio-button-unchecked'}
        size={22}
        color={selected ? colors.accent : colors.textSecondary}
      />
    </Pressable>
  );
}

function WizardContent({
  ctx,
  navigation,
  onAddAnother,
}: {
  ctx: AdminContext;
  navigation: Props['navigation'];
  onAddAnother: () => void;
}) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const adminStyles = useMemo(() => createAdminStyles(colors), [colors]);
  const rootNavigation = useNavigation<NavigationProp<RootStackParamList>>();

  const [step, setStep] = useState(1);
  const [source, setSource] = useState<SourceKind | null>(null);
  const [sourceBusy, setSourceBusy] = useState(false);

  // The video row this wizard is building: a fetched YouTube row
  // (link path) or a hosted draft row (file path).
  const [video, setVideo] = useState<Video | null>(null);
  const [hostedDraft, setHostedDraft] = useState<Video | null>(null);
  const videoIdRef = useRef<string | null>(null);
  useEffect(() => {
    videoIdRef.current = video?.id ?? null;
  }, [video]);

  // Step 2 — link path
  const [url, setUrl] = useState('');
  const [fetchBusy, setFetchBusy] = useState(false);
  const [fetchNotice, setFetchNotice] = useState<string | null>(null);

  // Step 2 — file path
  const [asset, setAsset] = useState<HostedAsset | null>(null);
  const [hasAuthorization, setHasAuthorization] = useState(false);
  const [permissionConfirmed, setPermissionConfirmed] = useState(false);
  const [permissionNote, setPermissionNote] = useState('');
  const [savingAuthz, setSavingAuthz] = useState(false);
  const [nativeUploadPct, setNativeUploadPct] = useState<number | null>(null);
  const [fileWarnings, setFileWarnings] = useState<string[]>([]);

  const [stepError, setStepError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Step 3 — details
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');

  // Step 4 — thumbnail (a picked photo is held as a data URI and
  // only saved onto the video row at deploy, like Quick Create did)
  const [thumbPick, setThumbPick] = useState<string | null>(null);
  const [cropSource, setCropSource] = useState<CropSource | null>(null);

  // Step 5 — presenter: 'original' | 'admin' | a registry channel id
  const [presenterPick, setPresenterPick] = useState<string>('original');

  // Step 6 — when
  const [when, setWhen] = useState<WhenKind>('publish');
  const [schedDate, setSchedDate] = useState(todayLocalDate());
  const [schedTime, setSchedTime] = useState('16:00');
  const [endDate, setEndDate] = useState(todayLocalDate());
  const [endTime, setEndTime] = useState('16:00');
  const [endTouched, setEndTouched] = useState(false);

  // Step 7 — deploy
  const [deployBusy, setDeployBusy] = useState(false);
  const [deployError, setDeployError] = useState<string | null>(null);
  const [result, setResult] = useState<{
    kind: WhenKind;
    sessionId: string | null;
    message: string;
  } | null>(null);

  // Leaving mid-upload: confirm first (the draft survives in Hosted
  // videos, where the upload can be finished later).
  const [closeConfirm, setCloseConfirm] = useState(false);
  const allowLeaveRef = useRef(false);

  // ── Hosted upload machinery (the existing Phase 5 pipeline, the
  // same wiring AdminHostedScreen's ManagePanel uses) ──────────────
  const pendingUploadRef = useRef<{
    fileName: string;
    contentType: string | null;
    sizeBytes: number;
    probedSeconds: number | null;
  } | null>(null);

  const persistProbedDuration = async (seconds: number | null) => {
    const vid = videoIdRef.current;
    if (seconds == null || seconds <= 0 || !vid) return;
    try {
      await setVideoDuration(vid, seconds, ctx.userId);
      setVideo((prev) => (prev && prev.id === vid ? { ...prev, duration_seconds: Math.round(seconds) } : prev));
      setHostedDraft((prev) =>
        prev && prev.id === vid ? { ...prev, duration_seconds: Math.round(seconds) } : prev,
      );
    } catch {
      // Best-effort — the upload itself already succeeded.
    }
  };

  const handleUploaded = async (uploaded: { key: string; sha256: string | null }) => {
    const pending = pendingUploadRef.current;
    pendingUploadRef.current = null;
    const vid = videoIdRef.current;
    if (!vid) return;
    setStepError(null);
    try {
      const assetRow = await upsertHostedAsset(
        vid,
        {
          r2ObjectKey: uploaded.key,
          originalFilename: pending?.fileName ?? uploaded.key.split('/').pop() ?? null,
          contentType: pending?.contentType ?? null,
          sizeBytes: pending?.sizeBytes ?? null,
        },
        ctx.userId,
      );
      if (uploaded.sha256) await recordHostedAssetSha256(assetRow.id, uploaded.sha256);
      await persistProbedDuration(pending?.probedSeconds ?? null);
      setAsset(assetRow);
      setNotice('File uploaded. You can continue — it is verified when you deploy.');
    } catch (err) {
      setStepError(
        err instanceof HostedNotConfiguredError
          ? 'Hosting is not configured yet (R2_NOT_CONFIGURED) — finish the Cloudflare R2 setup before uploading.'
          : displayError(err),
      );
    }
  };

  const upload = useHostedUpload(video?.id ?? '', {
    onUploaded: (uploaded) => {
      void handleUploaded(uploaded);
    },
    onCancelled: (cleanupUnconfirmed) =>
      setNotice(
        cleanupUnconfirmed
          ? 'Upload cancelled. The server cleanup could not be confirmed — any leftover parts are removed automatically within 7 days.'
          : 'Upload cancelled — nothing was kept.',
      ),
    onDiscarded: (cleanupUnconfirmed) =>
      setNotice(
        cleanupUnconfirmed
          ? 'Unfinished upload discarded. The server cleanup could not be confirmed — any leftover parts are removed automatically within 7 days.'
          : 'Unfinished upload discarded.',
      ),
  });
  const uploadActive =
    upload.state.kind === 'hashing' || upload.state.kind === 'uploading' || nativeUploadPct != null;
  const uploadActiveRef = useRef(false);
  useEffect(() => {
    uploadActiveRef.current = uploadActive;
  }, [uploadActive]);

  useEffect(() => {
    const unsubscribe = navigation.addListener('beforeRemove', (e) => {
      if (allowLeaveRef.current || !uploadActiveRef.current) return;
      e.preventDefault();
      setCloseConfirm(true);
    });
    return unsubscribe;
  }, [navigation]);

  const requestClose = () => {
    if (uploadActive) {
      setCloseConfirm(true);
      return;
    }
    allowLeaveRef.current = true;
    navigation.goBack();
  };

  const confirmLeave = () => {
    allowLeaveRef.current = true;
    setCloseConfirm(false);
    navigation.goBack();
  };

  // ── File classification (faststart + bitrate warnings) ───────────
  const classifyWebFile = async (file: File, durationSeconds: number | null) => {
    try {
      const head = new Uint8Array(await file.slice(0, 128 * 1024).arrayBuffer());
      const tailStart = Math.max(0, file.size - 512 * 1024);
      const tail = new Uint8Array(await file.slice(tailStart).arrayBuffer());
      const layout = parseMp4Layout(head, tail, tailStart);
      setFileWarnings(
        hostedFileWarnings({ layout: layout.kind, sizeBytes: file.size, durationSeconds }),
      );
    } catch {
      setFileWarnings([]);
    }
  };

  const classifyNativeFile = async (
    uri: string,
    sizeBytes: number,
    durationSeconds: number | null,
  ) => {
    try {
      const readSlice = async (position: number, length: number): Promise<Uint8Array> => {
        const b64 = await FileSystem.readAsStringAsync(uri, {
          position,
          length,
          encoding: FileSystem.EncodingType.Base64,
        });
        const bin = atob(b64);
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return out;
      };
      const head = await readSlice(0, 128 * 1024);
      const tailStart = Math.max(0, sizeBytes - 512 * 1024);
      const tail = await readSlice(tailStart, 512 * 1024);
      const layout = parseMp4Layout(head, tail, tailStart);
      setFileWarnings(
        hostedFileWarnings({ layout: layout.kind, sizeBytes, durationSeconds }),
      );
    } catch {
      setFileWarnings([]);
    }
  };

  const noteFileName = (name: string) => {
    const base = name.replace(/\.[A-Za-z0-9]+$/, '').replace(/[_-]+/g, ' ').trim();
    if (base) setTitle((current) => (current.trim() ? current : base));
  };

  const onWebFilePicked = async (file: File, mode: 'fresh' | 'resume') => {
    setStepError(null);
    setNotice(null);
    noteFileName(file.name);
    const objectUrl = URL.createObjectURL(file);
    const probed = await probeVideoDuration(objectUrl).catch(() => null);
    URL.revokeObjectURL(objectUrl);
    void classifyWebFile(file, probed);
    pendingUploadRef.current = {
      fileName: file.name,
      contentType: file.type || null,
      sizeBytes: file.size,
      probedSeconds: probed,
    };
    if (mode === 'resume') upload.resume(file);
    else upload.start(file);
  };

  const pickFileWeb = (mode: 'fresh' | 'resume') => {
    const doc = (globalThis as { document?: Document }).document;
    if (!doc) return;
    const input = doc.createElement('input');
    input.type = 'file';
    input.accept = 'video/*';
    input.onchange = () => {
      const f = input.files?.[0];
      if (f) void onWebFilePicked(f, mode);
    };
    input.click();
  };

  const pickFileNative = async () => {
    const draft = hostedDraft;
    if (!draft) return;
    const pickedResult = await DocumentPicker.getDocumentAsync({
      type: ['video/mp4', 'video/webm', 'video/quicktime'],
      copyToCacheDirectory: true,
    });
    if (pickedResult.canceled || !pickedResult.assets?.[0]) return;
    const picked = pickedResult.assets[0];
    noteFileName(picked.name);
    const safeName = picked.name.replace(/[^A-Za-z0-9._-]+/g, '_');
    const key = `hosted/${draft.id}/${safeName}`;
    setStepError(null);
    setNotice(null);
    setNativeUploadPct(0);
    try {
      const probed = await probeVideoDuration(picked.uri).catch(() => null);
      if (picked.size != null && picked.size > 0) {
        void classifyNativeFile(picked.uri, picked.size, probed);
      }
      await uploadOriginalToR2(
        {
          uri: picked.uri,
          name: picked.name,
          mimeType: picked.mimeType ?? null,
          size: picked.size ?? 0,
        },
        key,
        (p) => setNativeUploadPct(Math.floor((p.loadedBytes / Math.max(1, p.totalBytes)) * 100)),
      );
      const assetRow = await upsertHostedAsset(
        draft.id,
        {
          r2ObjectKey: key,
          originalFilename: picked.name,
          contentType: picked.mimeType ?? null,
          sizeBytes: picked.size ?? null,
        },
        ctx.userId,
      );
      await persistProbedDuration(probed);
      setAsset(assetRow);
      setNotice('File uploaded. You can continue — it is verified when you deploy.');
    } catch (err) {
      setStepError(
        err instanceof HostedNotConfiguredError
          ? 'Hosting is not configured yet (R2_NOT_CONFIGURED) — finish the Cloudflare R2 setup before uploading.'
          : displayError(err),
      );
    } finally {
      setNativeUploadPct(null);
    }
  };

  // ── Step 1 → 2 ────────────────────────────────────────────────────
  const onSourceNext = async () => {
    if (!source || sourceBusy) return;
    setStepError(null);
    setNotice(null);
    if (source === 'youtube') {
      setStep(2);
      return;
    }
    // File path: the hosted draft row must exist before any upload
    // (the upload key and the asset row both hang off its id). It is
    // created once and reused if the admin wanders back and forth.
    if (hostedDraft) {
      setVideo(hostedDraft);
      setStep(2);
      return;
    }
    setSourceBusy(true);
    try {
      const draft = await createHostedVideoDraft(
        { title: 'New hosted recording', description: null },
        ctx.userId,
      );
      setHostedDraft(draft);
      setVideo(draft);
      setStep(2);
    } catch (err) {
      setStepError(displayError(err));
    } finally {
      setSourceBusy(false);
    }
  };

  // ── Step 2 — link fetch ───────────────────────────────────────────
  const onUrlChange = (value: string) => {
    setUrl(value);
    setFetchNotice(null);
    if (video && source === 'youtube') {
      // The preview must always be the video the link points to.
      setVideo(null);
      setThumbPick(null);
    }
  };

  const onFetch = async () => {
    if (fetchBusy) return;
    const input = url.trim();
    setStepError(null);
    setFetchNotice(null);
    if (!input) {
      setStepError('Paste a YouTube link first.');
      return;
    }
    setFetchBusy(true);
    try {
      const { video: fetched, reused } = await resolveVideoForQuickCreate(input, ctx.userId);
      setVideo(fetched);
      setTitle(fetched.title);
      setDescription(fetched.description ?? '');
      setThumbPick(null);
      setPresenterPick('original');
      setFetchNotice(
        reused
          ? 'That video is already in the library — using the existing copy. Continue when ready.'
          : 'Fetched and added to the library as a draft. Continue when ready.',
      );
    } catch (err) {
      setStepError(friendlyError(err));
    } finally {
      setFetchBusy(false);
    }
  };

  // ── Step 2 — file path permission (the publish gate) ─────────────
  const onSaveAuthorization = async () => {
    if (!hostedDraft || savingAuthz) return;
    if (!permissionConfirmed) {
      setStepError('Tick the confirmation first — publishing stays locked without it.');
      return;
    }
    setSavingAuthz(true);
    setStepError(null);
    try {
      await saveContentAuthorization(
        hostedDraft.id,
        {
          rightsHolder: 'Rights holder (confirmed by admin)',
          permissionNote:
            permissionNote.trim() || 'Permission confirmed by the admin in the app.',
          permissionReference: null,
          permissionDate: new Date().toISOString().slice(0, 10),
        },
        ctx.userId,
      );
      setHasAuthorization(true);
      setNotice('Permission recorded — publishing is unlocked for this recording.');
    } catch (err) {
      setStepError(displayError(err));
    } finally {
      setSavingAuthz(false);
    }
  };

  // ── Step 4 — thumbnail pick → crop sheet ─────────────────────────
  const onPickThumbnail = async () => {
    const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!permission.granted) {
      setStepError('Photo access is needed to choose a thumbnail.');
      return;
    }
    const picked = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      quality: 1,
    });
    if (picked.canceled || !picked.assets?.[0]) return;
    try {
      setCropSource(await resolveCropSource(picked.assets[0]));
    } catch (err) {
      setStepError(displayError(err));
    }
  };

  // ── Step 6 — schedule end auto-fill (start + real duration) ─────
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
  const syncEnd = (d: string, t: string, touched: boolean) => {
    if (touched) return;
    const parts = autoEndParts(d, t, video?.duration_seconds ?? null);
    if (parts) {
      setEndDate(parts.date);
      setEndTime(parts.time);
    }
  };
  const onSchedDateChange = (v: string) => {
    const d = maskDate(v);
    setSchedDate(d);
    syncEnd(d, schedTime, endTouched);
  };
  const onSchedTimeChange = (v: string) => {
    const t = maskTime(v);
    setSchedTime(t);
    syncEnd(schedDate, t, endTouched);
  };

  // ── Presenter resolution (the existing sentinel model) ──────────
  const resolvedPresenter = (v: Video) => {
    if (presenterPick === ADMIN_PRESENTER_CHANNEL_ID) {
      return { channelId: ADMIN_PRESENTER_CHANNEL_ID, channelTitle: ADMIN_PRESENTER_TITLE };
    }
    if (presenterPick === 'original') {
      return { channelId: v.channel_id ?? null, channelTitle: v.channel_title ?? null };
    }
    const found = APP_REGISTRY_CHANNELS.find((c) => c.youtubeChannelId === presenterPick);
    return found
      ? { channelId: found.youtubeChannelId, channelTitle: found.title }
      : { channelId: v.channel_id ?? null, channelTitle: v.channel_title ?? null };
  };
  const presenterLabel =
    presenterPick === ADMIN_PRESENTER_CHANNEL_ID
      ? ADMIN_PRESENTER_TITLE
      : presenterPick === 'original'
        ? video?.channel_title
          ? `Original channel — ${video.channel_title}`
          : 'Original channel'
        : (APP_REGISTRY_CHANNELS.find((c) => c.youtubeChannelId === presenterPick)?.title ??
          'Original channel');
  const presenterAvatarUrl =
    presenterPick === ADMIN_PRESENTER_CHANNEL_ID
      ? (ctx.profile.avatar_url ?? null)
      : presenterPick === 'original'
        ? null
        : (APP_REGISTRY_CHANNELS.find((c) => c.youtubeChannelId === presenterPick)?.avatarUrl ??
          null);

  // ── Step gating ───────────────────────────────────────────────────
  const durationKnown = video?.duration_seconds != null && video.duration_seconds > 0;
  const publishLocked = source === 'file' && !hasAuthorization;
  const nextEnabled =
    step === 1
      ? source != null && !sourceBusy
      : step === 2
        ? source === 'youtube'
          ? video != null
          : asset != null && !uploadActive
        : step === 3
          ? title.trim().length > 0
          : true;
  const nextHint =
    step === 2 && source === 'youtube' && video == null
      ? 'Fetch the video to continue.'
      : step === 2 && source === 'file' && asset == null
        ? 'Upload the file to continue.'
        : step === 3 && !title.trim()
          ? 'Give the recording a title to continue.'
          : null;

  const goNext = () => {
    setStepError(null);
    setNotice(null);
    if (step === 1) {
      void onSourceNext();
      return;
    }
    if (step === 6 && when === 'schedule') {
      const startIso = toIso(schedDate.trim(), schedTime.trim());
      if (!startIso) {
        setStepError('Enter the start date as YYYY-MM-DD and the time as HH:MM (24-hour).');
        return;
      }
      if (new Date(startIso).getTime() <= Date.now()) {
        setStepError('Start must be in the future — pick a later date or time.');
        return;
      }
      const endIso = toIso(endDate.trim(), endTime.trim());
      if (endIso && Date.parse(endIso) <= Date.parse(startIso)) {
        setStepError('The end must be after the start — check the end date/time.');
        return;
      }
    }
    setStep((s) => Math.min(7, s + 1));
  };

  const goBack = () => {
    setStepError(null);
    if (step === 1) {
      requestClose();
      return;
    }
    setStep((s) => Math.max(1, s - 1));
  };

  // ── Deploy ────────────────────────────────────────────────────────
  const onDeploy = async () => {
    if (deployBusy || !video) return;
    setDeployBusy(true);
    setDeployError(null);
    try {
      let v = video;
      // 1 · The admin's edits land on the video row itself, so they
      // show the same everywhere (the Quick Create rule).
      const nextTitle = title.trim();
      if (nextTitle && nextTitle !== v.title) {
        v = await updateVideoTitle(v, nextTitle, ctx.userId);
      }
      if (description !== (v.description ?? '')) {
        v = await setVideoDescription(v, description, ctx.userId);
      }
      if (thumbPick) {
        await setVideoThumbnail(v.id, thumbPick, ctx.userId);
        v = { ...v, thumbnail_url: thumbPick };
      }
      // 2 · Presenter: a non-original pick is written to the video
      // row too (best-effort, the Hosted flow's model), so the Watch
      // page and cards present the same presenter as the session.
      const presenter = resolvedPresenter(v);
      if (presenterPick !== 'original') {
        try {
          v = await setVideoChannel(v, presenter.channelId, presenter.channelTitle, ctx.userId);
        } catch {
          // The session (below) is what matters; this write is a bonus.
        }
      }
      // 3 · File path: the asset must be READY before anything
      // publishes — verify it now (the old flow's "Verify & make
      // ready" tap, folded into Deploy). A failure surfaces here
      // verbatim instead of failing silently.
      if (source === 'file' && when !== 'draft') {
        if (!asset) {
          throw new Error('The uploaded file is missing — go back to step 2 and upload it again.');
        }
        if (asset.status !== 'ready') {
          await verifyHostedAsset(asset.id, ctx.userId);
          const ready = await updateHostedAsset(
            asset,
            { status: 'ready', hlsMasterKey: asset.r2_object_key },
            ctx.userId,
          );
          setAsset(ready);
        }
      }
      // 4 · The chosen outcome.
      if (when === 'draft') {
        setVideo(v);
        setResult({
          kind: 'draft',
          sessionId: null,
          message: `Saved as draft: "${v.title}" — publish, schedule or Go LIVE any time from the library.`,
        });
        return;
      }
      if (when === 'publish') {
        const published = await setVideoPublishState(v, 'published', ctx.userId);
        setVideo(published);
        setResult({
          kind: 'publish',
          sessionId: null,
          message: `Published: "${published.title}" — it now appears in the app like a normal video.`,
        });
        return;
      }
      if (when === 'live') {
        const session = await goLiveNow(
          v,
          ctx.userId,
          presenterPick === 'original' ? null : presenter,
        );
        setResult({
          kind: 'live',
          sessionId: session.id,
          message: `LIVE now: "${v.title}" — playing as a session from this moment, presented by ${presenterLabel}.`,
        });
        return;
      }
      // schedule
      const startIso = toIso(schedDate.trim(), schedTime.trim());
      if (!startIso) {
        throw new Error('Enter the start date as YYYY-MM-DD and the time as HH:MM (24-hour).');
      }
      if (new Date(startIso).getTime() <= Date.now()) {
        throw new Error('Start must be in the future — go back a step and pick a later date or time.');
      }
      const endIso =
        toIso(endDate.trim(), endTime.trim()) ??
        (v.duration_seconds
          ? new Date(Date.parse(startIso) + v.duration_seconds * 1000).toISOString()
          : null);
      if (endIso && Date.parse(endIso) <= Date.parse(startIso)) {
        throw new Error('The end must be after the start — go back a step and check the end date/time.');
      }
      if (v.publish_state !== 'published') {
        v = await setVideoPublishState(v, 'published', ctx.userId);
      }
      const session = await createSession(
        {
          videoId: v.id,
          title: null,
          scheduledStartAt: startIso,
          scheduledEndAt: endIso,
          channelId: presenter.channelId,
          channelTitle: presenter.channelTitle,
        },
        ctx.userId,
      );
      setVideo(v);
      setResult({
        kind: 'schedule',
        sessionId: session.id,
        message: `Session scheduled — starts ${formatDateTime(startIso)}${endIso ? `, ends ${formatDateTime(endIso)}` : ''}. It shows as UPCOMING, then NOW PLAYING at that time.`,
      });
    } catch (err) {
      setDeployError(displayError(err));
    } finally {
      setDeployBusy(false);
    }
  };

  // ── Success screen ────────────────────────────────────────────────
  if (result) {
    return (
      <AdminScroll>
        <View style={styles.successBox}>
          <MaterialIcons name="check-circle" size={56} color={colors.success} />
          <SectionTitle>Done</SectionTitle>
          <Text style={styles.help}>{result.message}</Text>
        </View>
        {result.sessionId ? (
          <AdminButton
            title="View session"
            variant="primary"
            onPress={() =>
              rootNavigation.navigate('SessionWatch', { sessionId: result.sessionId as string })
            }
          />
        ) : result.kind === 'publish' && video ? (
          <AdminButton
            title="Watch video"
            variant="primary"
            onPress={() => rootNavigation.navigate('Watch', { videoRowId: video.id })}
          />
        ) : (
          <AdminButton
            title="View in library"
            variant="primary"
            onPress={() => navigation.navigate(source === 'file' ? 'AdminHosted' : 'AdminVideos')}
          />
        )}
        <AdminButton title="Add another" onPress={onAddAnother} />
        <AdminButton
          title="Back to Admin home"
          onPress={() => navigation.navigate('AdminOverview')}
        />
      </AdminScroll>
    );
  }

  const bannerSummary =
    upload.state.kind === 'paused'
      ? upload.state.summary
      : upload.state.kind === 'failed'
        ? upload.state.summary
        : null;
  const currentThumb = thumbPick ?? video?.thumbnail_url ?? null;

  return (
    <AdminScroll>
      {/* ── Step shell ── */}
      <View style={styles.shellHeader}>
        <Text style={styles.stepCount}>
          Step {step} of 7
        </Text>
        <Pressable
          onPress={requestClose}
          style={styles.closeButton}
          accessibilityRole="button"
          accessibilityLabel="Close the Add video flow"
        >
          <MaterialIcons name="close" size={22} color={colors.text} />
        </Pressable>
      </View>
      <View style={styles.progressRow}>
        {STEP_TITLES.map((t, i) => (
          <View
            key={t}
            style={[styles.progressSeg, i < step && styles.progressSegOn]}
          />
        ))}
      </View>
      <SectionTitle>{STEP_TITLES[step - 1]}</SectionTitle>

      {closeConfirm ? (
        <View style={styles.confirmBox}>
          <Text style={styles.confirmText}>
            An upload is still running. Leaving now stops it — the draft stays under Hosted
            videos, where you can finish it later.
          </Text>
          <View style={styles.actions}>
            <AdminButton title="Keep uploading" variant="primary" onPress={() => setCloseConfirm(false)} />
            <AdminButton title="Leave anyway" variant="danger" onPress={confirmLeave} />
          </View>
        </View>
      ) : null}

      {stepError ? <ErrorBanner message={stepError} /> : null}
      {notice ? <Text style={styles.notice}>{notice}</Text> : null}

      {/* ── STEP 1 · Source ── */}
      {step === 1 ? (
        <View style={styles.stepBody}>
          <OptionCard
            icon="link"
            title="YouTube link"
            sub="Paste a link — the title, length and thumbnail are fetched from YouTube. The recording plays in the official embedded player."
            selected={source === 'youtube'}
            onPress={() => setSource('youtube')}
          />
          <OptionCard
            icon="upload-file"
            title="Upload file"
            sub="An original file from the rights holder, stored in the app's own hosting. Never a file downloaded from YouTube."
            selected={source === 'file'}
            onPress={() => setSource('file')}
          />
        </View>
      ) : null}

      {/* ── STEP 2 · The item itself ── */}
      {step === 2 && source === 'youtube' ? (
        <View style={styles.stepBody}>
          {!isYouTubeConfigured ? (
            <ErrorBanner message="YouTube Data API is not configured (no API key set), so metadata cannot be fetched." />
          ) : null}
          <Text style={adminStyles.fieldLabel}>YouTube link or video ID</Text>
          <TextInput
            style={adminStyles.input}
            value={url}
            onChangeText={onUrlChange}
            placeholder="https://www.youtube.com/watch?v=…"
            placeholderTextColor={colors.textSecondary}
            autoCapitalize="none"
            autoCorrect={false}
            accessibilityLabel="YouTube link or video ID"
          />
          <AdminButton
            title={fetchBusy ? 'Fetching from YouTube…' : 'Fetch video'}
            variant="primary"
            disabled={fetchBusy || !url.trim() || !isYouTubeConfigured}
            onPress={() => void onFetch()}
          />
          {fetchNotice ? <Text style={styles.notice}>{fetchNotice}</Text> : null}
          {video ? (
            <View style={styles.previewRow}>
              {video.thumbnail_url ? (
                <Image source={{ uri: video.thumbnail_url }} style={styles.previewThumb} />
              ) : (
                <View style={[styles.previewThumb, styles.previewThumbEmpty]} />
              )}
              <View style={styles.previewMeta}>
                <Text style={styles.cardTitle} numberOfLines={2}>
                  {video.title}
                </Text>
                <Text style={styles.meta}>
                  Length {formatDuration(video.duration_seconds)}
                  {video.channel_title ? ` · ${video.channel_title}` : ''}
                </Text>
              </View>
            </View>
          ) : null}
        </View>
      ) : null}

      {step === 2 && source === 'file' ? (
        <View style={styles.stepBody}>
          <Text style={styles.help}>
            Hosted videos are ORIGINAL files supplied by the rights holder — never downloaded
            from YouTube. Playback uses short-lived signed URLs; watching is never gated on
            sign-in.
          </Text>

          {asset ? (
            <Text style={styles.meta}>
              {asset.original_filename ?? asset.r2_object_key} · {asset.status} ·{' '}
              {asset.size_bytes != null
                ? `${(asset.size_bytes / 1_000_000).toFixed(1)} MB`
                : 'size unknown'}{' '}
              · {formatDuration(asset.duration_seconds ?? video?.duration_seconds ?? null)}
            </Text>
          ) : (
            <Text style={styles.meta}>No file uploaded yet.</Text>
          )}
          {fileWarnings.map((w) => (
            <View key={w.slice(0, 32)} style={styles.fileWarning}>
              <Text style={styles.fileWarningText}>⚠ {w}</Text>
            </View>
          ))}

          {Platform.OS === 'web' ? (
            <>
              {upload.state.kind === 'hashing' ? (
                <>
                  <Text style={styles.meta}>
                    Checking the file (integrity hash)…{' '}
                    {Math.floor(
                      (upload.state.hashedBytes / Math.max(1, upload.state.totalBytes)) * 100,
                    )}
                    %
                  </Text>
                  <View style={styles.actions}>
                    <AdminButton title="Cancel" onPress={upload.cancel} />
                  </View>
                </>
              ) : null}
              {upload.state.kind === 'uploading' ? (
                <>
                  <Text style={styles.meta}>
                    Uploading…{' '}
                    {Math.floor(
                      (upload.state.progress.loadedBytes /
                        Math.max(1, upload.state.progress.totalBytes)) *
                        100,
                    )}
                    %
                    {upload.state.resumable
                      ? ` · Part ${upload.state.partsDone} of ${upload.state.partsTotal}`
                      : ''}
                  </Text>
                  {upload.state.resumable ? (
                    <View style={styles.actions}>
                      <AdminButton title="Pause" onPress={upload.pause} />
                      <AdminButton title="Cancel upload" onPress={upload.cancel} />
                    </View>
                  ) : null}
                </>
              ) : null}
              {bannerSummary ? (
                <View style={styles.uploadBanner}>
                  <Text style={styles.cardTitle}>
                    {upload.state.kind === 'failed' ? 'Upload did not finish' : 'Unfinished upload'}
                  </Text>
                  {upload.state.kind === 'failed' ? (
                    <Text style={styles.help}>{upload.state.message}</Text>
                  ) : null}
                  <Text style={styles.meta}>
                    {bannerSummary.fileName ?? bannerSummary.key}
                    {bannerSummary.totalBytes != null
                      ? ` · ${(bannerSummary.totalBytes / 1_000_000).toFixed(1)} MB`
                      : ''}
                    {bannerSummary.partsDone != null && bannerSummary.partsTotal != null
                      ? ` · ${bannerSummary.partsDone} of ${bannerSummary.partsTotal} parts already uploaded`
                      : ''}
                    {bannerSummary.createdAt != null
                      ? ` · started ${formatAge(bannerSummary.createdAt)}`
                      : ''}
                  </Text>
                  <Text style={styles.help}>
                    To continue, pick the exact same file again — parts already uploaded are not
                    sent again.
                  </Text>
                  <View style={styles.actions}>
                    <AdminButton
                      title="Resume — pick the same file"
                      variant="primary"
                      onPress={() => pickFileWeb('resume')}
                    />
                    <AdminButton title="Discard upload" onPress={upload.discard} />
                  </View>
                </View>
              ) : null}
              {upload.state.kind === 'failed' && !upload.state.summary ? (
                <Text style={styles.help}>{upload.state.message}</Text>
              ) : null}
              {upload.state.kind === 'idle' ||
              upload.state.kind === 'uploaded' ||
              (upload.state.kind === 'failed' && !upload.state.summary) ? (
                <AdminButton
                  title={asset ? 'Upload a different file' : 'Choose original file & upload'}
                  variant="primary"
                  onPress={() => pickFileWeb('fresh')}
                />
              ) : null}
            </>
          ) : (
            <AdminButton
              title={
                nativeUploadPct != null
                  ? `Uploading… ${nativeUploadPct}%`
                  : asset
                    ? 'Upload a different file'
                    : 'Choose video file from this phone & upload'
              }
              variant="primary"
              disabled={nativeUploadPct != null}
              onPress={() => void pickFileNative()}
            />
          )}

          {/* Permission — the publish gate, recorded in this step */}
          <Text style={styles.subhead}>Rights holder permission (required to publish)</Text>
          {hasAuthorization ? (
            <Text style={styles.help}>
              Permission is recorded — publishing is unlocked for this recording.
            </Text>
          ) : (
            <>
              <AdminButton
                title={
                  permissionConfirmed
                    ? '☑ I have the rights holder\u2019s permission for this recording'
                    : '☐ I have the rights holder\u2019s permission for this recording'
                }
                variant={permissionConfirmed ? 'primary' : 'secondary'}
                disabled={uploadActive}
                onPress={() => setPermissionConfirmed((v) => !v)}
              />
              <Text style={adminStyles.fieldLabel}>Permission note (optional)</Text>
              <TextInput
                style={adminStyles.input}
                value={permissionNote}
                onChangeText={setPermissionNote}
                placeholder="Note (optional — who gave permission, when)"
                placeholderTextColor={colors.textSecondary}
                accessibilityLabel="Permission note (optional)"
              />
              <AdminButton
                title={savingAuthz ? 'Saving…' : 'Save permission'}
                variant="primary"
                disabled={savingAuthz || uploadActive || !permissionConfirmed}
                onPress={() => void onSaveAuthorization()}
              />
              <Text style={styles.help}>
                Without it the recording can still be saved as a draft, but publishing stays
                locked — the database itself refuses it.
              </Text>
            </>
          )}
        </View>
      ) : null}

      {/* ── STEP 3 · Details ── */}
      {step === 3 ? (
        <View style={styles.stepBody}>
          <Text style={adminStyles.fieldLabel}>Recording title</Text>
          <TextInput
            style={adminStyles.input}
            value={title}
            onChangeText={setTitle}
            placeholder={video?.title ?? 'Recording title'}
            placeholderTextColor={colors.textSecondary}
            accessibilityLabel="Recording title"
          />
          <Text style={adminStyles.fieldLabel}>Description (shown under the video)</Text>
          <TextInput
            style={[adminStyles.input, styles.descInput]}
            value={description}
            onChangeText={setDescription}
            placeholder="Write the description the sangat will read…"
            placeholderTextColor={colors.textSecondary}
            multiline
            numberOfLines={4}
            accessibilityLabel="Description (shown under the video)"
          />
          <Text style={styles.help}>
            Length {formatDuration(video?.duration_seconds ?? null)} — the session end is always
            the start plus this real length.
          </Text>
        </View>
      ) : null}

      {/* ── STEP 4 · Thumbnail ── */}
      {step === 4 ? (
        <View style={styles.stepBody}>
          {currentThumb ? (
            <Image source={{ uri: currentThumb }} style={styles.bigThumb} />
          ) : (
            <View style={[styles.bigThumb, styles.previewThumbEmpty]}>
              <Text style={styles.help}>No thumbnail yet</Text>
            </View>
          )}
          <Text style={styles.help}>
            {source === 'file'
              ? 'A hosted recording has no YouTube thumbnail to borrow — without one, its cards render black in the app.'
              : 'This is the picture on every card. Keep the fetched one, or pick your own photo.'}
            {thumbPick ? ' Your picked photo will be saved when you deploy.' : ''}
          </Text>
          <View style={styles.actions}>
            <AdminButton
              title={currentThumb ? 'Change thumbnail' : 'Upload thumbnail'}
              variant="primary"
              onPress={() => void onPickThumbnail()}
            />
            {thumbPick ? (
              <AdminButton title="Use the original instead" onPress={() => setThumbPick(null)} />
            ) : null}
          </View>
          <Text style={styles.help}>You can also skip this step — Next keeps the current picture.</Text>
        </View>
      ) : null}

      {/* ── STEP 5 · Presenter ── */}
      {step === 5 ? (
        <View style={styles.stepBody}>
          <Text style={styles.help}>
            Who this recording shows under — on its cards, its page and its session.
          </Text>
          <OptionCard
            avatarUrl={ctx.profile.avatar_url ?? null}
            avatarLetter="A"
            title={ADMIN_PRESENTER_TITLE}
            sub="Your profile photo with this label, instead of a channel."
            selected={presenterPick === ADMIN_PRESENTER_CHANNEL_ID}
            onPress={() => setPresenterPick(ADMIN_PRESENTER_CHANNEL_ID)}
          />
          <OptionCard
            icon="smart-display"
            title={
              video?.channel_title
                ? `Original channel — ${video.channel_title}`
                : 'Original channel'
            }
            sub={
              source === 'file'
                ? 'The channel recorded on the recording itself (an uploaded file usually has none).'
                : 'The channel this recording originally came from.'
            }
            selected={presenterPick === 'original'}
            onPress={() => setPresenterPick('original')}
          />
          {APP_REGISTRY_CHANNELS.filter((c) => c.youtubeChannelId).map((c) => (
            <OptionCard
              key={c.youtubeChannelId}
              avatarUrl={c.avatarUrl}
              avatarLetter={c.title.charAt(0)}
              title={c.title}
              sub={c.handle ?? undefined}
              selected={presenterPick === c.youtubeChannelId}
              onPress={() => setPresenterPick(c.youtubeChannelId as string)}
            />
          ))}
        </View>
      ) : null}

      {/* ── STEP 6 · When ── */}
      {step === 6 ? (
        <View style={styles.stepBody}>
          <OptionCard
            icon="public"
            title="Publish now"
            sub="The video appears in the app right away, like a normal video. No session."
            selected={when === 'publish'}
            disabled={publishLocked}
            onPress={() => setWhen('publish')}
          />
          <OptionCard
            icon="live-tv"
            title="Go LIVE now"
            sub="Starts as a session this very moment — NOW PLAYING, with live chat and the real sangat count."
            selected={when === 'live'}
            disabled={publishLocked || !durationKnown}
            onPress={() => setWhen('live')}
          />
          <OptionCard
            icon="schedule"
            title="Schedule"
            sub="Starts on its own at the day and time you pick — you do not need to be here."
            selected={when === 'schedule'}
            disabled={publishLocked || !durationKnown}
            onPress={() => {
              setWhen('schedule');
              syncEnd(schedDate, schedTime, endTouched);
            }}
          />
          <OptionCard
            icon="drafts"
            title="Save as draft"
            sub="Only saves the recording and your edits to the library. Publish or schedule later."
            selected={when === 'draft'}
            onPress={() => setWhen('draft')}
          />
          {publishLocked ? (
            <Text style={styles.help}>
              Publish, Go LIVE and Schedule are locked until the rights holder permission is
              recorded — go back to step 2 to save it. Saving as a draft always works.
            </Text>
          ) : null}
          {!durationKnown && !publishLocked ? (
            <Text style={styles.help}>
              This recording&apos;s length could not be measured, so it cannot run as a session
              yet — a session&apos;s end must be its start plus the real length. Publish or save
              as draft instead.
            </Text>
          ) : null}
          {when === 'schedule' ? (
            <>
              <View style={styles.dateRow}>
                <View style={styles.dateField}>
                  <Text style={adminStyles.fieldLabel}>Start date</Text>
                  <TextInput
                    style={adminStyles.input}
                    value={schedDate}
                    onChangeText={onSchedDateChange}
                    maxLength={10}
                    placeholder="YYYY-MM-DD"
                    placeholderTextColor={colors.textSecondary}
                    autoCapitalize="none"
                    autoCorrect={false}
                    keyboardType="numbers-and-punctuation"
                    accessibilityLabel="Start date"
                  />
                </View>
                <View style={styles.dateField}>
                  <Text style={adminStyles.fieldLabel}>Start time</Text>
                  <TextInput
                    style={adminStyles.input}
                    value={schedTime}
                    onChangeText={onSchedTimeChange}
                    maxLength={5}
                    placeholder="16:00"
                    placeholderTextColor={colors.textSecondary}
                    autoCapitalize="none"
                    autoCorrect={false}
                    keyboardType="numbers-and-punctuation"
                    accessibilityLabel="Start time"
                  />
                </View>
              </View>
              <View style={styles.dateRow}>
                <View style={styles.dateField}>
                  <Text style={adminStyles.fieldLabel}>End date (auto)</Text>
                  <TextInput
                    style={adminStyles.input}
                    value={endDate}
                    onChangeText={(v) => {
                      setEndTouched(true);
                      setEndDate(maskDate(v));
                    }}
                    maxLength={10}
                    placeholder="YYYY-MM-DD"
                    placeholderTextColor={colors.textSecondary}
                    autoCapitalize="none"
                    autoCorrect={false}
                    keyboardType="numbers-and-punctuation"
                    accessibilityLabel="End date (auto)"
                  />
                </View>
                <View style={styles.dateField}>
                  <Text style={adminStyles.fieldLabel}>End time (auto)</Text>
                  <TextInput
                    style={adminStyles.input}
                    value={endTime}
                    onChangeText={(v) => {
                      setEndTouched(true);
                      setEndTime(maskTime(v));
                    }}
                    maxLength={5}
                    placeholder="18:00"
                    placeholderTextColor={colors.textSecondary}
                    autoCapitalize="none"
                    autoCorrect={false}
                    keyboardType="numbers-and-punctuation"
                    accessibilityLabel="End time (auto)"
                  />
                </View>
              </View>
              <Text style={styles.help}>
                Dates are YYYY-MM-DD and times 24-hour HH:MM in your device&apos;s local time.
                The end is filled automatically — start + the recording&apos;s length — and
                follows the start until you change it yourself.
                {endTouched ? ' You changed the end by hand; it will stay as you set it.' : ''}
              </Text>
            </>
          ) : null}
        </View>
      ) : null}

      {/* ── STEP 7 · Review + Deploy ── */}
      {step === 7 ? (
        <View style={styles.stepBody}>
          <View style={styles.reviewCard}>
            {currentThumb ? (
              <Image source={{ uri: currentThumb }} style={styles.bigThumb} />
            ) : (
              <View style={[styles.bigThumb, styles.previewThumbEmpty]} />
            )}
            <Text style={styles.cardTitle} numberOfLines={2}>
              {title.trim() || video?.title}
            </Text>
            <View style={styles.reviewRow}>
              {presenterAvatarUrl ? (
                <Image source={{ uri: presenterAvatarUrl }} style={styles.reviewAvatar} />
              ) : presenterPick === ADMIN_PRESENTER_CHANNEL_ID ? (
                <View style={[styles.reviewAvatar, styles.optionAvatarFallback]}>
                  <Text style={styles.optionAvatarLetter}>A</Text>
                </View>
              ) : null}
              <Text style={styles.meta}>Presented by: {presenterLabel}</Text>
            </View>
            <Text style={styles.meta}>
              Source:{' '}
              {source === 'file'
                ? `Uploaded file${asset ? ` · ${asset.original_filename ?? asset.r2_object_key} · ${asset.status === 'ready' ? 'ready ✓' : 'will be verified on deploy'}` : ''}`
                : 'YouTube link (official embedded player)'}
            </Text>
            <Text style={styles.meta}>Length: {formatDuration(video?.duration_seconds ?? null)}</Text>
            <Text style={styles.meta}>
              When:{' '}
              {when === 'publish'
                ? 'Publish now'
                : when === 'live'
                  ? 'Go LIVE now'
                  : when === 'draft'
                    ? 'Save as draft'
                    : `Schedule — starts ${schedDate} at ${schedTime}, ends ${endDate} at ${endTime}`}
            </Text>
          </View>
          {deployError ? <ErrorBanner message={deployError} /> : null}
          <AdminButton
            title={deployBusy ? 'Deploying…' : 'Deploy'}
            variant="primary"
            disabled={deployBusy}
            onPress={() => void onDeploy()}
            style={styles.deployButton}
          />
        </View>
      ) : null}

      {/* ── Footer ── */}
      <View style={styles.footer}>
        <AdminButton title={step === 1 ? 'Cancel' : 'Back'} onPress={goBack} disabled={deployBusy} />
        {step < 7 ? (
          <AdminButton
            title={step === 1 && sourceBusy ? 'Preparing…' : 'Next'}
            variant="primary"
            disabled={!nextEnabled || deployBusy}
            onPress={goNext}
          />
        ) : null}
      </View>
      {nextHint && step < 7 ? <Text style={styles.help}>{nextHint}</Text> : null}

      <ThumbnailCropSheet
        source={cropSource}
        onCancel={() => setCropSource(null)}
        onDone={(dataUri) => {
          setCropSource(null);
          setThumbPick(dataUri);
          setStepError(null);
        }}
      />
    </AdminScroll>
  );
}

/**
 * Admin — Add video (user order, 30 Nov 2026): ONE step-by-step flow
 * for every new recording, like YouTube's upload — pick the source
 * (YouTube link or an uploaded rights-holder file), then details,
 * thumbnail, presenter, when — and Deploy. It replaces the three old
 * add paths (Videos fetch-and-add, the Hosted create form, Sessions
 * Quick Create); the library/manage lists stay as they were.
 */
export function AdminAddVideoScreen({ navigation }: Props) {
  const [runId, setRunId] = useState(0);
  return (
    <AdminGate>
      {(ctx) => (
        <WizardContent
          key={runId}
          ctx={ctx}
          navigation={navigation}
          onAddAnother={() => setRunId((n) => n + 1)}
        />
      )}
    </AdminGate>
  );
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    shellHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
    },
    stepCount: { ...typography.metadata, color: colors.textSecondary, textTransform: 'uppercase' },
    closeButton: {
      minWidth: 44,
      minHeight: 44,
      alignItems: 'center',
      justifyContent: 'center',
    },
    progressRow: { flexDirection: 'row', gap: spacing.xs },
    progressSeg: {
      flex: 1,
      height: 4,
      borderRadius: 2,
      backgroundColor: colors.surfaceVariant,
    },
    progressSegOn: { backgroundColor: colors.accent },
    stepBody: { gap: spacing.md },
    help: { ...typography.body, color: colors.textSecondary },
    notice: { ...typography.body, color: colors.success },
    meta: { ...typography.metadata, color: colors.textSecondary },
    cardTitle: { ...typography.cardTitle, color: colors.text },
    subhead: { ...typography.chip, color: colors.text, marginTop: spacing.sm },
    optionCard: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      minHeight: 72,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: radii.card,
      padding: spacing.md,
      backgroundColor: colors.surface,
    },
    optionCardOn: { borderColor: colors.accent, backgroundColor: colors.surfaceVariant },
    optionDisabled: { opacity: 0.45 },
    optionAvatar: { width: 40, height: 40, borderRadius: 20, backgroundColor: colors.surfaceVariant },
    optionAvatarFallback: { alignItems: 'center', justifyContent: 'center' },
    optionAvatarLetter: { ...typography.cardTitle, color: colors.textSecondary },
    optionText: { flex: 1, gap: spacing.xs },
    optionTitle: { ...typography.cardTitle, color: colors.text },
    optionSub: { ...typography.metadata, color: colors.textSecondary },
    previewRow: { flexDirection: 'row', gap: spacing.md, alignItems: 'center' },
    previewThumb: { width: 120, height: 68, borderRadius: 8, backgroundColor: colors.surfaceVariant },
    previewThumbEmpty: { borderWidth: 1, borderColor: colors.border },
    previewMeta: { flex: 1, gap: spacing.xs },
    bigThumb: { width: '100%', aspectRatio: 16 / 9, borderRadius: radii.card, backgroundColor: colors.surfaceVariant },
    descInput: { minHeight: 96, textAlignVertical: 'top' },
    fileWarning: {
      borderWidth: 1,
      borderColor: colors.danger,
      borderRadius: radii.card,
      padding: spacing.md,
      backgroundColor: colors.dangerSurface,
    },
    fileWarningText: { ...typography.body, color: colors.danger },
    uploadBanner: {
      gap: spacing.sm,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: radii.card,
      padding: spacing.md,
      backgroundColor: colors.background,
    },
    actions: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm, alignItems: 'center' },
    dateRow: { flexDirection: 'row', gap: spacing.md },
    dateField: { flex: 1 },
    reviewCard: {
      gap: spacing.sm,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: radii.card,
      padding: spacing.md,
      backgroundColor: colors.surface,
    },
    reviewRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
    reviewAvatar: { width: 28, height: 28, borderRadius: 14, backgroundColor: colors.surfaceVariant },
    deployButton: { minHeight: 52 },
    footer: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      gap: spacing.md,
      marginTop: spacing.sm,
    },
    confirmBox: {
      gap: spacing.sm,
      borderWidth: 1,
      borderColor: colors.danger,
      borderRadius: radii.card,
      padding: spacing.md,
      backgroundColor: colors.dangerSurface,
    },
    confirmText: { ...typography.body, color: colors.danger },
    successBox: { alignItems: 'center', gap: spacing.md, paddingVertical: spacing.lg },
  });
