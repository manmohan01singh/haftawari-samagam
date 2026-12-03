import React, { useCallback, useEffect, useState, useMemo } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { nativeApp, radii, spacing, useTheme, type ThemeColors } from '../../../theme';
import {
  addVideoToPlaylist,
  createPlaylist,
  fetchPlaylistsForVideo,
  PLAYLIST_ALREADY_MEMBER_MESSAGE,
  removePlaylistItem,
} from '../libraryService';
import type { PlaylistMembership } from '../types';
import { CreatePlaylistSheet } from './CreatePlaylistSheet';
import { ROW_LIST_PERF } from '../../../lib/listPerf';

interface AddToPlaylistSheetProps {
  visible: boolean;
  /** Owner of the playlists (the signed-in user). Null hides the sheet. */
  userId: string | null;
  /** The Supabase `videos` row id to add/remove. */
  videoId: string | null;
  /**
   * SW v137: the target recording has NO library row (an upload the
   * admin hasn't added to the library). Membership is an FK to the
   * videos table, so there is nothing truthful to toggle — the sheet
   * says exactly that instead of listing checkboxes that would fail.
   */
  notInLibrary?: boolean;
  onClose: () => void;
  /** Called after any membership change so callers can refresh. */
  onChanged?: () => void;
}

/**
 * "Save to playlist" bottom sheet, reusable from any video surface
 * (watch page, feed card menu, …). Lists the user's OWN playlists with
 * a filled checkbox where the recording already lives; tapping toggles
 * membership against the live backend. "New playlist" creates one and
 * adds the recording to it in the same flow.
 */
export function AddToPlaylistSheet({ visible, userId, videoId, notInLibrary, onClose, onChanged }: AddToPlaylistSheetProps) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const [rows, setRows] = useState<PlaylistMembership[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);

  const load = useCallback(() => {
    if (!userId || !videoId) return;
    setLoading(true);
    setError(null);
    fetchPlaylistsForVideo(userId, videoId)
      .then(setRows)
      .catch((e) => setError(e instanceof Error ? e.message : 'Could not load your playlists.'))
      .finally(() => setLoading(false));
  }, [userId, videoId]);

  useEffect(() => {
    if (!visible) return;
    // Deferred one tick: load()'s setState must not run synchronously
    // inside the effect (react-hooks rule).
    const t = setTimeout(load, 0);
    return () => clearTimeout(t);
  }, [visible, load]);

  const toggle = async (row: PlaylistMembership) => {
    if (!videoId || busyId) return;
    setBusyId(row.playlist.id);
    setError(null);
    try {
      if (row.containsVideo) await removePlaylistItem(row.playlist.id, videoId);
      else await addVideoToPlaylist(row.playlist.id, videoId);
      setRows((prev) =>
        prev.map((r) =>
          r.playlist.id === row.playlist.id
            ? {
                ...r,
                containsVideo: !r.containsVideo,
                itemCount: r.itemCount + (r.containsVideo ? -1 : 1),
              }
            : r,
        ),
      );
      onChanged?.();
    } catch (e) {
      // SW v137 self-heal: an ADD that lands on "already a member"
      // (a parallel add from another device won the race) is a
      // SUCCESS state wearing an error's clothes — check the box
      // and carry on instead of scolding the user.
      if (!row.containsVideo && e instanceof Error && e.message === PLAYLIST_ALREADY_MEMBER_MESSAGE) {
        setRows((prev) =>
          prev.map((r) => (r.playlist.id === row.playlist.id ? { ...r, containsVideo: true } : r)),
        );
        onChanged?.();
      } else {
        setError(e instanceof Error ? e.message : 'Could not update the playlist.');
      }
    } finally {
      setBusyId(null);
    }
  };

  const handleCreate = async (title: string, isPublic: boolean) => {
    if (!userId || !videoId) throw new Error('Sign in to create a playlist.');
    const playlist = await createPlaylist(userId, title, isPublic);
    try {
      await addVideoToPlaylist(playlist.id, videoId);
    } catch (e) {
      // The playlist now EXISTS. Throwing here would keep the create
      // sheet open, and a retry would create a duplicate playlist.
      // Instead: close the create sheet (resolve), show the new
      // playlist unchecked in this sheet, and surface the add error
      // here where the user can simply tap the checkbox to retry.
      setRows((prev) => [{ playlist, itemCount: 0, containsVideo: false }, ...prev]);
      setError(
        e instanceof Error
          ? `Playlist created, but the recording could not be added: ${e.message}`
          : 'Playlist created, but the recording could not be added.',
      );
      return;
    }
    setRows((prev) => [{ playlist, itemCount: 1, containsVideo: true }, ...prev]);
    onChanged?.();
  };

  return (
    <>
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <Pressable
          style={styles.backdropFill}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel="Close"
        />
        <View style={styles.sheet}>
          <View style={styles.handle} />
          <View style={styles.headerRow}>
            <Text style={styles.heading}>Save to playlist</Text>
            <Pressable onPress={onClose} hitSlop={10} accessibilityRole="button" accessibilityLabel="Close">
              <MaterialIcons name="close" size={24} color={colors.text} />
            </Pressable>
          </View>

          {!userId ? (
            // Honest signed-out state: previously this fell through to
            // "You have no playlists yet" and a New-playlist flow that
            // could only fail with a sign-in error.
            <Text style={styles.emptyText}>
              Sign in to save recordings to your playlists.
            </Text>
          ) : notInLibrary || !videoId ? (
            // SW v137: signed in, but the recording has no library
            // row — playlists hold library recordings (the FK is to
            // the videos table), so there is nothing to toggle yet.
            <Text style={styles.emptyText}>
              This recording isn&rsquo;t in the app&rsquo;s library yet, so it can&rsquo;t be
              saved to a playlist. Recordings in the library — like the samagams on Home — can
              be saved.
            </Text>
          ) : (
            <>
          <Pressable style={styles.newRow} onPress={() => setCreateOpen(true)} accessibilityRole="button">
            <MaterialIcons name="add" size={24} color={colors.text} />
            <Text style={styles.newText}>New playlist</Text>
          </Pressable>

          {error ? <Text style={styles.error}>{error}</Text> : null}

          {loading ? (
            // Skeleton rows mirror the real rows (deepest-audit fix):
            // a 24px checkbox block + title/meta lines at the row's
            // own padding — the old 44px flat bars were ~18px short
            // and the list visibly grew when data landed.
            <View style={styles.loadingBox} accessibilityLabel="Loading your playlists">
              {[0, 1, 2].map((i) => (
                <View key={i} style={styles.skeletonRow}>
                  <View style={styles.skeletonCheck} />
                  <View style={styles.rowLines}>
                    <View style={[styles.skeletonLine, { width: '55%' }]} />
                    <View style={[styles.skeletonLine, { width: '35%', height: 11, marginTop: 5 }]} />
                  </View>
                </View>
              ))}
            </View>
          ) : rows.length === 0 ? (
            <Text style={styles.emptyText}>You have no playlists yet. Create one above.</Text>
          ) : (
            <FlatList
              {...ROW_LIST_PERF}
              data={rows}
              keyExtractor={(r) => r.playlist.id}
              style={styles.list}
              renderItem={({ item }) => (
                <Pressable
                  // While ANY toggle is in flight every row is
                  // disabled AND the non-busy rows dim (deepest-audit
                  // fix): before, the guard blocked taps silently and
                  // the sheet looked frozen/broken.
                  style={[styles.row, busyId !== null && busyId !== item.playlist.id && styles.rowDimmed]}
                  onPress={() => toggle(item)}
                  disabled={busyId !== null}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: item.containsVideo, disabled: busyId !== null }}
                >
                  <MaterialIcons
                    name={item.containsVideo ? 'check-box' : 'check-box-outline-blank'}
                    size={24}
                    color={colors.text}
                  />
                  <View style={styles.rowLines}>
                    <Text style={styles.rowTitle} numberOfLines={1}>
                      {item.playlist.title}
                    </Text>
                    <Text style={styles.rowMeta}>
                      {item.playlist.is_public ? 'Public' : 'Private'} · {item.itemCount}{' '}
                      {item.itemCount === 1 ? 'recording' : 'recordings'}
                    </Text>
                  </View>
                  {busyId === item.playlist.id ? (
                    <ActivityIndicator size="small" color={colors.textSecondary} />
                  ) : item.playlist.is_public ? null : (
                    <MaterialIcons name="lock" size={16} color={colors.textSecondary} />
                  )}
                </Pressable>
              )}
            />
          )}
            </>
          )}
        </View>
      </View>
    </Modal>
    <CreatePlaylistSheet
      visible={createOpen}
      onCreate={handleCreate}
      onClose={() => setCreateOpen(false)}
    />
    </>
  );
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end' },
  backdropFill: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 },
  sheet: {
    zIndex: 1,
    backgroundColor: colors.surface,
    borderTopLeftRadius: nativeApp.watchSheet.topRadius,
    borderTopRightRadius: nativeApp.watchSheet.topRadius,
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.xxl,
    paddingTop: spacing.sm,
    maxHeight: '80%',
    // Wide screens (SW v108, TV): cap and centre the sheet — see
    // CardActionSheet. Never binds at phone widths.
    width: '100%',
    maxWidth: 560,
    alignSelf: 'center',
  },
  handle: {
    alignSelf: 'center',
    width: nativeApp.watchSheet.dragHandleWidth,
    height: nativeApp.watchSheet.dragHandleHeight,
    borderRadius: radii.pill,
    backgroundColor: colors.border,
    marginBottom: spacing.md,
  },
  headerRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  heading: { fontSize: 18, fontWeight: '700', color: colors.text },
  newRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingVertical: spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  newText: { fontSize: 15, fontWeight: '500', color: colors.text },
  error: { color: colors.danger, fontSize: 13, marginTop: spacing.sm },
  loadingBox: { paddingVertical: spacing.sm },
  skeletonRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingVertical: spacing.md,
  },
  skeletonCheck: { width: 24, height: 24, borderRadius: 4, backgroundColor: colors.surfaceVariant },
  skeletonLine: { height: 13, borderRadius: 4, backgroundColor: colors.surfaceVariant },
  rowDimmed: { opacity: 0.45 },
  emptyText: { fontSize: 14, color: colors.textSecondary, paddingVertical: spacing.lg },
  list: { flexGrow: 0 },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingVertical: spacing.md },
  rowLines: { flex: 1 },
  rowTitle: { fontSize: 15, fontWeight: '500', color: colors.text },
  rowMeta: { fontSize: 13, color: colors.textSecondary, marginTop: 1 },
});
