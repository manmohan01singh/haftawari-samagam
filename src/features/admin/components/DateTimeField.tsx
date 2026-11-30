import DateTimePicker, {
  DateTimePickerAndroid,
  type DateTimePickerEvent,
} from '@react-native-community/datetimepicker';
import React, { useMemo, useState } from 'react';
import { Modal, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { radii, spacing, typography, useTheme, type ThemeColors } from '../../../theme';
import { AdminButton, createAdminStyles } from './AdminUi';
import { formatDateTimeHuman, formatTimeHuman, toLocalHhMm } from './dateTimeFormat';

/**
 * DateTimeField (P0-2) — the ONE date/time input for the admin.
 *
 * A tappable row showing a human string ("Sat 6 Dec 2026, 4:00 PM")
 * that opens the platform picker — on Android the native date
 * dialog followed by the native time dialog, on iOS the spinner
 * sheet. (The web build resolves DateTimeField.web.tsx instead,
 * which drives the browser's own date/time inputs; the community
 * picker renders nothing on web.) Nobody types YYYY-MM-DD any more.
 *
 * Value in/out: an ISO string for mode 'datetime' (the default), an
 * "HH:MM" string for mode 'time' — so existing service call sites
 * (createSession et al.) keep receiving exactly what they did.
 */
export interface DateTimeFieldProps {
  label?: string;
  value: string | null;
  onChange: (value: string) => void;
  mode?: 'datetime' | 'time';
  placeholder?: string;
  minimumDate?: Date;
  disabled?: boolean;
}

function dateForValue(value: string | null, mode: 'datetime' | 'time', minimumDate?: Date): Date {
  if (mode === 'time') {
    const base = new Date();
    const m = value ? /^(\d{1,2}):(\d{2})$/.exec(value.trim()) : null;
    if (m) base.setHours(Number(m[1]), Number(m[2]), 0, 0);
    else base.setHours(16, 0, 0, 0);
    return base;
  }
  if (value) {
    const d = new Date(value);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return minimumDate ?? new Date();
}

export function DateTimeField({
  label,
  value,
  onChange,
  mode = 'datetime',
  placeholder,
  minimumDate,
  disabled = false,
}: DateTimeFieldProps) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const adminStyles = useMemo(() => createAdminStyles(colors), [colors]);
  const [iosOpen, setIosOpen] = useState(false);
  const [iosDraft, setIosDraft] = useState<Date>(() => dateForValue(value, mode, minimumDate));

  const display =
    value == null
      ? (placeholder ?? (mode === 'time' ? 'Pick a time' : 'Pick a date and time'))
      : mode === 'time'
        ? formatTimeHuman(value)
        : formatDateTimeHuman(value);

  const commit = (d: Date) => {
    onChange(mode === 'time' ? toLocalHhMm(d) : d.toISOString());
  };

  const openAndroid = () => {
    const initial = dateForValue(value, mode, minimumDate);
    if (mode === 'time') {
      DateTimePickerAndroid.open({
        value: initial,
        mode: 'time',
        is24Hour: false,
        onChange: (event: DateTimePickerEvent, date?: Date) => {
          if (event.type === 'set' && date) commit(date);
        },
      });
      return;
    }
    DateTimePickerAndroid.open({
      value: initial,
      mode: 'date',
      minimumDate,
      onChange: (event: DateTimePickerEvent, date?: Date) => {
        if (event.type !== 'set' || !date) return;
        const pickedDay = date;
        DateTimePickerAndroid.open({
          value: pickedDay,
          mode: 'time',
          is24Hour: false,
          onChange: (timeEvent: DateTimePickerEvent, time?: Date) => {
            if (timeEvent.type !== 'set' || !time) return;
            const combined = new Date(pickedDay);
            combined.setHours(time.getHours(), time.getMinutes(), 0, 0);
            commit(combined);
          },
        });
      },
    });
  };

  const onPress = () => {
    if (disabled) return;
    if (Platform.OS === 'android') {
      openAndroid();
    } else {
      // iOS (and any other native platform): the spinner in a sheet.
      setIosDraft(dateForValue(value, mode, minimumDate));
      setIosOpen(true);
    }
  };

  return (
    <View>
      {label ? <Text style={adminStyles.fieldLabel}>{label}</Text> : null}
      <Pressable
        style={[styles.row, disabled && styles.rowDisabled]}
        onPress={onPress}
        disabled={disabled}
        accessibilityRole="button"
        accessibilityLabel={`${label ?? 'Date and time'}: ${display}`}
      >
        <MaterialIcons
          name={mode === 'time' ? 'schedule' : 'event'}
          size={20}
          color={colors.textSecondary}
        />
        <Text style={[styles.value, value == null && styles.placeholder]}>{display}</Text>
        <MaterialIcons name="expand-more" size={20} color={colors.textSecondary} />
      </Pressable>

      {Platform.OS !== 'android' ? (
        <Modal
          visible={iosOpen}
          transparent
          animationType="slide"
          onRequestClose={() => setIosOpen(false)}
        >
          <View style={styles.backdrop}>
            <Pressable
              style={styles.backdropFill}
              onPress={() => setIosOpen(false)}
              accessibilityRole="button"
              accessibilityLabel="Cancel"
            />
            <View style={styles.sheet}>
              <View style={styles.handle} />
              <Text style={styles.sheetLabel}>{label ?? 'Pick a date and time'}</Text>
              <DateTimePicker
                value={iosDraft}
                mode={mode === 'time' ? 'time' : 'datetime'}
                display="spinner"
                minimumDate={mode === 'datetime' ? minimumDate : undefined}
                onChange={(_event: DateTimePickerEvent, date?: Date) => {
                  if (date) setIosDraft(date);
                }}
              />
              <View style={styles.sheetActions}>
                <AdminButton title="Cancel" onPress={() => setIosOpen(false)} />
                <AdminButton
                  title="Done"
                  variant="primary"
                  onPress={() => {
                    setIosOpen(false);
                    commit(iosDraft);
                  }}
                />
              </View>
            </View>
          </View>
        </Modal>
      ) : null}
    </View>
  );
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: radii.card,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm + 2,
      minHeight: 48,
      backgroundColor: colors.surface,
    },
    rowDisabled: { opacity: 0.5 },
    value: { ...typography.body, color: colors.text, flex: 1 },
    placeholder: { color: colors.textSecondary },
    backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end' },
    backdropFill: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 },
    sheet: {
      zIndex: 1,
      backgroundColor: colors.surface,
      borderTopLeftRadius: radii.card,
      borderTopRightRadius: radii.card,
      paddingHorizontal: spacing.lg,
      paddingBottom: spacing.xxl,
      paddingTop: spacing.sm,
      gap: spacing.sm,
    },
    handle: {
      alignSelf: 'center',
      width: 36,
      height: 4,
      borderRadius: radii.pill,
      backgroundColor: colors.border,
      marginBottom: spacing.sm,
    },
    sheetLabel: { ...typography.chip, color: colors.text },
    sheetActions: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      gap: spacing.md,
      marginTop: spacing.sm,
    },
  });
