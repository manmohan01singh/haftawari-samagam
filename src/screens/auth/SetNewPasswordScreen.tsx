import React, { useMemo, useRef, useState, type ElementRef } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { branding } from '../../config/branding';
import { isSupabaseConfigured, supabase } from '../../lib/supabase';
import { useAuth } from '../../features/auth/AuthContext';
import { friendlyAuthError, MIN_PASSWORD_LENGTH } from '../../features/auth/authHelpers';
import { radii, spacing, typography, useTheme, type ThemeColors } from '../../theme';
import type { RootStackParamList } from '../../navigation/types';

type Props = NativeStackScreenProps<RootStackParamList, 'SetNewPassword'>;

/**
 * Set-a-new-password form, shown when the user lands back from a
 * password-recovery email link (PASSWORD_RECOVERY / type=recovery).
 *
 * Before this screen existed the recovery link DID create a session
 * via detectSessionInUrl — and then nothing: no form anywhere called
 * updateUser, so the "reset" silently signed the user in with the old
 * password still in place and the flow looked broken. This screen is
 * rendered as a gate by RootNavigator while AuthContext reports a
 * recovery session; on success the gate clears and the (already
 * signed-in) user continues into the app.
 *
 * Direct deep entry (no recovery session, signed out): the form would
 * fail on submit with no session, so the screen shows a reset-link
 * note with a Sign in button instead — the same "gate, not silent
 * bounce" rule as EditProfile/Admin. A signed-in user CAN use the
 * form here (updateUser works on their live session).
 */
export function SetNewPasswordScreen({ navigation }: Props) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { clearPasswordRecovery, signOut, user, passwordRecovery } = useAuth();
  const insets = useSafeAreaInsets();

  // Escape hatch (P10 leftover fix): this gate screen previously
  // offered only "Skip for now", which kept the recovery session and
  // dropped the user INTO the app — there was no way to abandon the
  // reset and go back to signing in normally. "Back to sign in"
  // signs the recovery session OUT (the reset is abandoned, the old
  // password stays in place) and clears the recovery gate;
  // RootNavigator sees the gate lift with no signed-in user after a
  // recovery gate and mounts the main stack on SignIn (see there).
  const [leaving, setLeaving] = useState(false);
  const backToSignIn = async () => {
    // Busy feedback (deepest-audit fix): this used to await signOut
    // with no state at all — the tap looked dead and a second tap
    // could race the first. Now it disables, says "Signing out…",
    // and a failure lands in the form's error line.
    if (leaving) return;
    setLeaving(true);
    setError(null);
    try {
      await signOut();
      clearPasswordRecovery();
    } catch (e) {
      setError(friendlyAuthError(e).message);
      setLeaving(false);
    }
  };
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const passwordValid = password.length >= MIN_PASSWORD_LENGTH;
  const formValid = passwordValid && confirm === password;

  const confirmRef = useRef<ElementRef<typeof TextInput>>(null);

  const submit = async () => {
    if (!supabase || !formValid) return;
    setBusy(true);
    setError(null);
    try {
      const { error: updateError } = await supabase.auth.updateUser({ password });
      if (updateError) {
        setError(friendlyAuthError(updateError).message);
        return;
      }
      setDone(true);
    } catch (e) {
      setError(friendlyAuthError(e).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <ScrollView keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false} contentContainerStyle={styles.scrollContent}>
        <View style={[styles.brand, { paddingTop: insets.top + spacing.xl }]}>
          <View style={styles.playMark}>
            <MaterialIcons name="play-arrow" size={18} color="#FFFFFF" />
          </View>
          <Text style={styles.wordmark}>{branding.appName}</Text>
        </View>
        <Text style={styles.heading}>Set a new password</Text>
        {!user && !passwordRecovery ? (
          <View>
            <Text style={styles.intro}>
              This page is only for finishing a password reset. Open the reset link from your
              email to set a new password, or sign in with your current password.
            </Text>
            <Pressable
              style={styles.primaryButton}
              onPress={() => navigation.navigate('SignIn')}
              accessibilityRole="button"
            >
              <Text style={styles.primaryButtonText}>Sign in</Text>
            </Pressable>
          </View>
        ) : !isSupabaseConfigured ? (
          <Text style={styles.error}>Password reset is not available: the backend is not configured.</Text>
        ) : done ? (
          <View>
            <Text style={styles.confirmText}>
              Your password has been updated and you are signed in. Use the new password next time you
              sign in.
            </Text>
            <Pressable style={styles.primaryButton} onPress={clearPasswordRecovery}>
              <Text style={styles.primaryButtonText}>Continue to the app</Text>
            </Pressable>
          </View>
        ) : (
          <>
            <Text style={styles.intro}>
              You opened a password-reset link, so you are signed in for this step. Choose a new
              password to finish.
            </Text>
            <Text style={styles.label}>New password</Text>
            <View style={styles.passwordRow}>
              <TextInput
                style={styles.passwordInput}
                placeholder={`At least ${MIN_PASSWORD_LENGTH} characters`}
                placeholderTextColor={colors.textSecondary}
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="new-password"
                textContentType="newPassword"
                returnKeyType="next"
                onSubmitEditing={() => confirmRef.current?.focus()}
                secureTextEntry={!showPassword}
                accessibilityLabel="New password"
                value={password}
                onChangeText={setPassword}
              />
              <Pressable
                onPress={() => setShowPassword((v) => !v)}
                hitSlop={12}
                accessibilityRole="button"
                accessibilityLabel={showPassword ? 'Hide password' : 'Show password'}
              >
                <MaterialIcons
                  name={showPassword ? 'visibility-off' : 'visibility'}
                  size={22}
                  color={colors.textSecondary}
                />
              </Pressable>
            </View>
            {password && !passwordValid ? (
              <Text style={styles.fieldError}>Password is too short — at least 8 characters are required.</Text>
            ) : null}
            <Text style={styles.label}>Confirm new password</Text>
            <View style={styles.passwordRow}>
              <TextInput
                style={styles.passwordInput}
                placeholder="Type the same password again"
                placeholderTextColor={colors.textSecondary}
                autoCapitalize="none"
                autoCorrect={false}
                ref={confirmRef}
                autoComplete="new-password"
                textContentType="newPassword"
                returnKeyType="done"
                onSubmitEditing={() => void submit()}
                secureTextEntry={!showConfirmPassword}
                value={confirm}
                onChangeText={setConfirm}
                accessibilityLabel="Confirm new password"
              />
              <Pressable
                onPress={() => setShowConfirmPassword((v) => !v)}
                hitSlop={12}
                accessibilityRole="button"
                accessibilityLabel={showConfirmPassword ? 'Hide confirm password' : 'Show confirm password'}
              >
                <MaterialIcons
                  name={showConfirmPassword ? 'visibility-off' : 'visibility'}
                  size={22}
                  color={colors.textSecondary}
                />
              </Pressable>
            </View>
            {confirm && confirm !== password ? (
              <Text style={styles.fieldError}>The two passwords do not match yet.</Text>
            ) : null}
            {error ? <Text style={styles.error} accessibilityLiveRegion="polite">{error}</Text> : null}
            <Pressable
              style={[styles.primaryButton, (busy || !formValid) && styles.buttonDisabled]}
              onPress={() => void submit()}
              disabled={busy || !formValid}
              accessibilityRole="button"
            >
              {busy ? (
                <ActivityIndicator color={colors.subscribeText} />
              ) : (
                <Text style={styles.primaryButtonText}>Update password</Text>
              )}
            </Pressable>
            {!formValid ? (
              <Text style={styles.helper}>
                {!passwordValid
                  ? 'Enter a new password of at least 8 characters, then confirm it.'
                  : 'Type the same password again to confirm it.'}
              </Text>
            ) : null}
            <Pressable onPress={clearPasswordRecovery} style={styles.switchRow}>
              <Text style={styles.switchText}>Skip for now — keep my old password</Text>
            </Pressable>
            <Pressable
              onPress={() => void backToSignIn()}
              style={styles.switchRow}
              disabled={leaving}
              accessibilityRole="button"
              accessibilityLabel="Back to sign in"
              accessibilityState={{ disabled: leaving, busy: leaving }}
            >
              <Text style={styles.switchStrong}>{leaving ? 'Signing out…' : 'Back to sign in'}</Text>
            </Pressable>
          </>
        )}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background, paddingHorizontal: spacing.xl, width: '100%', maxWidth: 480, alignSelf: 'center' },
  scrollContent: { paddingBottom: spacing.xxl },
  brand: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, marginBottom: spacing.xxl, paddingTop: spacing.xl },
  playMark: {
    width: 34,
    height: 24,
    borderRadius: 7,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  wordmark: { fontSize: 21, fontWeight: '700', color: colors.text, letterSpacing: -0.3 },
  heading: { ...typography.watchTitle, color: colors.text, marginBottom: spacing.lg },
  intro: { ...typography.body, color: colors.textSecondary, marginBottom: spacing.lg },
  input: {
    backgroundColor: colors.surfaceVariant,
    borderRadius: radii.card,
    paddingHorizontal: spacing.lg,
    paddingVertical: 14,
    fontSize: 16,
    color: colors.text,
    marginBottom: spacing.md,
  },
  error: { ...typography.body, color: colors.danger, marginBottom: spacing.md },
  label: { ...typography.chip, color: colors.text, marginBottom: spacing.xs, marginTop: spacing.sm },
  fieldError: { ...typography.metadata, color: colors.danger, marginBottom: spacing.sm },
  helper: { ...typography.metadata, color: colors.textSecondary, textAlign: 'center', marginTop: spacing.sm },
  confirmText: { ...typography.body, color: colors.text, marginBottom: spacing.lg },
  passwordRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.surfaceVariant,
    borderRadius: radii.card,
    paddingHorizontal: spacing.lg,
    marginBottom: spacing.md,
  },
  passwordInput: { flex: 1, paddingVertical: 14, fontSize: 16, color: colors.text },
  primaryButton: {
    backgroundColor: colors.subscribeBackground,
    borderRadius: radii.pill,
    paddingVertical: 14,
    alignItems: 'center',
    marginTop: spacing.sm,
  },
  buttonDisabled: { opacity: 0.5 },
  primaryButtonText: { fontSize: 16, fontWeight: '600', color: colors.subscribeText },
  switchRow: { alignItems: 'center', marginTop: spacing.xl, paddingVertical: spacing.md, minHeight: 44, justifyContent: 'center' },
  switchText: { ...typography.body, color: colors.textSecondary },
  switchStrong: { ...typography.body, color: colors.text, fontWeight: '600' },
});
