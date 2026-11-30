import * as ImageManipulator from 'expo-image-manipulator';
import React, { useMemo, useRef, useState } from 'react';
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

interface ThumbnailCropSheetProps {
  source: CropSource | null;
  onCancel: () => void;
  /** The finished 640w JPEG data URI (cropped or full photo). */
  onDone: (dataUri: string) => void;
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

function CropInner({
  source,
  onCancel,
  onDone,
}: {
  source: CropSource;
  onCancel: () => void;
  onDone: (dataUri: string) => void;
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

  const clampOffset = (x: number, y: number, z: number) => {
    const dispW = imgW * cover * z;
    const dispH = imgH * cover * z;
    return {
      x: Math.min(0, Math.max(frameW - dispW, x)),
      y: Math.min(0, Math.max(frameH - dispH, y)),
    };
  };

  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState(() =>
    clampOffset((frameW - imgW * cover) / 2, (frameH - imgH * cover) / 2, 1),
  );
  const [busy, setBusy] = useState<'crop' | 'full' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const dragStart = useRef({ x: 0, y: 0 });
  const pan = useMemo(
    () =>
      // The grant/move handlers read/write dragStart — that happens
      // only while the user drags, long after render, but the refs
      // rule cannot prove it for a PanResponder built in useMemo,
      // so it is silenced for this one call (same pattern as
      // SwipeableRow / SessionChat in this codebase).
      // eslint-disable-next-line react-hooks/refs
      PanResponder.create({
        onMoveShouldSetPanResponder: (_e, g) =>
          Math.abs(g.dx) + Math.abs(g.dy) > 4,
        onPanResponderGrant: () => {
          dragStart.current = offset;
        },
        onPanResponderMove: (_e, g) => {
          setOffset(clampOffset(dragStart.current.x + g.dx, dragStart.current.y + g.dy, zoom));
        },
        // Terminate settles exactly like release (house rule): the
        // offset state already holds the last clamped position.
        onPanResponderTerminate: () => {},
        onPanResponderTerminationRequest: () => false,
      }),
    // clampOffset/offset/zoom are re-created per render; the
    // responder reads them through this memo's deps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [offset, zoom, frameW, frameH, imgW, imgH, cover],
  );

  const applyZoom = (next: number) => {
    const z = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next));
    if (z === zoom) return;
    // Anchor the frame CENTRE: the photo point under the centre
    // stays under the centre across the zoom change.
    const oldScale = cover * zoom;
    const newScale = cover * z;
    const cx = (frameW / 2 - offset.x) / oldScale;
    const cy = (frameH / 2 - offset.y) / oldScale;
    setZoom(z);
    setOffset(clampOffset(frameW / 2 - cx * newScale, frameH / 2 - cy * newScale, z));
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
      onDone(`data:image/jpeg;base64,${result.base64}`);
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
        Drag the photo to position it inside the 16:9 frame. Zoom to fill the frame the way you
        want the thumbnail to look.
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
