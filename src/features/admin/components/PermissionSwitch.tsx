import React, { useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { radii, spacing, typography, useTheme, type ThemeColors } from '../../../theme';
import { createAdminStyles } from './AdminUi';

/**
 * The rights-holder permission as ONE tap (spec P0-1/P0-6).
 *
 * Before this round the permission was a checkbox-style button, an
 * optional note field and a separate "Save permission" button —
 * three controls for one yes/no fact. Here the switch row IS the
 * commit: tapping it records the authorization immediately (via the
 * caller's onSave → saveContentAuthorization — the recorded row and
 * the database publish gate are unchanged, only the taps went
 * away). The note lives under a collapsed expander and is saved
 * with the same tap when present. Once recorded, the row is
 * replaced by the saved state — an authorization is a record, not
 * a toggle that can be switched back off.
 */
export function PermissionSwitch({
  hasAuthorization,
  disabled = false,
  onSave,
}: {
  hasAuthorization: boolean;
  disabled?: boolean;
  /** Persist the authorization (with the note, '' when none). The
   *  caller surfaces failures itself and keeps hasAuthorization
   *  false, so this row simply stays tappable. */
  onSave: (note: string) => Promise<void> | void;
}) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const adminStyles = useMemo(() => createAdminStyles(colors), [colors]);
  const [note, setNote] = useState('');
  const [noteOpen, setNoteOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  if (hasAuthorization) {
    return (
      <View style={styles.savedRow}>
        <MaterialIcons name="check-circle" size={22} color={colors.success} />
        <Text style={styles.savedText}>Permission saved ✓ — publishing is unlocked.</Text>
      </View>
    );
  }

  const onTap = async () => {
    if (disabled || saving) return;
    setSaving(true);
    try {
      await onSave(note.trim());
    } finally {
      setSaving(false);
    }
  };

  return (
    <View style={styles.wrap}>
      <Pressable
        style={[styles.row, (disabled || saving) && styles.rowDisabled]}
        onPress={() => void onTap()}
        disabled={disabled || saving}
        accessibilityRole="switch"
        accessibilityState={{ checked: false, disabled: disabled || saving }}
        accessibilityLabel="I have the rights holder's permission for this recording"
      >
        <View style={styles.track}>
          <View style={styles.knob} />
        </View>
        <Text style={styles.label}>
          I have the rights holder&rsquo;s permission for this recording
        </Text>
        {saving ? <ActivityIndicator color={colors.accent} /> : null}
      </Pressable>
      <Pressable
        onPress={() => setNoteOpen((v) => !v)}
        accessibilityRole="button"
        accessibilityLabel="Add a note (optional)"
        style={styles.noteToggle}
      >
        <Text style={styles.noteToggleText}>
          {noteOpen ? '▾ Add a note (optional)' : '▸ Add a note (optional)'}
        </Text>
      </Pressable>
      {noteOpen ? (
        <TextInput
          style={adminStyles.input}
          value={note}
          onChangeText={setNote}
          placeholder="Note (optional — who gave permission, when)"
          placeholderTextColor={colors.textSecondary}
          accessibilityLabel="Permission note (optional)"
        />
      ) : null}
      <Text style={styles.help}>
        Without permission this recording can only be saved as a draft.
      </Text>
    </View>
  );
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    wrap: { gap: spacing.sm },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: radii.card,
      padding: spacing.md,
      minHeight: 56,
      backgroundColor: colors.surface,
    },
    rowDisabled: { opacity: 0.5 },
    track: {
      width: 46,
      height: 26,
      borderRadius: 13,
      backgroundColor: colors.surfaceVariant,
      borderWidth: 1,
      borderColor: colors.border,
      justifyContent: 'center',
      paddingHorizontal: 2,
    },
    knob: {
      width: 20,
      height: 20,
      borderRadius: 10,
      backgroundColor: colors.textSecondary,
    },
    label: { ...typography.body, color: colors.text, flex: 1 },
    noteToggle: { minHeight: 32, justifyContent: 'center', alignSelf: 'flex-start' },
    noteToggleText: { ...typography.chip, color: colors.textSecondary },
    help: { ...typography.body, color: colors.textSecondary },
    savedRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
    savedText: { ...typography.body, color: colors.text, flex: 1 },
  });
