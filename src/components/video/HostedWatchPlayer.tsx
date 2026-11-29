import React, { forwardRef, useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { Image } from 'expo-image';
import { useNavigation, type NavigationProp } from '@react-navigation/native';
import { HostedPlayer, type HostedPlayerHandle } from './HostedPlayer';
import {
  fetchHostedPlaybackUrl,
  HostedNotConfiguredError,
  HostedSignInRequiredError,
  reportVideoDurationIfMissing,
} from '../../features/hosted/hostedService';
import type { RootStackParamList } from '../../navigation/types';
import { layout, spacing, useTheme, type ThemeColors } from '../../theme';

interface HostedWatchPlayerProps {
  videoId: string;
  thumbnailUrl: string | null;
  /** Shown at the player's top-left while its chrome is up. */
  title?: string;
  /**
   * Resume / join position, forwarded to HostedPlayer (which
   * freezes it at mount). Used by PlaybackHost when a session is
   * docked: the mini continues at the session's position instead
   * of restarting the recording.
   */
  startSeconds?: number;
  autoplay?: boolean;
  /** The player's own transport state, as it changes. */
  onPlayingChange?: (playing: boolean) => void;
  /** Phase E mini mode: bare video surface (see HostedPlayer). */
  mini?: boolean;
  /** The hosted player is loaded and controllable. */
  onReady?: () => void;
}

export type { HostedPlayerHandle };

/**
 * Watch-screen host for a hosted video: mints the short-lived signed
 * playback URL (r2-playback Edge Function) and renders HostedPlayer.
 * Failure states are honest — a not-yet-configured backend says so,
 * and a signed-out member is told to sign in (the function requires
 * a member session), instead of showing a dead black box.
 */
export const HostedWatchPlayer = forwardRef<HostedPlayerHandle, HostedWatchPlayerProps>(
  function HostedWatchPlayer({ videoId, thumbnailUrl, title, startSeconds, autoplay = true, onPlayingChange, mini = false, onReady }, ref) {
  const { colors } = useTheme();
  const navigation = useNavigation<NavigationProp<RootStackParamList>>();
  const styles = useMemo(() => createStyles(colors), [colors]);
  // State is keyed by videoId (same pattern as WatchScreen): a stale
  // entry for a previous video reads as 'loading', so the effect never
  // needs a synchronous setState to reset.
  const [stored, setStored] = useState<
    | { videoId: string; kind: 'ready'; url: string }
    | { videoId: string; kind: 'error'; message: string }
    | { videoId: string; kind: 'signin' }
    | null
  >(null);
  const [mintAttempt, setMintAttempt] = useState(0);
  const state:
    | { kind: 'loading' }
    | { kind: 'ready'; url: string }
    | { kind: 'error'; message: string }
    | { kind: 'signin' } =
    stored && stored.videoId === videoId ? stored : { kind: 'loading' };

  useEffect(() => {
    let active = true;
    fetchHostedPlaybackUrl(videoId)
      .then((url) => {
        if (active) setStored({ videoId, kind: 'ready', url });
      })
      .catch((e: unknown) => {
        if (!active) return;
        if (e instanceof HostedSignInRequiredError) {
          setStored({ videoId, kind: 'signin' });
          return;
        }
        setStored({
          videoId,
          kind: 'error',
          message:
            e instanceof HostedNotConfiguredError
              ? 'Hosted playback is not configured yet. This recording cannot be played until the hosting setup is finished.'
              : e instanceof Error
                ? e.message
                : 'This recording is not available right now.',
        });
      });
    return () => {
      active = false;
    };
  }, [videoId, mintAttempt]);

  // Silent re-mint for HostedPlayer's error recovery (long videos
  // outlive the 15-minute signed URL; see HostedPlayer.onRefreshUri).
  const refreshUri = useCallback(async (): Promise<string | null> => {
    try {
      return await fetchHostedPlaybackUrl(videoId);
    } catch {
      return null;
    }
  }, [videoId]);

  if (state.kind === 'ready') {
    return (
      <HostedPlayer
        ref={ref}
        uri={state.url}
        title={title}
        startSeconds={startSeconds}
        autoplay={autoplay}
        mini={mini}
        onPlayingChange={onPlayingChange}
        onReady={onReady}
        onRefreshUri={refreshUri}
        onDuration={(seconds) => void reportVideoDurationIfMissing(videoId, seconds)}
      />
    );
  }

  return (
    <View style={styles.wrap}>
      {thumbnailUrl ? (
        <Image
          source={{ uri: thumbnailUrl }}
          style={styles.poster}
          contentFit="cover"
          cachePolicy="memory-disk"
        />
      ) : state.kind === 'signin' ? (
        // No poster: keep the gate clean. The brand mark is a play
        // glyph — centred behind the message + Sign in pill it read
        // as a second, dead play button (mobile sweep round 6
        // verification, 28 Nov 2026).
        <View style={styles.poster} />
      ) : (
        // No poster: the brand mark centred, like every card
        // fallback — a bare black void read as a broken page in
        // the mobile sweep (27 Nov 2026).
        <View style={styles.posterFallback}>
          <Image
            source={require('../../../assets/icon.png')}
            style={styles.posterFallbackMark}
            contentFit="contain"
          />
        </View>
      )}
      <View style={styles.center}>
        {state.kind === 'loading' ? (
          <ActivityIndicator color="#FFFFFF" />
        ) : state.kind === 'signin' ? (
          <>
            <Text style={styles.message}>Sign in to watch this recording.</Text>
            <Text style={styles.subMessage}>
              This recording is a sangat-hosted copy for signed-in members — there is no
              YouTube version of it to offer instead.
            </Text>
            <Pressable
              style={styles.signinButton}
              onPress={() => navigation.navigate('SignIn')}
              accessibilityRole="button"
              accessibilityLabel="Sign in to watch"
            >
              <Text style={styles.signinButtonText}>Sign in</Text>
            </Pressable>
          </>
        ) : (
          <>
            <Text style={styles.message}>{state.message}</Text>
            {/* Retry (audit P2, 28 Nov 2026): a transient mint
                failure used to strand the viewer on this poster
                until they left and re-entered. */}
            <Pressable
              style={styles.signinButton}
              onPress={() => setMintAttempt((n) => n + 1)}
              accessibilityRole="button"
              accessibilityLabel="Retry loading this recording"
            >
              <Text style={styles.signinButtonText}>Retry</Text>
            </Pressable>
          </>
        )}
      </View>
    </View>
  );
});

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    wrap: {
      width: '100%',
      aspectRatio: layout.thumbnailAspectRatio,
      backgroundColor: colors.playerBackground,
      overflow: 'hidden',
    },
    poster: { width: '100%', height: '100%' },
    posterFallback: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      alignItems: 'center',
      justifyContent: 'center',
    },
    posterFallbackMark: { width: 72, height: 72, opacity: 0.9 },
    center: {
      position: 'absolute',
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      alignItems: 'center',
      justifyContent: 'center',
      padding: spacing.lg,
    },
    message: { color: '#FFFFFF', fontSize: 14, textAlign: 'center' },
    subMessage: {
      color: 'rgba(255,255,255,0.75)',
      fontSize: 13,
      textAlign: 'center',
      marginTop: 6,
      lineHeight: 18,
      maxWidth: 300,
    },
    signinButton: {
      marginTop: spacing.md,
      // Theme tokens (deepest-audit fix): the hard-coded white/black
      // pill ignored the Advanced cream palette's brown subscribe pair.
      backgroundColor: colors.subscribeBackground,
      paddingHorizontal: spacing.lg,
      paddingVertical: 10,
      borderRadius: 20,
      minHeight: 44,
      justifyContent: 'center',
    },
    signinButtonText: { color: colors.subscribeText, fontSize: 14, fontWeight: '600' },
  });
