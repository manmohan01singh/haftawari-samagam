import { useNavigation, type NavigationProp } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import * as ImagePicker from 'expo-image-picker';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Image, Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { radii, spacing, typography, useTheme, type ThemeColors } from '../../../theme';
import type { AdminStackParamList, RootStackParamList } from '../../../navigation/types';
import type { HostedAsset, Video } from '../../../types/database';
import { isYouTubeConfigured, parseYouTubeVideoId } from '../../../lib/youtube';
import { useAspectHeight } from '../../../lib/useAspectHeight';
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
import { probeVideoDuration } from '../../hosted/hostedProbe';
import { uploadOriginalToR2 } from '../../hosted/hostedUpload';
import { useHostedUpload } from '../../hosted/useHostedUpload';
import { HostedNotConfiguredError } from '../../hosted/hostedService';
import { hostedFileWarnings, parseMp4Layout } from '../../hosted/mp4Layout';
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
  AdminScroll,
  ConfirmButton,
  ErrorBanner,
  SectionTitle,
  createAdminStyles,
  formatDateTime,
  formatDuration,
  friendlyError,
} from '../components/AdminUi';
import { DateTimeField } from '../components/DateTimeField';
import { sessionStartVerdict } from '../sessionStartRule';
import {
  formatDateTimeHuman,
  formatTimeHumanFromIso,
} from '../components/dateTimeFormat';
import { OptionCard } from '../components/OptionCard';
import { PermissionSwitch } from '../components/PermissionSwitch';
import {
  PresenterPickerSheet,
  PresenterRow,
  PRESENTER_PICK_ORIGINAL,
  presenterPickAvatarUrl,
  presenterPickLabel,
  resolvePresenterPick,
} from '../components/PresenterPickerSheet';
import { ADMIN_PRESENTER_CHANNEL_ID } from '../../channel/presenter';
import { useActiveChannels } from '../../channels/channelsService';
import { useChannelAvatars } from '../../channels/useChannelAvatars';
import { useOwnBuiltInAvatarSource } from '../../avatar/useOwnBuiltInAvatar';
import { Image as ExpoImage } from 'expo-image';

type Props = NativeStackScreenProps<AdminStackParamList, 'AdminAddVideo'>;

type SourceKind = 'youtube' | 'file';
type WhenKind = 'publish' | 'live' | 'schedule' | 'draft';

// The 4-step map (spec P0-1, modelled on YouTube Studio's upload):
// source → the video itself → ONE Details screen (title,
// description, thumbnail, presenter) → a When screen whose cards
// COMMIT — there is no separate review/deploy step.
const STEP_TITLES = ['Where is the recording?', 'Your video', 'Details', 'When?'];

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

/** "started 2 h ago" for the resumable-upload banner. */
function formatAge(createdAt: number): string {
  const mins = Math.max(0, Math.round((Date.now() - createdAt) / 60_000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs} h ago`;
  return `${Math.round(hrs / 24)} d ago`;
}

/** Today at 16:00 local, as an ISO string — the schedule default. */
function defaultStartIso(): string {
  const d = new Date();
  d.setHours(16, 0, 0, 0);
  return d.toISOString();
}

/**
 * A When-screen outcome card: tapping it COMMITS (or expands its
 * confirm/schedule controls in place) — it is a button, not a
 * radio, so it carries no radio affordance.
 */
function CommitCard({
  icon,
  title,
  sub,
  onPress,
  disabled,
  expanded,
}: {
  icon: string;
  title: string;
  sub?: string;
  onPress: () => void;
  disabled?: boolean;
  expanded?: boolean;
}) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  return (
    <Pressable
      style={[styles.commitCard, expanded && styles.commitCardOn, disabled && styles.optionDisabled]}
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityState={{ disabled: !!disabled, expanded: !!expanded }}
      accessibilityLabel={sub ? `${title}. ${sub}` : title}
    >
      <MaterialIcons
        name={icon as never}
        size={28}
        color={expanded ? colors.accent : colors.textSecondary}
      />
      <View style={styles.optionText}>
        <Text style={styles.optionTitle}>{title}</Text>
        {sub ? <Text style={styles.optionSub}>{sub}</Text> : null}
      </View>
      <MaterialIcons name="chevron-right" size={22} color={colors.textSecondary} />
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
  // TV fix (SW v104): measured explicit height for the preview thumb.
  const thumbAspect = useAspectHeight();
  const rootNavigation = useNavigation<NavigationProp<RootStackParamList>>();
  // Resolved channels (API-filled logos) for the presenter review
  // line — the static registry carries no logos for 7 of 9 channels.
  const { channels: resolvedChannels } = useActiveChannels();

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
  const lastFetchInputRef = useRef('');

  // Step 2 — file path
  const [asset, setAsset] = useState<HostedAsset | null>(null);
  const [hasAuthorization, setHasAuthorization] = useState(false);
  const [nativeUploadPct, setNativeUploadPct] = useState<number | null>(null);
  const [fileWarnings, setFileWarnings] = useState<string[]>([]);

  const [stepError, setStepError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Step 3 — details (title, description, thumbnail, presenter)
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [descOpen, setDescOpen] = useState(false);
  // A picked photo is held as a data URI and only saved onto the
  // video row at the commit, like Quick Create did.
  const [thumbPick, setThumbPick] = useState<string | null>(null);
  // SW v146: the pick's HQ twin (temporary R2 copy), saved with it.
  const [thumbPickHq, setThumbPickHq] = useState<string | null>(null);
  const [cropSource, setCropSource] = useState<CropSource | null>(null);
  // Presenter: 'original' | 'admin' | a registry channel id
  const [presenterPick, setPresenterPick] = useState<string>('original');
  const [presenterSheetOpen, setPresenterSheetOpen] = useState(false);
  // The admin's picked built-in avatar (profiles.avatar_id, mirrored
  // in the device avatar store): every presenter preview below shows
  // IT for the "Uploaded by Admin" pick, not the Google photo —
  // the item-E precedence the sangat-facing surfaces already use.
  const ownBuiltInAvatar = useOwnBuiltInAvatarSource();

  // Step 4 — when: the cards commit directly; two of them expand
  // in place (Go LIVE's confirm, Schedule's date/time).
  const [expanded, setExpanded] = useState<'live' | 'schedule' | null>(null);
  // BACKDATED LIVE (user, 3 Dec 2026): the Go LIVE card's optional
  // "Samagam started at" — null means Now (the default, unchanged);
  // a past time counts the session from that moment so everyone
  // joins at the live position.
  const [liveStartedAtIso, setLiveStartedAtIso] = useState<string | null>(null);
  const [liveStartError, setLiveStartError] = useState<string | null>(null);
  const [schedStartIso, setSchedStartIso] = useState<string>(defaultStartIso);
  const [schedEndIso, setSchedEndIso] = useState<string | null>(null);
  const [endChangeOpen, setEndChangeOpen] = useState(false);

  // Commit + success
  const [deployBusy, setDeployBusy] = useState(false);
  const [committing, setCommitting] = useState<WhenKind | null>(null);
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
      setNotice('File uploaded. You can continue — it is checked when you finish.');
    } catch (err) {
      setStepError(
        err instanceof HostedNotConfiguredError
          ? 'Hosting is not configured yet — finish the Cloudflare storage setup before uploading.'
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

  // P1-5: the moment a file is chosen, its base name becomes the
  // draft's title — in the field AND on the draft row itself, so an
  // abandoned draft is recognisable in the Hosted library instead
  // of sitting there as "New hosted recording".
  const noteFileName = (name: string) => {
    const base = name.replace(/\.[A-Za-z0-9]+$/, '').replace(/[_-]+/g, ' ').trim();
    if (!base) return;
    setTitle((current) => (current.trim() ? current : base));
    const draft = hostedDraft;
    if (draft && draft.title === 'New hosted recording') {
      void (async () => {
        try {
          const updated = await updateVideoTitle(draft, base, ctx.userId);
          setHostedDraft(updated);
          setVideo((prev) => (prev && prev.id === updated.id ? updated : prev));
        } catch {
          // Best-effort — the title field above already carries it.
        }
      })();
    }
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
      setNotice('File uploaded. You can continue — it is checked when you finish.');
    } catch (err) {
      setStepError(
        err instanceof HostedNotConfiguredError
          ? 'Hosting is not configured yet — finish the Cloudflare storage setup before uploading.'
          : displayError(err),
      );
    } finally {
      setNativeUploadPct(null);
    }
  };

  // ── Auto-open the file picker on arrival at the file step ──────
  // The Studio behaviour: choosing "Upload a file" leads straight
  // to the system picker. The "Choose file" button in the step
  // stays as the fallback for browsers that block a programmatic
  // open. Once only — a cancelled pick never re-opens on its own.
  const autoPickTriedRef = useRef(false);
  const pickFnsRef = useRef<{
    web: (mode: 'fresh' | 'resume') => void;
    native: () => Promise<void>;
  } | null>(null);
  useEffect(() => {
    pickFnsRef.current = { web: pickFileWeb, native: pickFileNative };
  });
  const uploadState = upload.state;
  const hasResumableBanner =
    uploadState.kind === 'paused' ||
    (uploadState.kind === 'failed' && uploadState.summary != null);
  useEffect(() => {
    if (step !== 2 || source !== 'file' || autoPickTriedRef.current) return;
    if (asset || nativeUploadPct != null) return;
    if (Platform.OS === 'web' && (uploadState.kind !== 'idle' || hasResumableBanner)) return;
    autoPickTriedRef.current = true;
    const fns = pickFnsRef.current;
    if (!fns) return;
    if (Platform.OS === 'web') fns.web('fresh');
    else void fns.native();
  }, [step, source, asset, nativeUploadPct, uploadState, hasResumableBanner]);

  // ── Step 1: a tap on a source card advances immediately ─────────
  const chooseSource = async (kind: SourceKind) => {
    if (sourceBusy) return;
    setStepError(null);
    setNotice(null);
    setSource(kind);
    if (kind === 'youtube') {
      setStep(2);
      return;
    }
    // File path: the hosted draft row must exist before any upload
    // (the upload key and the asset row both hang off its id). It is
    // created once, during this transition, and reused if the admin
    // wanders back and forth.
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

  // ── Step 2 — link fetch (manual button + auto-fetch on paste) ───
  const doFetch = useCallback(
    async (rawInput: string) => {
      const input = rawInput.trim();
      if (!input || lastFetchInputRef.current === input) return;
      lastFetchInputRef.current = input;
      setStepError(null);
      setFetchNotice(null);
      setFetchBusy(true);
      try {
        const { video: fetched, reused } = await resolveVideoForQuickCreate(input, ctx.userId);
        setVideo(fetched);
        setTitle(fetched.title);
        setDescription(fetched.description ?? '');
        setDescOpen(!!fetched.description?.trim());
        setThumbPick(null); setThumbPickHq(null);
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
    },
    [ctx.userId],
  );

  const onUrlChange = (value: string) => {
    setUrl(value);
    setFetchNotice(null);
    if (video && source === 'youtube') {
      // The preview must always be the video the link points to.
      setVideo(null);
      setThumbPick(null); setThumbPickHq(null);
      // Allow the same text to auto-fetch again after an edit cycle.
      lastFetchInputRef.current = '';
    }
  };

  // Auto-fetch: when the field holds a recognisable YouTube link/ID
  // (pasted, or typed and paused ~600 ms), fetch without making the
  // admin tap a button. The Fetch button stays as the manual path.
  useEffect(() => {
    if (step !== 2 || source !== 'youtube') return;
    const input = url.trim();
    if (!input || input === lastFetchInputRef.current) return;
    if (!parseYouTubeVideoId(input)) return;
    const t = setTimeout(() => {
      void doFetch(input);
    }, 600);
    return () => clearTimeout(t);
  }, [url, step, source, doFetch]);

  // ── Step 2 — file path permission: ONE tap records it ───────────
  const savePermission = async (note: string) => {
    if (!hostedDraft) return;
    setStepError(null);
    try {
      await saveContentAuthorization(
        hostedDraft.id,
        {
          rightsHolder: 'Rights holder (confirmed by admin)',
          permissionNote: note || 'Permission confirmed by the admin in the app.',
          permissionReference: null,
          permissionDate: new Date().toISOString().slice(0, 10),
        },
        ctx.userId,
      );
      setHasAuthorization(true);
      setNotice('Permission recorded — publishing is unlocked for this recording.');
    } catch (err) {
      setStepError(displayError(err));
    }
  };

  // ── Step 3 — thumbnail pick (16:9 photos skip the crop sheet) ───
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
      const pickedSource = await resolveCropSource(picked.assets[0]);
      // P1-1: a photo that is already 16:9 needs no crop decision —
      // apply it straight away through the same pipeline.
      if (isSixteenNineish(pickedSource)) {
        setThumbPick(await fullPhotoDataUri(pickedSource));
        setThumbPickHq(await fullPhotoHqDataUri(pickedSource).catch(() => null));
        setStepError(null);
        setNotice(
          'Thumbnail added — your photo was already the right shape (16:9), so no crop was needed. Use the original instead, below, if you change your mind.',
        );
        return;
      }
      setCropSource(pickedSource);
    } catch (err) {
      setStepError(displayError(err));
    }
  };

  // ── Presenter resolution (the shared sentinel model) ────────────
  const presenterLabel = video
    ? presenterPickLabel(presenterPick, video)
    : presenterPickLabel(presenterPick, null);
  // Original-channel DP for the review step (presenter-DP fix,
  // 30 Nov 2026): the fetched recording's own channel is often
  // outside the panel — resolve its logo by id (cached batch).
  const originalAvatars = useChannelAvatars([
    presenterPick === PRESENTER_PICK_ORIGINAL ? video?.channel_id : null,
  ]);
  const presenterAvatarUrl = presenterPickAvatarUrl(
    presenterPick,
    ctx.profile.avatar_url ?? null,
    resolvedChannels,
    video?.channel_id ? (originalAvatars.get(video.channel_id) ?? null) : null,
  );

  // ── Step gating ───────────────────────────────────────────────────
  const durationKnown = video?.duration_seconds != null && video.duration_seconds > 0;
  const publishLocked = source === 'file' && !hasAuthorization;
  const nextEnabled =
    step === 2
      ? source === 'youtube'
        ? video != null
        : asset != null && !uploadActive
      : step === 3
        ? title.trim().length > 0
        : false;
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
    setStep((s) => Math.min(4, s + 1));
  };

  const goBack = () => {
    setStepError(null);
    if (step === 1) {
      requestClose();
      return;
    }
    setStep((s) => Math.max(1, s - 1));
  };

  // ── Schedule end: ALWAYS start + the recording's real length ────
  const autoEndIso =
    durationKnown && schedStartIso
      ? new Date(Date.parse(schedStartIso) + (video?.duration_seconds ?? 0) * 1000).toISOString()
      : null;
  const effectiveEndIso = schedEndIso ?? autoEndIso;

  // ── The commit (old "Deploy", now run directly by the When cards) ──
  const runOutcome = async (when: WhenKind) => {
    if (deployBusy || !video) return;
    if (when === 'schedule') {
      // Backdated starts are allowed while the session would still
      // be running (see sessionStartRule) — only an already-
      // finished window is refused.
      const verdict = sessionStartVerdict(schedStartIso, effectiveEndIso, Date.now());
      if (verdict.problem) {
        setDeployError(verdict.problem);
        return;
      }
      if (effectiveEndIso && Date.parse(effectiveEndIso) <= Date.parse(schedStartIso)) {
        setDeployError('The end must be after the start — check the end time.');
        return;
      }
    }
    if (when === 'live' && liveStartedAtIso) {
      const endIso =
        video.duration_seconds != null
          ? new Date(Date.parse(liveStartedAtIso) + video.duration_seconds * 1000).toISOString()
          : null;
      const verdict = sessionStartVerdict(liveStartedAtIso, endIso, Date.now());
      if (verdict.problem) {
        setDeployError(verdict.problem);
        return;
      }
    }
    setDeployBusy(true);
    setCommitting(when);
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
        await setVideoThumbnail(v.id, thumbPick, ctx.userId, thumbPickHq);
        v = { ...v, thumbnail_url: thumbPick };
      }
      // 2 · Presenter: a non-original pick is written to the video
      // row too (best-effort, the Hosted flow's model), so the Watch
      // page and cards present the same presenter as the session.
      const presenter = resolvePresenterPick(presenterPick, v);
      if (presenterPick !== 'original') {
        try {
          v = await setVideoChannel(v, presenter.channelId, presenter.channelTitle, ctx.userId);
        } catch {
          // The session (below) is what matters; this write is a bonus.
        }
      }
      // 3 · File path: the asset must be READY before anything
      // publishes — verify it now (the old flow's "Check the file"
      // tap, folded into the commit). A failure surfaces here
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
          liveStartedAtIso,
        );
        const liveVerdict = liveStartedAtIso
          ? sessionStartVerdict(
              liveStartedAtIso,
              v.duration_seconds != null
                ? new Date(Date.parse(liveStartedAtIso) + v.duration_seconds * 1000).toISOString()
                : null,
              Date.now(),
            )
          : null;
        setResult({
          kind: 'live',
          sessionId: session.id,
          message:
            liveVerdict?.liveNow && liveStartedAtIso
              ? `LIVE now: "${v.title}" — counting from ${formatDateTime(liveStartedAtIso)}, so everyone joining is at the live position (about ${formatDuration(liveVerdict.elapsedSeconds)} in), presented by ${presenterLabel}.`
              : `LIVE now: "${v.title}" — playing as a session from this moment, presented by ${presenterLabel}.`,
        });
        return;
      }
      // schedule
      const startIso = schedStartIso;
      const endIso =
        effectiveEndIso ??
        (v.duration_seconds
          ? new Date(Date.parse(startIso) + v.duration_seconds * 1000).toISOString()
          : null);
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
      const scheduleVerdict = sessionStartVerdict(startIso, endIso, Date.now());
      setResult({
        kind: 'schedule',
        sessionId: session.id,
        message: scheduleVerdict.liveNow
          ? `Session LIVE now — it counts from ${formatDateTime(startIso)}, so everyone joining is at the live position (about ${formatDuration(scheduleVerdict.elapsedSeconds)} in)${endIso ? `, and it ends ${formatDateTime(endIso)}` : ''}.`
          : `Session scheduled — starts ${formatDateTime(startIso)}${endIso ? `, ends ${formatDateTime(endIso)}` : ''}. It shows as UPCOMING, then NOW PLAYING at that time.`,
      });
    } catch (err) {
      setDeployError(displayError(err));
    } finally {
      setDeployBusy(false);
      setCommitting(null);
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
          Step {step} of 4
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

      {/* ── STEP 1 · Source — a tap advances immediately ── */}
      {step === 1 ? (
        <View style={styles.stepBody}>
          <OptionCard
            icon="link"
            title="YouTube link"
            sub="Paste a link — the title, length and thumbnail are fetched from YouTube. The recording plays in the official embedded player."
            selected={source === 'youtube'}
            onPress={() => void chooseSource('youtube')}
            disabled={sourceBusy}
          />
          <OptionCard
            icon="upload-file"
            title="Upload file"
            sub={
              sourceBusy && source === 'file'
                ? 'Preparing…'
                : "An original file from the rights holder, stored in the app's own hosting. Never a file downloaded from YouTube."
            }
            selected={source === 'file'}
            onPress={() => void chooseSource('file')}
            disabled={sourceBusy}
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
            onPress={() => void doFetch(url)}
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
            Only upload a file the rights holder gave you — never a file downloaded from
            YouTube.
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

          {/* Permission — the publish gate, recorded with ONE tap */}
          <Text style={styles.subhead}>Rights holder permission (required to publish)</Text>
          <PermissionSwitch
            hasAuthorization={hasAuthorization}
            disabled={uploadActive}
            onSave={savePermission}
          />
        </View>
      ) : null}

      {/* ── STEP 3 · Details — title, description, thumbnail, presenter ── */}
      {step === 3 ? (
        <View style={styles.stepBody}>
          <View>
            <Text style={adminStyles.fieldLabel}>Recording title</Text>
            <TextInput
              style={adminStyles.input}
              value={title}
              onChangeText={setTitle}
              placeholder={video?.title ?? 'Recording title'}
              placeholderTextColor={colors.textSecondary}
              accessibilityLabel="Recording title"
            />
          </View>

          {descOpen ? (
            <View>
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
            </View>
          ) : (
            <Pressable
              style={styles.addRow}
              onPress={() => setDescOpen(true)}
              accessibilityRole="button"
              accessibilityLabel="Add a description (optional)"
            >
              <MaterialIcons name="add" size={20} color={colors.textSecondary} />
              <Text style={styles.addRowText}>Add a description (optional)</Text>
            </Pressable>
          )}

          <View>
            <Text style={adminStyles.fieldLabel}>Thumbnail</Text>
            {currentThumb ? (
              <Image source={{ uri: currentThumb }} style={[styles.bigThumb, thumbAspect.heightStyle]} onLayout={thumbAspect.onLayout} />
            ) : (
              <View style={[styles.bigThumb, styles.previewThumbEmpty, thumbAspect.heightStyle]} onLayout={thumbAspect.onLayout}>
                <Text style={styles.help}>No thumbnail yet</Text>
              </View>
            )}
            <Text style={styles.help}>
              {source === 'file' && !currentThumb
                ? 'Without a photo, this recording shows a blank black picture in the app — add one now.'
                : 'This is the picture on every card. Keep the current one, or pick your own photo.'}
              {thumbPick ? ' Your picked photo will be saved at the end.' : ''}
            </Text>
            <View style={styles.actions}>
              <AdminButton
                title={
                  source === 'file' && !currentThumb
                    ? 'Add a thumbnail'
                    : currentThumb
                      ? 'Change thumbnail'
                      : 'Upload thumbnail'
                }
                variant="primary"
                onPress={() => void onPickThumbnail()}
              />
              {thumbPick ? (
                <AdminButton
                  title="Use the original instead"
                  onPress={() => {
                    setThumbPick(null); setThumbPickHq(null);
                  }}
                />
              ) : null}
            </View>
          </View>

          <PresenterRow
            pick={presenterPick}
            video={video}
            adminAvatarUrl={ctx.profile.avatar_url ?? null}
            adminBuiltInSource={ownBuiltInAvatar}
            onPress={() => setPresenterSheetOpen(true)}
          />
          <Text style={styles.help}>
            Who this recording shows under — on its cards, its page and its session. Length{' '}
            {formatDuration(video?.duration_seconds ?? null)} — a session&rsquo;s end is always
            the start plus this real length.
          </Text>
        </View>
      ) : null}

      {/* ── STEP 4 · When? — the cards commit directly ── */}
      {step === 4 ? (
        <View style={styles.stepBody}>
          <View style={styles.reviewCard}>
            {currentThumb ? (
              <Image source={{ uri: currentThumb }} style={[styles.bigThumb, thumbAspect.heightStyle]} onLayout={thumbAspect.onLayout} />
            ) : (
              <View style={[styles.bigThumb, styles.previewThumbEmpty, thumbAspect.heightStyle]} onLayout={thumbAspect.onLayout} />
            )}
            <Text style={styles.cardTitle} numberOfLines={2}>
              {title.trim() || video?.title}
            </Text>
            <View style={styles.reviewRow}>
              {presenterPick === ADMIN_PRESENTER_CHANNEL_ID && ownBuiltInAvatar ? (
                <View style={[styles.reviewAvatar, styles.reviewAvatarBuiltInClip]}>
                  <ExpoImage
                    source={ownBuiltInAvatar}
                    style={styles.reviewAvatarFill}
                    contentFit="cover"
                    contentPosition="top"
                  />
                </View>
              ) : presenterAvatarUrl ? (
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
                ? `Uploaded file${asset ? ` · ${asset.original_filename ?? asset.r2_object_key} · ${asset.status === 'ready' ? 'ready ✓' : 'will be checked when you finish'}` : ''}`
                : 'YouTube link (official embedded player)'}
            </Text>
            <Text style={styles.meta}>Length: {formatDuration(video?.duration_seconds ?? null)}</Text>
          </View>

          {deployError ? <ErrorBanner message={deployError} /> : null}

          <CommitCard
            icon="public"
            title={committing === 'publish' ? 'Publishing…' : 'Publish now'}
            sub="The video appears in the app right away, like a normal video. No session."
            disabled={publishLocked || deployBusy}
            onPress={() => void runOutcome('publish')}
          />
          <CommitCard
            icon="live-tv"
            title="Go LIVE now"
            sub="Starts as a session this very moment — NOW PLAYING, with live chat and the real sangat count."
            disabled={publishLocked || !durationKnown || deployBusy}
            expanded={expanded === 'live'}
            onPress={() => setExpanded((cur) => (cur === 'live' ? null : 'live'))}
          />
          {expanded === 'live' ? (
            <View style={styles.expandBox}>
              <Text style={styles.help}>
                It will play now as a session, for its full length (
                {formatDuration(video?.duration_seconds ?? null)}), presented by {presenterLabel}.
              </Text>
              {liveStartedAtIso == null ? (
                <Pressable
                  style={styles.addRow}
                  onPress={() => {
                    setLiveStartedAtIso(new Date().toISOString());
                    setLiveStartError(null);
                  }}
                  accessibilityRole="button"
                  accessibilityLabel="Samagam started earlier — set its start time"
                >
                  <MaterialIcons name="history" size={18} color={colors.textSecondary} />
                  <Text style={styles.addRowText}>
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
                        video?.duration_seconds != null
                          ? new Date(
                              Date.parse(iso) + video.duration_seconds * 1000,
                            ).toISOString()
                          : null;
                      setLiveStartError(sessionStartVerdict(iso, endIso, Date.now()).problem);
                    }}
                  />
                  <Text style={styles.help}>
                    The session counts from this time, so everyone joining is at the live
                    position
                    {video?.duration_seconds != null
                      ? ` — and it ends ${formatDateTimeHuman(new Date(Date.parse(liveStartedAtIso) + video.duration_seconds * 1000).toISOString())}, the recording's real length.`
                      : '.'}
                  </Text>
                  {liveStartError ? <ErrorBanner message={liveStartError} /> : null}
                  <AdminButton
                    title="Use Now instead"
                    onPress={() => {
                      setLiveStartedAtIso(null);
                      setLiveStartError(null);
                    }}
                  />
                </>
              )}
              <ConfirmButton
                title="Start LIVE now"
                confirmTitle="Tap again to start LIVE"
                disabled={deployBusy || liveStartError != null}
                onConfirm={() => void runOutcome('live')}
              />
              {committing === 'live' ? <Text style={styles.meta}>Starting…</Text> : null}
            </View>
          ) : null}
          <CommitCard
            icon="schedule"
            title="Schedule"
            sub="Starts on its own at the day and time you pick — you do not need to be here."
            disabled={publishLocked || !durationKnown || deployBusy}
            expanded={expanded === 'schedule'}
            onPress={() => setExpanded((cur) => (cur === 'schedule' ? null : 'schedule'))}
          />
          {expanded === 'schedule' ? (
            <View style={styles.expandBox}>
              <DateTimeField
                label="Starts"
                value={schedStartIso}
                onChange={(iso) => {
                  setSchedStartIso(iso);
                  setDeployError(null);
                }}
              />
              <Text style={styles.help}>
                A start time that has already passed is fine — the session is LIVE right away,
                counting from that time, as long as the recording would still be playing.
              </Text>
              {effectiveEndIso ? (
                <Text style={styles.help}>
                  Ends{' '}
                  {schedEndIso
                    ? `${formatDateTimeHuman(effectiveEndIso)} — set by you.`
                    : `${formatTimeHumanFromIso(effectiveEndIso)} — the recording's real length.`}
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
                    value={effectiveEndIso ?? schedStartIso}
                    onChange={(iso) => {
                      setSchedEndIso(iso);
                      setDeployError(null);
                    }}
                  />
                  {schedEndIso ? (
                    <AdminButton
                      title="Use the real length again"
                      onPress={() => setSchedEndIso(null)}
                    />
                  ) : null}
                </>
              ) : (
                <Pressable
                  style={styles.addRow}
                  onPress={() => setEndChangeOpen(true)}
                  accessibilityRole="button"
                  accessibilityLabel="Change the end time"
                >
                  <MaterialIcons name="edit" size={18} color={colors.textSecondary} />
                  <Text style={styles.addRowText}>Change end</Text>
                </Pressable>
              )}
              <AdminButton
                title={committing === 'schedule' ? 'Scheduling…' : 'Schedule'}
                variant="primary"
                disabled={deployBusy}
                onPress={() => void runOutcome('schedule')}
              />
            </View>
          ) : null}
          <CommitCard
            icon="drafts"
            title={committing === 'draft' ? 'Saving…' : 'Save as draft'}
            sub="Only saves the recording and your edits to the library. Publish or schedule later."
            disabled={deployBusy}
            onPress={() => void runOutcome('draft')}
          />
          {publishLocked ? (
            <Text style={styles.help}>
              Publish, Go LIVE and Schedule are locked until the rights holder permission is
              recorded — go back to step 2 to save it. Saving as a draft always works.
            </Text>
          ) : null}
          {!durationKnown && !publishLocked ? (
            <Text style={styles.help}>
              This recording&rsquo;s length could not be measured, so it cannot run as a session
              yet — a session&rsquo;s end must be its start plus the real length. Publish or save
              as draft instead.
            </Text>
          ) : null}
        </View>
      ) : null}

      {/* ── Footer: step 1 is Cancel-only (cards advance); step 4
          commits from its cards, so it has Back only ── */}
      <View style={styles.footer}>
        <AdminButton title={step === 1 ? 'Cancel' : 'Back'} onPress={goBack} disabled={deployBusy} />
        {step === 2 || step === 3 ? (
          <AdminButton
            title="Next"
            variant="primary"
            disabled={!nextEnabled || deployBusy}
            onPress={goNext}
          />
        ) : null}
      </View>
      {nextHint && (step === 2 || step === 3) ? <Text style={styles.help}>{nextHint}</Text> : null}

      <PresenterPickerSheet
        visible={presenterSheetOpen}
        onClose={() => setPresenterSheetOpen(false)}
        value={presenterPick}
        onPick={setPresenterPick}
        adminAvatarUrl={ctx.profile.avatar_url ?? null}
        adminBuiltInSource={ownBuiltInAvatar}
        originalTitle={video?.channel_title ?? null}
      />
      <ThumbnailCropSheet
        source={cropSource}
        onCancel={() => setCropSource(null)}
        onDone={(dataUri, hqDataUri) => {
          setCropSource(null);
          setThumbPick(dataUri);
          setThumbPickHq(hqDataUri);
          setStepError(null);
        }}
      />
    </AdminScroll>
  );
}

/**
 * Admin — Add video (user order, 30 Nov 2026): ONE step-by-step flow
 * for every new recording, like YouTube's upload — pick the source
 * (YouTube link or an uploaded rights-holder file), then the video,
 * then ONE Details screen, then a When screen whose cards publish,
 * go live, schedule or save as draft directly. It replaces the
 * three old add paths (Videos fetch-and-add, the Hosted create
 * form, Sessions Quick Create); the library/manage lists stay as
 * they were. Rebuilt 7 → 4 steps per the wizard-UX research spec.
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
    optionText: { flex: 1, gap: spacing.xs },
    optionTitle: { ...typography.cardTitle, color: colors.text },
    optionSub: { ...typography.metadata, color: colors.textSecondary },
    optionDisabled: { opacity: 0.45 },
    commitCard: {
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
    commitCardOn: { borderColor: colors.accent, backgroundColor: colors.surfaceVariant },
    expandBox: {
      gap: spacing.md,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: radii.card,
      padding: spacing.md,
      backgroundColor: colors.background,
    },
    addRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      minHeight: 48,
      borderWidth: 1,
      borderColor: colors.border,
      borderStyle: 'dashed',
      borderRadius: radii.card,
      paddingHorizontal: spacing.md,
    },
    addRowText: { ...typography.body, color: colors.textSecondary },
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
    reviewAvatarBuiltInClip: { overflow: 'hidden' },
    reviewAvatarFill: { width: 28, height: 28 },
    optionAvatarFallback: { alignItems: 'center', justifyContent: 'center' },
    optionAvatarLetter: { ...typography.cardTitle, color: colors.textSecondary },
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
