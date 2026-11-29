import React, { useState, useMemo } from 'react';
import { ActivityIndicator, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { supabase } from '../../../lib/supabase';
import { authRedirectUrl, friendlyAuthError } from '../authHelpers';
import { radii, spacing, useTheme, type ThemeColors } from '../../../theme';
import { GoogleGIcon } from './GoogleGIcon';

interface GoogleSignInButtonProps {
  /** Surface a failure on the hosting form — never fail silently. */
  onError: (message: string) => void;
}

/**
 * "Continue with Google" — Supabase OAuth (provider: google).
 *
 * On web this is a full-page redirect: the browser leaves for
 * Google's account picker (prompt=select_account, so the member
 * chooses which Google account to use) and returns to the PWA root
 * (authRedirectUrl — the same allow-listed target the email links
 * use), where detectSessionInUrl picks the session up and the app
 * lands signed-in on the main tabs. A failure BEFORE the redirect
 * (provider not yet enabled, network, …) comes back as an error
 * from signInWithOAuth and is shown on the form via onError; a
 * failure DURING the flow returns with error params in the URL and
 * is surfaced by AuthContext's linkError on the sign-in screen.
 */
export function GoogleSignInButton({ onError }: GoogleSignInButtonProps) {
  // Native gate (audit P1, 28 Nov 2026): on the APK, supabase-js
  // returns the OAuth URL without opening a browser, so the button
  // dead-ended on a permanent 'Opening Google…' spinner. The native
  // flow (app scheme + openAuthSessionAsync) ships with the Google
  // Sign-in step; until then the button renders only on web, where
  // the redirect flow genuinely works. Hooks run before this early
  // return in the same order every render — the gate is static per
  // platform, so the order never changes.
  const isWeb = Platform.OS === 'web';
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const [busy, setBusy] = useState(false);
  if (!isWeb) return null;

  const handlePress = async () => {
    if (busy) return;
    if (!supabase) {
      onError('Sign-in is not available: the backend is not configured.');
      return;
    }
    setBusy(true);
    try {
      const { error } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo: authRedirectUrl(),
          queryParams: { prompt: 'select_account' },
        },
      });
      if (error) {
        onError(friendlyAuthError(error).message);
        setBusy(false);
      }
      // No error: the browser is navigating to Google. Keep the
      // spinner — the page is leaving; re-enabling would invite a
      // double-tap that restarts the flow.
    } catch (e) {
      onError(friendlyAuthError(e).message);
      setBusy(false);
    }
  };

  return (
    <Pressable
      style={[styles.button, busy && styles.buttonBusy]}
      onPress={() => void handlePress()}
      disabled={busy}
      accessibilityRole="button"
      accessibilityLabel="Continue with Google"
      accessibilityState={{ disabled: busy, busy }}
    >
      {busy ? (
        <ActivityIndicator size="small" color="#1F1F1F" />
      ) : (
        <GoogleGIcon size={20} />
      )}
      <Text style={styles.label}>{busy ? 'Opening Google…' : 'Continue with Google'}</Text>
      {/* Keeps the label optically centred against the leading icon. */}
      <View style={styles.spacer} />
    </Pressable>
  );
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  button: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.pill,
    // minHeight 48 (deepest-audit fix): matches the app-wide button
    // floor so the Google button is the same target size as the
    // primary buttons it sits beside.
    minHeight: 48,
    paddingVertical: 12,
    paddingHorizontal: spacing.lg,
    gap: spacing.md,
  },
  buttonBusy: { opacity: 0.7 },
  // The button itself is ALWAYS white (Google's brand geometry),
  // so the label must be a fixed dark colour — colors.text is
  // near-white in the dark theme, which made the label pale grey
  // on white and barely readable (mobile sweep, 27 Nov 2026).
  label: { flex: 1, textAlign: 'center', fontSize: 16, fontWeight: '600', color: '#1F1F1F' },
  spacer: { width: 20 },
});
