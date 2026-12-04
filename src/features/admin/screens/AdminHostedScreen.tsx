import { useFocusEffect, useNavigation, type NavigationProp } from '@react-navigation/native';
import React, { useCallback, useMemo, useRef, useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { EmptyState } from '../../../components/common/EmptyState';
import { radii, spacing, typography, useTheme, type ThemeColors } from '../../../theme';
import type { AdminStackParamList } from '../../../navigation/types';
import type { HostedAsset, Video } from '../../../types/database';
import {
  createSession,
  goLiveNow,
  invokeR2Admin,
  listHostedVideoBundles,
  recordHostedAssetSha256,
  saveContentAuthorization,
  setVideoChannel,
  setVideoDuration,
  setVideoPublishState,
  setVideoThumbnail,
  updateHostedAsset,
  upsertHostedAsset,
  verifyHostedAsset,
  type HostedVideoBundle,
} from '../adminService';
import {
  ThumbnailCropSheet,
  fullPhotoDataUri,
  fullPhotoHqDataUri,
  isSixteenNineish,
  resolveCropSource,
  type CropSource,
} from '../components/ThumbnailCropSheet';
import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';
import { Image } from 'expo-image';
import { probeVideoDuration } from '../../hosted/hostedProbe';
import { AdminGate, type AdminContext } from '../components/AdminGate';
import {
  AdminButton,
  AdminScroll,
  Chip,
  ConfirmButton,
  ErrorBanner,
  LoadingView,
  SectionTitle,
  formatDuration,
  friendlyError,
  publishStateChip,
} from '../components/AdminUi';
import { DateTimeField } from '../components/DateTimeField';
import { formatDateTimeHuman } from '../components/dateTimeFormat';
import { sessionStartVerdict } from '../sessionStartRule';
import { PermissionSwitch } from '../components/PermissionSwitch';
import {
  PresenterPickerSheet,
  PresenterRow,
  presenterPickForVideo,
  presenterPickLabel,
  resolvePresenterPick,
} from '../components/PresenterPickerSheet';
import { uploadOriginalToR2 } from '../../hosted/hostedUpload';
import { hostedFileWarnings, parseMp4Layout } from '../../hosted/mp4Layout';
import * as FileSystem from 'expo-file-system/legacy';
import { useHostedUpload } from '../../hosted/useHostedUpload';
import { HostedNotConfiguredError } from '../../hosted/hostedService';

/** "started 2 h ago" for the resumable-upload banner. */
function formatAge(createdAt: number): string {
  const mins = Math.max(0, Math.round((Date.now() - createdAt) / 60_000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs} h ago`;
  return `${Math.round(hrs / 24)} d ago`;
}

/** Show gate/rotation errors verbatim — their wording IS the explanation. */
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

/** Today at 16:00 local, as an ISO string — the schedule default. */
function defaultStartIso(): string {
  const d = new Date();
  d.setHours(16, 0, 0, 0);
  return d.toISOString();
}

function HostedContent({ ctx }: { ctx: AdminContext }) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const navigation = useNavigation<NavigationProp<AdminStackParamList>>();
  const [bundles, setBundles] = useState<HostedVideoBundle[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setBundles(await listHostedVideoBundles());
    } catch (err) {
      setError(displayError(err));
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  const selected = bundles?.find((b) => b.video.id === selectedId) ?? null;
  const allAssets: HostedAsset[] = (bundles ?? []).flatMap((b) => (b.asset ? [b.asset] : []));

  return (
    <AdminScroll>
      <View style={styles.box}>
        <SectionTitle>Hosted recordings (own files)</SectionTitle>
        <Text style={styles.help}>
          Hosted videos are ORIGINAL files supplied by the rights holder — never downloaded from
          YouTube. A hosted video cannot be published until the rights holder&rsquo;s permission
          is recorded.
        </Text>
        <AdminButton
          title="Add video"
          variant="primary"
          onPress={() => navigation.navigate('AdminAddVideo')}
        />
        <Text style={styles.help}>
          YouTube link or upload a file — step by step. The flow records the permission, uploads
          the file, and finishes with publish, Go LIVE or schedule.
        </Text>
      </View>

      {error ? <ErrorBanner message={error} onRetry={load} /> : null}
      {notice ? <Text style={styles.notice}>{notice}</Text> : null}

      <SectionTitle>Hosted library ({bundles?.length ?? 0})</SectionTitle>
      {bundles == null ? (
        <LoadingView label="Loading hosted videos…" />
      ) : bundles.length === 0 ? (
        <EmptyState
          title="No hosted recordings yet"
          message="Add the first one with the Add video button above, once you have the rights holder's permission and the original file."
        />
      ) : (
        bundles.map((bundle) => {
          const chip = publishStateChip(bundle.video.publish_state);
          const isSelected = bundle.video.id === selectedId;
          return (
            <View key={bundle.video.id} style={styles.card}>
              <View style={styles.cardText}>
                <Text style={styles.title} numberOfLines={2}>
                  {bundle.video.title}
                </Text>
                <Text style={styles.meta}>
                  Asset: {bundle.asset ? bundle.asset.status : 'none'} · Authorization:{' '}
                  {bundle.authorizations.length > 0 ? 'recorded' : 'MISSING'}
                </Text>
                <Chip label={chip.label} tone={chip.tone} />
              </View>
              <AdminButton
                title={isSelected ? 'Close' : 'Manage'}
                variant={isSelected ? 'primary' : 'secondary'}
                onPress={() => setSelectedId(isSelected ? null : bundle.video.id)}
              />
            </View>
          );
        })
      )}

      {selected ? (
        <ManagePanel
          key={selected.video.id}
          ctx={ctx}
          bundle={selected}
          allAssets={allAssets}
          onChanged={load}
          onError={setError}
          onNotice={setNotice}
        />
      ) : null}
    </AdminScroll>
  );
}

function ManagePanel({
  ctx,
  bundle,
  allAssets,
  onChanged,
  onError,
  onNotice,
}: {
  ctx: AdminContext;
  bundle: HostedVideoBundle;
  allAssets: HostedAsset[];
  onChanged: () => Promise<void>;
  onError: (m: string | null) => void;
  onNotice: (m: string | null) => void;
}) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const video: Video = bundle.video;
  const asset = bundle.asset;
  const hasAuthorization = bundle.authorizations.length > 0;

  const [uploadPct, setUploadPct] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [onlyCopyWarning, setOnlyCopyWarning] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  // Scheduling (P0-6): ONE DateTimeField for the start; the end is
  // ALWAYS the start + the recording's real length — the old
  // duration-in-minutes field (a third way of expressing an end) is
  // gone.
  const [schedStartIso, setSchedStartIso] = useState<string>(defaultStartIso);
  // Presenter pick: who the session/video is presented under — the
  // recording's original channel (default), any registry channel,
  // or 'admin' (the uploading admin's DP + "Uploaded by Admin").
  // P1-6: a pick writes the video row IMMEDIATELY (below), so the
  // recording itself carries the choice, not only a future session.
  const [presenterPick, setPresenterPick] = useState<string>(() => presenterPickForVideo(video));
  const [presenterSheetOpen, setPresenterSheetOpen] = useState(false);
  const pickedPresenter = () => resolvePresenterPick(presenterPick, video);
  // Thumbnail: the pick opens the 16:9 crop sheet — except a photo
  // that is already 16:9, which applies at once with an Undo (P1-1).
  const [cropSource, setCropSource] = useState<CropSource | null>(null);
  const [thumbUndo, setThumbUndo] = useState<string | null>(null);

  const run = async (action: () => Promise<void>, done: string) => {
    setBusy(true);
    onError(null);
    onNotice(null);
    try {
      await action();
      onNotice(done);
      await onChanged();
    } catch (err) {
      onError(displayError(err));
    } finally {
      setBusy(false);
    }
  };

  // Permission: ONE tap on the switch records the authorization
  // (the recorded row + the database publish gate are unchanged).
  const savePermission = async (note: string) => {
    await run(async () => {
      await saveContentAuthorization(
        video.id,
        {
          rightsHolder: 'Rights holder (confirmed by admin)',
          permissionNote: note || 'Permission confirmed by the admin in the app.',
          permissionReference: null,
          permissionDate: new Date().toISOString().slice(0, 10),
        },
        ctx.userId,
      );
    }, 'Permission recorded. Publishing is now unlocked for this recording.');
  };

  // P1-6: picking a presenter applies it to the recording itself,
  // right now — the panel's old help text promised exactly this
  // ("the same choice also applies to the recording itself") but
  // only wrote it at schedule time.
  const onPresenterPick = (pick: string) => {
    setPresenterPick(pick);
    if (pick === 'original') return;
    const resolved = resolvePresenterPick(pick, video);
    void run(async () => {
      const updated = await setVideoChannel(video, resolved.channelId, resolved.channelTitle, ctx.userId);
      if (updated.channel_id !== resolved.channelId) {
        throw new Error('Could not change the presenter — try again.');
      }
    }, `Now presented by ${presenterPickLabel(pick, video)}: "${video.title}"`);
  };

  /**
   * Persist a probed duration (see hostedProbe): writes the video
   * row's duration_seconds, so a session of this recording ends —
   * and late joiners clamp — at the true end. Best-effort: a failed
   * probe never blocks the upload.
   */
  const persistProbedDuration = async (seconds: number | null) => {
    if (seconds == null || seconds <= 0) return;
    try {
      await setVideoDuration(video.id, seconds, ctx.userId);
    } catch {
      // The upload itself already succeeded; duration can also be
      // healed later by probe-on-first-play (admin watching).
    }
  };

  // ── Live-readiness warnings (hosted-live stutter fix, 30 Nov
  // 2026): the picked file is classified from two small slices —
  // head + tail, never the whole file — for the two properties
  // that decide whether a hosted live plays smoothly: a
  // front-loaded MP4 index (faststart) and a sustainable bitrate
  // (features/hosted/mp4Layout.ts). The warnings inform, they
  // never block: the admin may have no better copy. A failed read
  // yields no warning rather than a false one.
  const [fileWarnings, setFileWarnings] = useState<string[]>([]);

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

  // The persistent half of the guard: for an asset already stored
  // the bitrate half can always be recomputed from the row (the
  // layout half needs the local file, so it only exists at pick
  // time — fileWarnings above wins whenever it is present).
  const assetWarnings = asset
    ? hostedFileWarnings({
        layout: 'unknown',
        sizeBytes: asset.size_bytes,
        durationSeconds: asset.duration_seconds ?? video.duration_seconds,
      })
    : [];
  const shownWarnings = fileWarnings.length > 0 ? fileWarnings : assetWarnings;

  // ── Web upload: the Phase 5 resumable engine, driven through
  // useHostedUpload (state machine + banner in the render below).
  // The picked file's meta is stashed here because the completion
  // callback arrives later, from inside the engine.
  const pendingUploadRef = useRef<{
    fileName: string;
    contentType: string | null;
    sizeBytes: number;
    probedSeconds: number | null;
  } | null>(null);

  const handleUploaded = async (result: { key: string; sha256: string | null }) => {
    const pending = pendingUploadRef.current;
    pendingUploadRef.current = null;
    onError(null);
    try {
      const assetRow = await upsertHostedAsset(
        video.id,
        {
          r2ObjectKey: result.key,
          originalFilename: pending?.fileName ?? result.key.split('/').pop() ?? null,
          contentType: pending?.contentType ?? null,
          sizeBytes: pending?.sizeBytes ?? null,
        },
        ctx.userId,
      );
      if (result.sha256) await recordHostedAssetSha256(assetRow.id, result.sha256);
      await persistProbedDuration(pending?.probedSeconds ?? null);
      onNotice('Original uploaded. Now tap "Check the file" below.');
      await onChanged();
    } catch (err) {
      onError(
        err instanceof HostedNotConfiguredError
          ? 'Hosting is not configured yet — finish the Cloudflare storage setup before uploading.'
          : displayError(err),
      );
    }
  };

  const upload = useHostedUpload(video.id, {
    onUploaded: (result) => {
      void handleUploaded(result);
    },
    onCancelled: (cleanupUnconfirmed) =>
      onNotice(
        cleanupUnconfirmed
          ? 'Upload cancelled. The server cleanup could not be confirmed — any leftover parts are removed automatically within 7 days.'
          : 'Upload cancelled — nothing was kept.',
      ),
    onDiscarded: (cleanupUnconfirmed) =>
      onNotice(
        cleanupUnconfirmed
          ? 'Unfinished upload discarded. The server cleanup could not be confirmed — any leftover parts are removed automatically within 7 days.'
          : 'Unfinished upload discarded.',
      ),
  });
  const uploadActive = upload.state.kind === 'hashing' || upload.state.kind === 'uploading';
  // The pre-Phase-5 flow held `busy` for the whole upload; keep the
  // rest of the pane equally inert while the engine runs.
  const panelBusy = busy || uploadActive;

  const onWebFilePicked = async (file: File, mode: 'fresh' | 'resume') => {
    onError(null);
    onNotice(null);
    // Probe the duration BEFORE the upload starts, as the old flow
    // did — the session engine needs it and the server cannot
    // measure it.
    const objectUrl = URL.createObjectURL(file);
    const probed = await probeVideoDuration(objectUrl).catch(() => null);
    URL.revokeObjectURL(objectUrl);
    // Classify the layout (faststart?) + bitrate from two small
    // slices — the warnings render under the upload pane.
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

  // Native (phone) upload — the admin's primary path (user request,
  // 27 Nov 2026: uploads must work from the mobile app itself, not
  // only from a web dashboard on a computer).
  const pickFileNative = async () => {
    const result = await DocumentPicker.getDocumentAsync({
      type: ['video/mp4', 'video/webm', 'video/quicktime'],
      copyToCacheDirectory: true,
    });
    if (result.canceled || !result.assets?.[0]) return;
    const picked = result.assets[0];
    const safeName = picked.name.replace(/[^A-Za-z0-9._-]+/g, '_');
    const key = `hosted/${video.id}/${safeName}`;
    setBusy(true);
    onError(null);
    onNotice(null);
    setUploadPct(0);
    try {
      // Probe the file's real duration on-device BEFORE the upload —
      // the session engine needs it and the server cannot measure it.
      const probed = await probeVideoDuration(picked.uri).catch(() => null);
      // Same pick-time classification as web (faststart + bitrate),
      // read from two small ranged slices of the cached file.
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
        (p) => setUploadPct(Math.floor((p.loadedBytes / Math.max(1, p.totalBytes)) * 100)),
      );
      await upsertHostedAsset(
        video.id,
        {
          r2ObjectKey: key,
          originalFilename: picked.name,
          contentType: picked.mimeType ?? null,
          sizeBytes: picked.size ?? null,
        },
        ctx.userId,
      );
      await persistProbedDuration(probed);
      onNotice('Original uploaded. Now tap "Check the file" below.');
      await onChanged();
    } catch (err) {
      onError(
        err instanceof HostedNotConfiguredError
          ? 'Hosting is not configured yet — finish the Cloudflare storage setup before uploading.'
          : displayError(err),
      );
    } finally {
      setUploadPct(null);
      setBusy(false);
    }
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

  // ONE ready step: the server verifies the uploaded object
  // (existence, measured size, media type, file signature), then
  // the asset is marked ready as a DIRECT-FILE asset — its playback
  // key is the original file itself, so no HLS transcode or manual
  // key entry is needed. The delete path already treats
  // hls_master_key === r2_object_key as the same object.
  const onVerifyAndReady = () =>
    run(async () => {
      if (!asset) throw new Error('Upload the original file first.');
      await verifyHostedAsset(asset.id, ctx.userId);
      await updateHostedAsset(
        asset,
        { status: 'ready', hlsMasterKey: asset.r2_object_key },
        ctx.userId,
      );
    }, 'File checked and marked ready. You can publish now.');

  // Go LIVE from the panel itself (P0-6) — a hosted video no longer
  // has to be hunted down in the Videos library to take it live.
  const durationKnown = video.duration_seconds != null && video.duration_seconds > 0;
  const liveBlockedReason = !hasAuthorization
    ? 'Record the permission below to go live.'
    : !asset
      ? 'Upload the file first (below).'
      : asset.status !== 'ready'
        ? 'Check the file first (below) — it must be ready.'
        : !durationKnown
          ? "The recording's length is not measured yet — it is measured when the file is uploaded."
          : null;
  const onGoLive = () =>
    run(async () => {
      const presenter = pickedPresenter();
      await goLiveNow(video, ctx.userId, presenterPick === 'original' ? null : presenter);
    }, `LIVE now: "${video.title}" — playing as a session from this moment.`);

  const onScheduleSession = () => {
    // Backdated starts follow the same rule as every create path
    // (sessionStartRule): allowed while the recording would still
    // be playing; an already-finished window is refused.
    const schedVerdict = sessionStartVerdict(
      schedStartIso,
      durationKnown
        ? new Date(Date.parse(schedStartIso) + (video.duration_seconds as number) * 1000).toISOString()
        : null,
      Date.now(),
    );
    return run(
      async () => {
        const start = new Date(schedStartIso);
        if (Number.isNaN(start.getTime())) {
          throw new Error('Pick a start date and time.');
        }
        if (schedVerdict.problem) {
          throw new Error(schedVerdict.problem);
        }
        // Window end: ALWAYS the start + the recording's real length.
        const end = durationKnown
          ? new Date(start.getTime() + (video.duration_seconds as number) * 1000)
          : null;
        const presenter = pickedPresenter();
        await createSession(
          {
            videoId: video.id,
            title: null,
            scheduledStartAt: start.toISOString(),
            scheduledEndAt: end ? end.toISOString() : null,
            channelId: presenter.channelId,
            channelTitle: presenter.channelTitle,
          },
          ctx.userId,
        );
      },
      schedVerdict.liveNow
        ? `Session LIVE now — it counts from ${formatDateTimeHuman(schedStartIso)}, so everyone joining is at the live position.`
        : `Session scheduled for ${formatDateTimeHuman(schedStartIso)} — it will show as UPCOMING, then NOW PLAYING at that time.`,
    );
  };

  // Thumbnail (user request, 27 Nov 2026): hosted videos have no
  // YouTube thumbnail to borrow, so without one every card renders
  // black. The picked image is compressed to a small JPEG and stored
  // on the video row as a data URI. A photo that is already 16:9
  // applies immediately with an Undo (P1-1); anything else opens
  // the 16:9 crop sheet, and the sheet's data URI is saved through
  // setVideoThumbnail, as before.
  const pickThumbnail = async () => {
    const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!permission.granted) {
      onError('Photo access is needed to choose a thumbnail.');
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
        // SW v146: HQ twin for the temporary R2 copy (null-safe).
        const hqDataUri = await fullPhotoHqDataUri(source).catch(() => null);
        const previous = video.thumbnail_url;
        await run(async () => {
          await setVideoThumbnail(video.id, dataUri, ctx.userId, hqDataUri);
        }, `Thumbnail saved: "${video.title}" — your photo was already the right shape (16:9), so no crop was needed.`);
        if (previous) setThumbUndo(previous);
        return;
      }
      setCropSource(source);
    } catch (err) {
      onError(displayError(err));
    }
  };

  const undoThumbnail = () => {
    const previous = thumbUndo;
    if (!previous) return;
    setThumbUndo(null);
    void run(async () => {
      await setVideoThumbnail(video.id, previous, ctx.userId);
    }, 'Thumbnail put back as it was.');
  };

  const onDeleteAsset = (confirmOnlyCopy: boolean) =>
    run(async () => {
      if (!asset) throw new Error('There is no asset to delete.');
      try {
        await invokeR2Admin('delete', asset.id, confirmOnlyCopy);
        setOnlyCopyWarning(false);
      } catch (err) {
        if (!confirmOnlyCopy && err instanceof Error && err.message.includes('ONLY_READY_COPY')) {
          setOnlyCopyWarning(true);
        }
        throw err;
      }
    }, 'File deleted from storage and removed.');

  const onReplaceAsset = () =>
    run(async () => {
      if (!asset) throw new Error('There is no asset to replace.');
      await invokeR2Admin('replace', asset.id);
    }, 'Replacement is now the active copy; the old files were deleted from storage.');

  // The resumable banner covers both a paused upload and a failed
  // one that kept its parts (a failed small-file upload has no
  // summary and just re-offers the picker).
  const bannerSummary =
    upload.state.kind === 'paused'
      ? upload.state.summary
      : upload.state.kind === 'failed'
        ? upload.state.summary
        : null;

  const isPublished = video.publish_state === 'published';
  const isReady = asset?.status === 'ready';

  return (
    <View style={styles.panel}>
      <SectionTitle>Manage: {video.title}</SectionTitle>

      {/* ── Status first (P0-6): where is this recording? ── */}
      <View style={styles.chipRow}>
        <Chip label={asset ? 'File ✓' : 'File —'} tone={asset ? 'dark' : 'outline'} />
        <Chip
          label={hasAuthorization ? 'Permission ✓' : 'Permission —'}
          tone={hasAuthorization ? 'dark' : 'outline'}
        />
        <Chip label={isReady ? 'Ready ✓' : 'Ready —'} tone={isReady ? 'dark' : 'outline'} />
        <Chip
          label={isPublished ? 'Published' : 'Draft'}
          tone={isPublished ? 'dark' : 'neutral'}
        />
      </View>

      <PresenterRow
        pick={presenterPick}
        video={video}
        adminAvatarUrl={ctx.profile.avatar_url ?? null}
        onPress={() => setPresenterSheetOpen(true)}
      />

      {/* ── Primary actions ── */}
      <View style={styles.actions}>
        {isPublished ? (
          <AdminButton
            title="Unpublish"
            disabled={panelBusy}
            onPress={() =>
              run(async () => {
                await setVideoPublishState(video, 'unpublished', ctx.userId);
              }, `Unpublished: "${video.title}"`)
            }
          />
        ) : (
          <AdminButton
            title="Publish"
            variant="primary"
            disabled={panelBusy || !hasAuthorization}
            onPress={() =>
              run(async () => {
                await setVideoPublishState(video, 'published', ctx.userId);
              }, `Published: "${video.title}"`)
            }
          />
        )}
        <AdminButton
          title="Go LIVE now"
          variant="primary"
          disabled={panelBusy || liveBlockedReason != null}
          onPress={onGoLive}
        />
        <AdminButton
          title={scheduleOpen ? 'Close schedule' : 'Schedule…'}
          disabled={panelBusy || !isPublished}
          onPress={() => setScheduleOpen((v) => !v)}
        />
      </View>
      {!hasAuthorization ? (
        <Text style={styles.help}>
          Without permission this recording can only be saved as a draft.
        </Text>
      ) : null}
      {hasAuthorization && liveBlockedReason ? (
        <Text style={styles.help}>{liveBlockedReason}</Text>
      ) : null}
      {!isPublished ? (
        <Text style={styles.help}>Publish first — then you can schedule the Samagam from here.</Text>
      ) : null}

      {scheduleOpen && isPublished ? (
        <View style={styles.expandBox}>
          <Text style={styles.help}>
            Set the day and time once — at that time the recording starts for everyone as NOW
            PLAYING, with live chat and the real sangat count. You do not need to be here when it
            starts.
          </Text>
          <DateTimeField label="Starts" value={schedStartIso} onChange={setSchedStartIso} />
          <Text style={styles.help}>
            A start time that has already passed is fine — the session is LIVE right away,
            counting from that time, as long as the recording would still be playing.
          </Text>
          <Text style={styles.help}>
            {durationKnown
              ? `Ends ${formatDateTimeHuman(new Date(Date.parse(schedStartIso) + (video.duration_seconds as number) * 1000).toISOString())} — the recording's real length.`
              : "The recording's length is not measured yet — it is needed before this can be scheduled."}
          </Text>
          <AdminButton
            title="Schedule Samagam session"
            variant="primary"
            disabled={panelBusy || !durationKnown}
            onPress={onScheduleSession}
          />
        </View>
      ) : null}

      {/* ── Permission (the publish gate, one tap) ── */}
      <Text style={styles.subhead}>Permission (required to publish)</Text>
      {bundle.authorizations.map((a) => (
        <Text key={a.id} style={styles.meta}>
          {a.rights_holder} · {a.permission_date}
          {a.permission_reference ? ` · ${a.permission_reference}` : ''}
        </Text>
      ))}
      <PermissionSwitch
        hasAuthorization={hasAuthorization}
        disabled={panelBusy}
        onSave={savePermission}
      />

      {/* ── File (upload machinery, unchanged) ── */}
      <Text style={styles.subhead}>File</Text>
      {asset ? (
        <Text style={styles.meta}>
          {asset.original_filename ?? asset.r2_object_key} · {asset.status} ·{' '}
          {asset.size_bytes != null ? `${(asset.size_bytes / 1_000_000).toFixed(1)} MB` : 'size unknown'} ·{' '}
          {formatDuration(asset.duration_seconds)}
        </Text>
      ) : (
        <Text style={styles.meta}>No file uploaded yet.</Text>
      )}
      {shownWarnings.map((w) => (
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
                <AdminButton title="Cancel" disabled={busy} onPress={upload.cancel} />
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
                  <AdminButton title="Pause" disabled={busy} onPress={upload.pause} />
                  <AdminButton title="Cancel upload" disabled={busy} onPress={upload.cancel} />
                </View>
              ) : null}
            </>
          ) : null}
          {bannerSummary ? (
            <View style={styles.uploadBanner}>
              <Text style={styles.bannerTitle}>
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
              {bannerSummary.stale ? (
                <Text style={styles.help}>
                  This upload is over a week old — the server may already have removed its
                  parts. Resume will check, and start fresh if they are gone.
                </Text>
              ) : null}
              <Text style={styles.help}>
                To continue, pick the exact same file again. After a reload the browser cannot
                reopen the file by itself — re-selecting it is what lets the upload pick up
                where it left off. Parts already uploaded are not sent again.
              </Text>
              <View style={styles.actions}>
                <AdminButton
                  title="Resume — pick the same file"
                  variant="primary"
                  disabled={busy}
                  onPress={() => pickFileWeb('resume')}
                />
                <AdminButton title="Discard upload" disabled={busy} onPress={upload.discard} />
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
              title={asset ? 'Upload a new original' : 'Choose original file & upload'}
              variant="primary"
              disabled={busy}
              onPress={() => pickFileWeb('fresh')}
            />
          ) : null}
        </>
      ) : (
        <AdminButton
          title={uploadPct != null ? `Uploading… ${uploadPct}%` : asset ? 'Upload a new original' : 'Choose video file from this phone & upload'}
          variant="primary"
          disabled={busy || uploadPct != null}
          onPress={() => void pickFileNative()}
        />
      )}

      {/* ── Check the file (the old "Verify & make ready") ── */}
      <Text style={styles.subhead}>Check the file</Text>
      <Text style={styles.help}>
        We check the uploaded file and mark it ready to publish.
      </Text>
      <View style={styles.actions}>
        <AdminButton
          title="Check the file"
          variant="primary"
          disabled={panelBusy || !asset}
          onPress={onVerifyAndReady}
        />
      </View>

      {/* ── Thumbnail ── */}
      <Text style={styles.subhead}>Thumbnail</Text>
      {video.thumbnail_url ? (
        <Image
          source={{ uri: video.thumbnail_url }}
          style={styles.thumbPreview}
          contentFit="cover"
        />
      ) : (
        <Text style={styles.help}>
          No thumbnail yet — without one, this recording&rsquo;s cards render black in the app.
        </Text>
      )}
      <View style={styles.actions}>
        <AdminButton
          title={video.thumbnail_url ? 'Change thumbnail' : 'Upload thumbnail'}
          disabled={panelBusy}
          onPress={() => void pickThumbnail()}
        />
        {thumbUndo ? <AdminButton title="Undo" onPress={undoThumbnail} /> : null}
      </View>

      {/* ── More actions: the rare and the dangerous, plainly named ── */}
      <Pressable
        style={styles.moreHeader}
        onPress={() => setMoreOpen((v) => !v)}
        accessibilityRole="button"
        accessibilityState={{ expanded: moreOpen }}
        accessibilityLabel="More actions"
      >
        <Text style={styles.subhead}>More actions</Text>
        <MaterialIcons
          name={moreOpen ? 'expand-less' : 'expand-more'}
          size={22}
          color={colors.textSecondary}
        />
      </Pressable>
      {moreOpen ? (
        <>
          <View style={styles.actions}>
            <AdminButton title="Replace the file with a new one" disabled={panelBusy || !asset} onPress={onReplaceAsset} />
            <ConfirmButton
              title="Delete the file from storage"
              confirmTitle="Tap again to delete the file"
              disabled={panelBusy || !asset}
              onConfirm={() => void onDeleteAsset(false)}
            />
          </View>
          {onlyCopyWarning ? (
            <View style={styles.actions}>
              <Text style={styles.help}>
                That was refused: this is the ONLY ready copy and no ready replacement exists.
              </Text>
              <ConfirmButton
                title="Delete the only copy anyway"
                confirmTitle="Tap again — really delete the only copy"
                disabled={panelBusy}
                onConfirm={() => void onDeleteAsset(true)}
              />
            </View>
          ) : null}
        </>
      ) : null}

      <PresenterPickerSheet
        visible={presenterSheetOpen}
        onClose={() => setPresenterSheetOpen(false)}
        value={presenterPick}
        onPick={onPresenterPick}
        adminAvatarUrl={ctx.profile.avatar_url ?? null}
        originalTitle={video.channel_title ?? null}
        showOriginal={
          video.source !== 'hosted' || presenterPickForVideo(video) === 'original'
        }
      />
      <ThumbnailCropSheet
        source={cropSource}
        onCancel={() => setCropSource(null)}
        onDone={(dataUri, hqDataUri) => {
          setCropSource(null);
          void run(async () => {
            await setVideoThumbnail(video.id, dataUri, ctx.userId, hqDataUri);
          }, 'Thumbnail saved — cards for this recording will show it everywhere.');
        }}
      />
    </View>
  );
}

/** Admin — Hosted: dual-source recordings with the structural publish gate. */
export function AdminHostedScreen() {
  return <AdminGate>{(ctx) => <HostedContent ctx={ctx} />}</AdminGate>;
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    box: { gap: spacing.md },
    help: { ...typography.body, color: colors.textSecondary },
    notice: { ...typography.body, color: colors.success },
    card: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: radii.card,
      padding: spacing.md,
      backgroundColor: colors.surface,
    },
    cardText: { flex: 1, gap: spacing.xs },
    title: { ...typography.cardTitle, color: colors.text },
    meta: { ...typography.metadata, color: colors.textSecondary },
    panel: {
      gap: spacing.md,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: radii.card,
      padding: spacing.md,
      backgroundColor: colors.surface,
    },
    subhead: { ...typography.chip, color: colors.text, marginTop: spacing.sm },
    chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
    expandBox: {
      gap: spacing.md,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: radii.card,
      padding: spacing.md,
      backgroundColor: colors.background,
    },
    moreHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      minHeight: 44,
    },
    uploadBanner: {
      gap: spacing.sm,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: radii.card,
      padding: spacing.md,
      backgroundColor: colors.background,
    },
    bannerTitle: { ...typography.cardTitle, color: colors.text },
    fileWarning: {
      borderWidth: 1,
      borderColor: colors.danger,
      borderRadius: radii.card,
      padding: spacing.md,
      backgroundColor: colors.dangerSurface,
    },
    fileWarningText: { ...typography.body, color: colors.danger },
    thumbPreview: { width: 160, height: 90, aspectRatio: 16 / 9, borderRadius: radii.card },
    actions: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm, alignItems: 'center' },
  });
