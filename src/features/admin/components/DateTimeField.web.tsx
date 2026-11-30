import React, { useMemo } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { radii, spacing, useTheme, type ThemeColors } from '../../../theme';
import { createAdminStyles } from './AdminUi';
import { toLocalDateKey, toLocalHhMm } from './dateTimeFormat';
import type { DateTimeFieldProps } from './DateTimeField';

/**
 * DateTimeField — WEB implementation (P0-2, reworked SW v118).
 *
 * The first web version drove the browser's pickers through a
 * transient, nearly invisible DOM input + showPicker(): tap →
 * date picker → time picker. On Android Chrome the chain broke at
 * the second step — after the date dialog closed, the time
 * picker's showPicker() no longer had a live user activation, the
 * fallback programmatic click on the hidden input did nothing,
 * and the admin could change the DAY but never the TIME (the
 * field stayed on its 4:00 PM default; a morning start could not
 * be set at all — the user's own report, 1 Dec 2026).
 *
 * The field now renders the browser's OWN date/time inputs
 * inline, as the field itself. The admin taps the input directly,
 * so the native picker (clock dial with AM/PM on Android Chrome)
 * opens from a real tap every time — no activation chain, no
 * hidden elements. Value in/out matches the native field exactly
 * (ISO for 'datetime', "HH:MM" for 'time').
 */
export type { DateTimeFieldProps };

export function DateTimeField({
  label,
  value,
  onChange,
  mode = 'datetime',
  minimumDate,
  disabled = false,
}: DateTimeFieldProps) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const adminStyles = useMemo(() => createAdminStyles(colors), [colors]);

  const current = useMemo(() => {
    if (mode === 'datetime' && value) {
      const d = new Date(value);
      if (!Number.isNaN(d.getTime())) return d;
    }
    return null;
  }, [mode, value]);

  // Displayed parts. When no value is set yet, the inputs show the
  // same defaults the old picker opened with (the minimum date /
  // today, 4:00 PM) — and the first change to either input commits
  // the combination, so what the admin sees is what gets saved.
  const dateStr =
    mode === 'datetime'
      ? current
        ? toLocalDateKey(current)
        : toLocalDateKey(minimumDate ?? new Date())
      : null;
  const timeStr =
    mode === 'time' ? (value ?? '16:00') : current ? toLocalHhMm(current) : '16:00';

  const commitDateTime = (nextDate: string | null, nextTime: string) => {
    if (!nextDate) return;
    const combined = new Date(`${nextDate}T${nextTime}:00`);
    if (!Number.isNaN(combined.getTime())) onChange(combined.toISOString());
  };

  const inputStyle: React.CSSProperties = {
    flex: 1,
    minWidth: 0,
    border: 'none',
    outline: 'none',
    background: 'transparent',
    color: colors.text,
    fontSize: 16,
    fontFamily: 'inherit',
    padding: 0,
    height: 30,
  };

  const dateInput =
    mode === 'datetime'
      ? React.createElement('input', {
          type: 'date',
          value: dateStr ?? '',
          min: minimumDate ? toLocalDateKey(minimumDate) : undefined,
          disabled,
          'aria-label': label ? `${label} date` : 'Date',
          style: inputStyle,
          onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
            commitDateTime(e.target.value || null, timeStr),
        })
      : null;

  const timeInput = React.createElement('input', {
    type: 'time',
    value: timeStr,
    disabled,
    'aria-label': label ? `${label} time` : 'Time',
    style: inputStyle,
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => {
      const v = e.target.value;
      if (!v) return;
      if (mode === 'time') onChange(v);
      else commitDateTime(dateStr, v);
    },
  });

  return (
    <View>
      {label ? <Text style={adminStyles.fieldLabel}>{label}</Text> : null}
      <View style={[styles.row, disabled && styles.rowDisabled]}>
        {mode === 'datetime' ? (
          <>
            <MaterialIcons name="event" size={20} color={colors.textSecondary} />
            {dateInput}
          </>
        ) : null}
        <MaterialIcons name="schedule" size={20} color={colors.textSecondary} />
        {timeInput}
      </View>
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
  });
