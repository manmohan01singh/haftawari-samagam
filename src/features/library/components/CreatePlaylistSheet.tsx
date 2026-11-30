import React, { useState, useMemo } from 'react';
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { nativeApp, radii, spacing, useTheme, type ThemeColors } from '../../../theme';

interface CreatePlaylistSheetProps {
  visible: boolean;
  /** Creates the playlist; resolve with nothing, throw with a message on failure. */
  onCreate: (title: string, isPublic: boolean) => Promise<void>;
  onClose: () => void;
}

/**
 * Bottom-sheet form for creating a playlist: title + visibility
 * (Public / Private radio rows, matching the playlists.is_public flag).
 * Resets itself every time it opens.
 */
export function CreatePlaylistSheet({ visible, onCreate, onClose }: CreatePlaylistSheetProps) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const [title, setTitle] = useState('');
  const [isPublic, setIsPublic] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reset = () => {
    setTitle('');
    setIsPublic(false);
    setBusy(false);
    setError(null);
  };

  const handleClose = () => {
    reset();
    onClose();
  };

  const handleCreate = async () => {
    const trimmed = title.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onCreate(trimmed, isPublic);
      reset();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not create the playlist.');
      setBusy(false);
    }
  };

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={handleClose}>
      <View style={styles.backdrop}>
        <Pressable
          style={styles.backdropFill}
          onPress={handleClose}
          accessibilityRole="button"
          accessibilityLabel="Close"
        />
        <KeyboardAvoidingView style={styles.sheetWrap} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <View style={styles.sheet}>
            <View style={styles.handle} />
            <Text style={styles.heading}>New playlist</Text>
            {/* Visible field label + a11y label (deepest-audit fix):
                the input was placeholder-only, so the field lost its
                name the moment typing started and screen readers got
                no label at all. */}
            <Text style={styles.fieldLabel}>Title</Text>
            <TextInput
              style={styles.input}
              value={title}
              onChangeText={setTitle}
              placeholder="Playlist title"
              accessibilityLabel="Playlist title"
              placeholderTextColor={colors.textSecondary}
              maxLength={120}
              autoFocus
              returnKeyType="done"
              onSubmitEditing={handleCreate}
            />
            <Pressable style={styles.radioRow} onPress={() => setIsPublic(true)} accessibilityRole="radio" accessibilityState={{ selected: isPublic }}>
              <MaterialIcons
                name={isPublic ? 'radio-button-checked' : 'radio-button-unchecked'}
                size={22}
                color={colors.text}
              />
              <MaterialIcons name="public" size={20} color={colors.textSecondary} />
              <View style={styles.radioLines}>
                <Text style={styles.radioTitle}>Public</Text>
                <Text style={styles.radioMeta}>Anyone can see this playlist</Text>
              </View>
            </Pressable>
            <Pressable style={styles.radioRow} onPress={() => setIsPublic(false)} accessibilityRole="radio" accessibilityState={{ selected: !isPublic }}>
              <MaterialIcons
                name={!isPublic ? 'radio-button-checked' : 'radio-button-unchecked'}
                size={22}
                color={colors.text}
              />
              <MaterialIcons name="lock" size={20} color={colors.textSecondary} />
              <View style={styles.radioLines}>
                <Text style={styles.radioTitle}>Private</Text>
                <Text style={styles.radioMeta}>Only you can see this playlist</Text>
              </View>
            </Pressable>
            {error ? <Text style={styles.error}>{error}</Text> : null}
            <View style={styles.actions}>
              <Pressable style={styles.cancelButton} onPress={handleClose} disabled={busy} accessibilityRole="button">
                <Text style={styles.cancelText}>Cancel</Text>
              </Pressable>
              <Pressable
                style={[styles.createButton, (!title.trim() || busy) && styles.disabled]}
                onPress={handleCreate}
                disabled={!title.trim() || busy}
                accessibilityRole="button"
              >
                <Text style={styles.createText}>{busy ? 'Creating…' : 'Create'}</Text>
              </Pressable>
            </View>
          </View>
        </KeyboardAvoidingView>
      </View>
    </Modal>
  );
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end' },
  backdropFill: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 },
  sheetWrap: { zIndex: 1 },
  sheet: {
    backgroundColor: colors.surface,
    borderTopLeftRadius: nativeApp.watchSheet.topRadius,
    borderTopRightRadius: nativeApp.watchSheet.topRadius,
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.xxl,
    paddingTop: spacing.sm,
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
    marginBottom: spacing.lg,
  },
  heading: { fontSize: 18, fontWeight: '700', color: colors.text, marginBottom: spacing.md },
  fieldLabel: { fontSize: 13, fontWeight: '600', color: colors.textSecondary, marginBottom: spacing.xs },
  input: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.card,
    paddingHorizontal: spacing.md,
    paddingVertical: 11,
    fontSize: 16,
    color: colors.text,
    marginBottom: spacing.md,
  },
  radioRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingVertical: spacing.sm },
  radioLines: { flex: 1 },
  radioTitle: { fontSize: 15, fontWeight: '500', color: colors.text },
  radioMeta: { fontSize: 13, color: colors.textSecondary, marginTop: 1 },
  error: { color: colors.danger, fontSize: 13, marginTop: spacing.sm },
  actions: { flexDirection: 'row', justifyContent: 'flex-end', gap: spacing.sm, marginTop: spacing.lg },
  cancelButton: {
    borderRadius: radii.pill,
    paddingHorizontal: spacing.lg,
    paddingVertical: 10,
    minHeight: 44,
    justifyContent: 'center',
    backgroundColor: colors.surfaceVariant,
  },
  cancelText: { fontSize: 14, fontWeight: '600', color: colors.text },
  createButton: {
    borderRadius: radii.pill,
    paddingHorizontal: spacing.lg,
    paddingVertical: 10,
    minHeight: 44,
    justifyContent: 'center',
    backgroundColor: colors.subscribeBackground,
  },
  createText: { fontSize: 14, fontWeight: '600', color: colors.subscribeText },
  disabled: { opacity: 0.5 },
});
