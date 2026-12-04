import * as ImageManipulator from 'expo-image-manipulator';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Modal,
  PanResponder,
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { radii, spacing, typography, useTheme, type ThemeColors } from '../../../theme';
import { AdminButton } from './AdminUi';

/**
 * Thumbnail crop step (APK v3 item 9, user 30 Nov 2026).
 *
 * Every admin thumbnail upload (Videos row, Quick Create, Hosted)
 * routes through here after the photo pick: a 16:9 frame (the
 * video-thumbnail aspect), drag to position, zoom buttons to size,
 * then the EXISTING pipeline continues — the crop (or the full
 * photo) is resized to 640w JPEG and handed back as a data URI for
 * setVideoThumbnail, exactly as before.
 *
 * Why an in-app cropper on BOTH platforms instead of the picker's
 * built-in editing on native: the built-in editor cannot offer the
 * required explicit "Use full photo" escape (a non-16:9 photo can
 * never be used whole from inside it), its Android implementation
 * depends on OEM crop apps that may not exist, and its UI ignores
 * the app theme. This sheet is one behaviour everywhere, with
 * explicit Crop & save / Use full photo / Cancel — no dead ends —
 * and needs no new dependency (PanResponder + expo-image-manipulator,
 * both already in the project).
 */
export interface CropSource {
  uri: string;
  width: number;
  height: number;
}

/** ImagePicker assets virtually always carry width/height; probe
 *  only when they don't, so the crop math never runs on a guess. */
export async function resolveCropSource(asset: {
  uri: string;
  width?: number;
  height?: number;
}): Promise<CropSource> {
  if (asset.width && asset.height && asset.width > 0 && asset.height > 0) {
    return { uri: asset.uri, width: asset.width, height: asset.height };
  }
  const probed = await new Promise<{ width: number; height: number }>((resolve, reject) => {
    Image.getSize(asset.uri, (width, height) => resolve({ width, height }), reject);
  });
  return { uri: asset.uri, width: probed.width, height: probed.height };
}

/**
 * True when the photo already IS (within ~2%) the 16:9 frame
 * aspect (P1-1): such a photo needs no crop decision at all, so
 * callers apply it immediately through fullPhotoDataUri instead of
 * opening the crop sheet — one tap saved, and an Undo notice at the
 * call site covers mistakes.
 */
export function isSixteenNineish(source: CropSource): boolean {
  if (source.width <= 0 || source.height <= 0) return false;
  const target = 16 / 9;
  const aspect = source.width / source.height;
  return Math.abs(aspect - target) / target <= 0.02;
}

/**
 * The crop sheet's "Use full photo" pipeline without the sheet:
 * resize to 640w JPEG and return the base64 data URI that
 * setVideoThumbnail stores — byte-for-byte the same output the
 * sheet's full-photo path produces.
 */
export async function fullPhotoDataUri(source: CropSource): Promise<string> {
  const result = await ImageManipulator.manipulateAsync(
    source.uri,
    [{ resize: { width: 640 } }],
    { compress: 0.72, format: ImageManipulator.SaveFormat.JPEG, base64: true },
  );
  if (!result.base64) throw new Error('Could not process that image.');
  return `data:image/jpeg;base64,${result.base64}`;
}

/**
 * SW v146: the high-quality twin of fullPhotoDataUri — 1280w,
 * q0.85 — for the temporary R2 copy (see thumbnailR2.ts). Same
 * picture, never a different crop: the full photo at card quality
 * is what the user picked; only the encode differs.
 */
export async function fullPhotoHqDataUri(source: CropSource): Promise<string> {
  const result = await ImageManipulator.manipulateAsync(
    source.uri,
    [{ resize: { width: 1280 } }],
    { compress: 0.85, format: ImageManipulator.SaveFormat.JPEG, base64: true },
  );
  if (!result.base64) throw new Error('Could not process that image.');
  return `data:image/jpeg;base64,${result.base64}`;
}

interface ThumbnailCropSheetProps {
  source: CropSource | null;
  onCancel: () => void;
  /** The finished 640w JPEG data URI (cropped or full photo),
   *  plus (SW v146) its 1280w q0.85 HQ twin for the temporary R2
   *  copy — null when the HQ encode failed, which never fails
   *  the save itself. */
  onDone: (dataUri: string, hqDataUri: string | null) => void;
}

export function ThumbnailCropSheet({ source, onCancel, onDone }: ThumbnailCropSheetProps) {
  if (!source) return null;
  // Keyed by uri: every new pick starts with fresh zoom/offset.
  return (
    <Modal visible animationType="slide" onRequestClose={onCancel}>
      <CropInner key={source.uri} source={source} onCancel={onCancel} onDone={onDone} />
    </Modal>
  );
}

const MIN_ZOOM = 1;
const MAX_ZOOM = 3;
const ZOOM_STEP = 0.25;

interface CropGeom {
  frameW: number;
  frameH: number;
  imgW: number;
  imgH: number;
  cover: number;
}

/**
 * Clamp a photo offset so the photo always COVERS the frame:
 * offsets live in [frame − displayed, 0] on each axis. An axis
 * whose displayed size exactly equals the frame (a photo already
 * at the frame's aspect on that axis) has exactly one legal
 * offset — that is the cover constraint itself; zooming in is
 * what opens movement on that axis.
 */
function clampCropOffset(x: number, y: number, z: number, g: CropGeom) {
  const dispW = g.imgW * g.cover * z;
  const dispH = g.imgH * g.cover * z;
  return {
    x: Math.min(0, Math.max(g.frameW - dispW, x)),
    y: Math.min(0, Math.max(g.frameH - dispH, y)),
  };
}

function CropInner({
  source,
  onCancel,
  onDone,
}: {
  source: CropSource;
  onCancel: () => void;
  onDone: (dataUri: string, hqDataUri: string | null) => void;
}) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const insets = useSafeAreaInsets();
  const { width: windowWidth } = useWindowDimensions();

  const frameW = Math.min(windowWidth - spacing.lg * 2, 560);
  const frameH = Math.round((frameW * 9) / 16);
  const imgW = source.width;
  const imgH = source.height;
  // Cover scale: the smallest scale at which the photo fills the
  // 16:9 frame — zoom 1 is exactly "full frame coverage".
  const cover = Math.max(frameW / imgW, frameH / imgH);
  const geom: CropGeom = { frameW, frameH, imgW, imgH, cover };

  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState(() =>
    clampCropOffset((frameW - imgW * cover) / 2, (frameH - imgH * cover) / 2, 1, geom),
  );
  const [busy, setBusy] = useState<'crop' | 'full' | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Live mirrors of the drag state (viewer fix, 30 Nov 2026):
  // the PanResponder below is created ONCE and reads these
  // refs. The old build rebuilt the responder on EVERY
  // offset/zoom change (they were its useMemo deps) — i.e. on
  // every drag move — so the active gesture's handler identity,
  // and the grant-time drag start baked into its closure, were
  // swapped mid-drag: the photo stuttered, stuck, or snapped
  // back, which is exactly the user's "the crop is broken".
  const geomRef = useRef(geom);
  useEffect(() => {
    geomRef.current = geom;
  });
  const offsetRef = useRef(offset);
  const zoomRef = useRef(zoom);
  const dragStart = useRef({ x: 0, y: 0 });

  const updateOffset = (x: number, y: number, z: number) => {
    const next = clampCropOffset(x, y, z, geomRef.current);
    offsetRef.current = next;
    setOffset(next);
  };

  const pan = useMemo(
    () =>
      // The handlers read/write refs only — that happens while
      // the user drags, long after render, but the refs rule
      // cannot prove it for a PanResponder built in useMemo, so
      // it is silenced for this one call (same pattern as
      // SwipeableRow / SessionChat in this codebase).
      // eslint-disable-next-line react-hooks/refs
      PanResponder.create({
        // Claim from the first touch, not after a move
        // threshold: the drag must track the finger from where
        // it lands, in both axes, at any zoom.
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: () => true,
        onPanResponderGrant: () => {
          dragStart.current = { ...offsetRef.current };
        },
        onPanResponderMove: (_e, g) => {
          updateOffset(dragStart.current.x + g.dx, dragStart.current.y + g.dy, zoomRef.current);
        },
        // Terminate settles exactly like release (house rule):
        // the offset state already holds the last clamped
        // position.
        onPanResponderTerminate: () => {},
        onPanResponderTerminationRequest: () => false,
      }),
    // Created ONCE: every value the handlers need arrives via
    // the refs above, so the gesture's handler identity is
    // stable for the whole drag.
    [],
  );

  const applyZoom = (next: number) => {
    const z = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next));
    const cur = zoomRef.current;
    if (z === cur) return;
    // Anchor the frame CENTRE: the photo point under the centre
    // stays under the centre across the zoom change.
    const g = geomRef.current;
    const oldScale = g.cover * cur;
    const newScale = g.cover * z;
    const cx = (g.frameW / 2 - offsetRef.current.x) / oldScale;
    const cy = (g.frameH / 2 - offsetRef.current.y) / oldScale;
    zoomRef.current = z;
    setZoom(z);
    updateOffset(g.frameW / 2 - cx * newScale, g.frameH / 2 - cy * newScale, z);
  };

  const finish = async (mode: 'crop' | 'full') => {
    if (busy) return;
    setBusy(mode);
    setError(null);
    try {
      const actions: ImageManipulator.Action[] = [];
      if (mode === 'crop') {
        const scale = cover * zoom;
        const originX = Math.round(Math.min(imgW - 1, Math.max(0, -offset.x / scale)));
        const originY = Math.round(Math.min(imgH - 1, Math.max(0, -offset.y / scale)));
        const width = Math.round(Math.min(imgW - originX, frameW / scale));
        const height = Math.round(Math.min(imgH - originY, frameH / scale));
        actions.push({ crop: { originX, originY, width, height } });
      }
      actions.push({ resize: { width: 640 } });
      const result = await ImageManipulator.manipulateAsync(source.uri, actions, {
        compress: 0.72,
        format: ImageManipulator.SaveFormat.JPEG,
        base64: true,
      });
      if (!result.base64) throw new Error('Could not process that image.');
      // SW v146: the HQ twin — the SAME crop actions at 1280w /
      // q0.85 for the temporary R2 copy. Its failure must never
      // fail the save: hqDataUri simply arrives null.
      let hqDataUri: string | null = null;
      try {
        const hqActions = [...actions.slice(0, -1), { resize: { width: 1280 } }];
        const hq = await ImageManipulator.manipulateAsync(source.uri, hqActions, {
          compress: 0.85,
          format: ImageManipulator.SaveFormat.JPEG,
          base64: true,
        });
        if (hq.base64) hqDataUri = `data:image/jpeg;base64,${hq.base64}`;
      } catch {
        hqDataUri = null;
      }
      onDone(`data:image/jpeg;base64,${result.base64}`, hqDataUri);
    } catch {
      setError('That photo could not be processed. Try a different photo, or Use full photo.');
      setBusy(null);
    }
  };

  const dispW = imgW * cover * zoom;
  const dispH = imgH * cover * zoom;

  return (
    <View
      style={[
        styles.root,
        { paddingTop: insets.top + spacing.md, paddingBottom: insets.bottom + spacing.md },
      ]}
    >
      <View style={styles.headerRow}>
        <Pressable
          onPress={onCancel}
          hitSlop={10}
          accessibilityRole="button"
          accessibilityLabel="Cancel"
          style={styles.cancelBtn}
        >
          <MaterialIcons name="close" size={24} color={colors.text} />
        </Pressable>
        <Text style={styles.title}>Crop thumbnail</Text>
        <View style={styles.cancelBtn} />
      </View>
      <Text style={styles.hint}>
        Drag the photo to position it inside the 16:9 frame — up, down, left, right. If one
        direction will not move, zoom in a step: a photo that already fills the frame that way
        needs the extra size before it can slide.
      </Text>
      <View style={[styles.frame, { width: frameW, height: frameH }]} {...pan.panHandlers}>
        <Image
          source={{ uri: source.uri }}
          style={{
            position: 'absolute',
            left: offset.x,
            top: offset.y,
            width: dispW,
            height: dispH,
          }}
        />
      </View>
      <View style={styles.zoomRow}>
        <Pressable
          style={styles.zoomBtn}
          onPress={() => applyZoom(zoom - ZOOM_STEP)}
          disabled={zoom <= MIN_ZOOM || busy != null}
          accessibilityRole="button"
          accessibilityLabel="Zoom out"
        >
          <MaterialIcons name="remove" size={22} color={colors.text} />
        </Pressable>
        <Text style={styles.zoomLabel}>{`${Math.round(zoom * 100)}%`}</Text>
        <Pressable
          style={styles.zoomBtn}
          onPress={() => applyZoom(zoom + ZOOM_STEP)}
          disabled={zoom >= MAX_ZOOM || busy != null}
          accessibilityRole="button"
          accessibilityLabel="Zoom in"
        >
          <MaterialIcons name="add" size={22} color={colors.text} />
        </Pressable>
      </View>
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <View style={styles.actions}>
        <AdminButton
          title={busy === 'full' ? 'Preparing…' : 'Use full photo'}
          disabled={busy != null}
          onPress={() => void finish('full')}
        />
        <AdminButton
          title={busy === 'crop' ? 'Saving…' : 'Crop & save'}
          variant="primary"
          disabled={busy != null}
          onPress={() => void finish('crop')}
        />
      </View>
      {busy ? (
        <View style={styles.busyRow}>
          <ActivityIndicator color={colors.accent} />
        </View>
      ) : null}
    </View>
  );
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    root: {
      flex: 1,
      backgroundColor: colors.background,
      paddingHorizontal: spacing.lg,
      alignItems: 'center',
    },
    headerRow: {
      width: '100%',
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      marginBottom: spacing.sm,
    },
    cancelBtn: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
    title: { ...typography.sectionTitle, color: colors.text },
    hint: {
      ...typography.metadata,
      color: colors.textSecondary,
      textAlign: 'center',
      lineHeight: 18,
      marginBottom: spacing.md,
      maxWidth: 480,
    },
    frame: {
      backgroundColor: '#000000',
      overflow: 'hidden',
      borderRadius: radii.card,
      position: 'relative',
    },
    zoomRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      marginTop: spacing.md,
    },
    zoomBtn: {
      width: 44,
      height: 44,
      borderRadius: 22,
      backgroundColor: colors.surfaceVariant,
      alignItems: 'center',
      justifyContent: 'center',
    },
    zoomLabel: { ...typography.body, color: colors.text, minWidth: 52, textAlign: 'center' },
    error: { ...typography.body, color: colors.danger, marginTop: spacing.md, textAlign: 'center' },
    actions: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: spacing.sm,
      justifyContent: 'center',
      marginTop: spacing.lg,
    },
    busyRow: { marginTop: spacing.md },
  });
