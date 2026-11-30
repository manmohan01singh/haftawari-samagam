import React, { useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { radii, spacing, typography, useTheme, type ThemeColors } from '../../../theme';
import { createAdminStyles } from './AdminUi';
import {
  formatDateTimeHuman,
  formatTimeHuman,
  toLocalDateKey,
  toLocalHhMm,
} from './dateTimeFormat';
import type { DateTimeFieldProps } from './DateTimeField';

/**
 * DateTimeField — WEB implementation (P0-2).
 *
 * @react-native-community/datetimepicker renders nothing on web,
 * and the PWA is the primary admin surface, so on web the field
 * drives the browser's OWN date/time inputs: tapping the row opens
 * the native date picker, then the native time picker (the same
 * date-first-then-time order as Android), via a transient DOM
 * input — the same document.createElement pattern the file
 * pickers already use in this codebase. Value in/out matches the
 * native field exactly (ISO for 'datetime', "HH:MM" for 'time').
 */
export type { DateTimeFieldProps };

function pickWithInput(
  type: 'date' | 'time',
  initial: string,
  min?: string,
): Promise<string | null> {
  const doc = (globalThis as { document?: Document }).document;
  if (!doc) return Promise.resolve(null);
  return new Promise((resolve) => {
    const input = doc.createElement('input');
    input.type = type;
    input.value = initial;
    if (min) input.min = min;
    // Nearly invisible but rendered — some browsers refuse to open
    // a picker for a display:none / fully transparent element.
    input.style.position = 'fixed';
    input.style.left = '12px';
    input.style.bottom = '12px';
    input.style.width = '56px';
    input.style.height = '56px';
    input.style.opacity = '0.05';
    input.style.zIndex = '2147483647';
    let settled = false;
    const finish = (v: string | null) => {
      if (settled) return;
      settled = true;
      input.remove();
      resolve(v);
    };
    input.addEventListener('change', () => finish(input.value ? input.value : null));
    input.addEventListener('blur', () => {
      // A pick fires change first; a blur with no change = cancel.
      setTimeout(() => finish(null), 250);
    });
    doc.body.appendChild(input);
    const withPicker = input as HTMLInputElement & { showPicker?: () => void };
    try {
      if (typeof withPicker.showPicker === 'function') withPicker.showPicker();
      else {
        input.focus();
        input.click();
      }
    } catch {
      try {
        input.focus();
        input.click();
      } catch {
        finish(null);
      }
    }
  });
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
  const [picking, setPicking] = useState(false);
  const pickingRef = useRef(false);

  const display =
    value == null
      ? (placeholder ?? (mode === 'time' ? 'Pick a time' : 'Pick a date and time'))
      : mode === 'time'
        ? formatTimeHuman(value)
        : formatDateTimeHuman(value);

  const onPress = async () => {
    if (disabled || pickingRef.current) return;
    pickingRef.current = true;
    setPicking(true);
    try {
      if (mode === 'time') {
        const picked = await pickWithInput('time', value ?? '16:00');
        if (picked) onChange(picked);
        return;
      }
      const current = value ? new Date(value) : null;
      const dateVal = await pickWithInput(
        'date',
        current && !Number.isNaN(current.getTime())
          ? toLocalDateKey(current)
          : toLocalDateKey(new Date()),
        minimumDate ? toLocalDateKey(minimumDate) : undefined,
      );
      if (!dateVal) return;
      const timeVal = await pickWithInput(
        'time',
        current && !Number.isNaN(current.getTime()) ? toLocalHhMm(current) : '16:00',
      );
      if (!timeVal) return;
      const combined = new Date(`${dateVal}T${timeVal}:00`);
      if (!Number.isNaN(combined.getTime())) onChange(combined.toISOString());
    } finally {
      pickingRef.current = false;
      setPicking(false);
    }
  };

  return (
    <View>
      {label ? <Text style={adminStyles.fieldLabel}>{label}</Text> : null}
      <Pressable
        style={[styles.row, (disabled || picking) && styles.rowDisabled]}
        onPress={() => void onPress()}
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
  });
