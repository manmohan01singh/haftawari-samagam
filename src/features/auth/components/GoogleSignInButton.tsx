import React, { useState, useMemo } from 'react';
import { ActivityIndicator, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import Constants from 'expo-constants';
import { makeRedirectUri } from 'expo-auth-session';
import * as WebBrowser from 'expo-web-browser';
import { supabase } from '../../../lib/supabase';
import { requestSignInGreeting } from '../greetingStore';
import {
  authLinkErrorMessage,
  authRedirectUrl,
  friendlyAuthError,
  parseOAuthReturnUrl,
} from '../authHelpers';
import { radii, spacing, useTheme, type ThemeColors } from '../../../theme';
import { GoogleGIcon } from './GoogleGIcon';

interface GoogleSignInButtonProps {
  /** Surface a failure on the hosting form — never fail silently. */
  onError: (message: string) => void;
}

/**
 * The app scheme from app.json (`expo.scheme`), read through
 * expo-constants so this file and app.json cannot drift apart; the
 * literal is only a fallback for environments without a config.
 */
const APP_SCHEME =
  typeof Constants.expoConfig?.scheme === 'string'
    ? Constants.expoConfig.scheme
    : 'haftawarisamagam';

/**
 * "Continue with Google" — Supabase OAuth (provider: google).
 *
 * WEB: a full-page redirect. The browser leaves for Google's
 * account picker (prompt=select_account, so the member chooses
 * which Google account to use) and returns to the PWA root
 * (authRedirectUrl — the same allow-listed target the email links
 * use), where detectSessionInUrl picks the session up and the app
 * lands signed-in on the main tabs. A failure BEFORE the redirect
 * (provider not yet enabled, network, …) comes back as an error
 * from signInWithOAuth and is shown on the form via onError; a
 * failure DURING the flow returns with error params in the URL and
 * is surfaced by AuthContext's linkError on the sign-in screen.
 *
 * NATIVE (APK v2): the redirect flow cannot work — supabase-js
 * returns the OAuth URL without opening a browser, and a browser
 * tab could never navigate back into the app. Instead the same
 * OAuth URL is opened in the system auth browser
 * (WebBrowser.openAuthSessionAsync: ASWebAuthenticationSession /
 * Chrome Custom Tab) with the app-scheme redirect
 * (haftawarisamagam://auth-callback, built by makeRedirectUri);
 * Supabase redirects back into the app carrying the implicit-flow
 * tokens in the URL fragment, and the session is established with
 * supabase.auth.setSession. AuthContext's onAuthStateChange then
 * swaps the navigator to the main tabs, exactly as on web. A user
 * closing the auth browser is a cancel, reported with the same
 * copy the web flow uses for access_denied. The redirect URL must
 * be on the Supabase project's auth allow-list (dashboard step —
 * see the v2 report).
 */
export function GoogleSignInButton({ onError }: GoogleSignInButtonProps) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const [busy, setBusy] = useState(false);

  const handleWebPress = async () => {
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

  const handleNativePress = async () => {
    if (!supabase) {
      onError('Sign-in is not available: the backend is not configured.');
      return;
    }
    setBusy(true);
    try {
      const redirectTo = makeRedirectUri({ scheme: APP_SCHEME, path: 'auth-callback' });
      const { data, error } = await supabase.auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo,
          skipBrowserRedirect: true,
          queryParams: { prompt: 'select_account' },
        },
      });
      if (error || !data?.url) {
        onError(
          friendlyAuthError(error ?? new Error('No sign-in URL was returned.')).message,
        );
        setBusy(false);
        return;
      }
      const result = await WebBrowser.openAuthSessionAsync(data.url, redirectTo);
      if (result.type !== 'success') {
        // 'cancel' / 'dismiss' / 'locked': the member closed the
        // auth browser before finishing — same copy as the web
        // flow's access_denied landing.
        onError(
          'Google sign-in was cancelled before it finished. Tap "Continue with Google" to try again.',
        );
        setBusy(false);
        return;
      }
      const returned = parseOAuthReturnUrl(result.url);
      if (returned.error || returned.errorCode || returned.errorDescription) {
        onError(
          authLinkErrorMessage(returned.error, returned.errorCode, returned.errorDescription) ??
            "Google sign-in didn't complete. Please try again.",
        );
        setBusy(false);
        return;
      }
      if (!returned.accessToken || !returned.refreshToken) {
        onError("Google sign-in didn't complete. Please try again.");
        setBusy(false);
        return;
      }
      const { error: sessionError } = await supabase.auth.setSession({
        access_token: returned.accessToken,
        refresh_token: returned.refreshToken,
      });
      if (sessionError) {
        onError(friendlyAuthError(sessionError).message);
        setBusy(false);
        return;
      }
      // Explicit sign-in succeeded — arm the Fateh greeting
      // (SW v141); the overlay plays it over the landing page.
      requestSignInGreeting();
      // Signed in: AuthContext hears SIGNED_IN and the navigator
      // swaps to the main tabs; this screen unmounts with it.
      setBusy(false);
    } catch (e) {
      onError(friendlyAuthError(e).message);
      setBusy(false);
    }
  };

  const handlePress = async () => {
    if (busy) return;
    if (Platform.OS === 'web') {
      await handleWebPress();
    } else {
      await handleNativePress();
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
