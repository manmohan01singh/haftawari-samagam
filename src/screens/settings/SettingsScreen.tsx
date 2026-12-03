import React, { useMemo, useState, useSyncExternalStore } from 'react';
import {
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import appJson from '../../../app.json';
import { branding } from '../../config/branding';
import { WEB_BUILD_VERSION } from '../../config/buildInfo';
import { useAuth } from '../../features/auth';
import { useDockInset } from '../../features/playback/useDockInset';
import { usePreferencesStore } from '../../features/settings/preferencesStore';
import {
  getAmbientStatsSnapshot,
  subscribeAmbientStats,
} from '../../features/home/ambient/ambientStats';
import { ConfirmModal } from '../../features/library/components/ConfirmModal';
import { OFFICIAL_CHANNEL_ID } from '../../lib/youtube';
import { goBackOrTab } from '../../navigation/safeBack';
import { StackHeader } from '../../components/layout/StackHeader';
import { StackTabBar } from '../../components/layout/StackTabBar';
import { Toast, useToast } from '../../components/common/Toast';
import { clearLocalHistory } from '../../features/library/localHistory';
import { clearSearchHistory } from '../../features/search/history';
import { UserAvatar } from '../../components/common/UserAvatar';
import { AvatarPickerSheet } from '../../components/avatar/AvatarPickerSheet';
import { profileAvatarById } from '../../config/avatars';
import { useAvatarStore } from '../../features/avatar/avatarStore';
import type { RootStackParamList } from '../../navigation/types';
import {
  radii,
  spacing,
  useTheme,
  type ThemeColors,
  type ThemePreference,
} from '../../theme';

type Props = NativeStackScreenProps<RootStackParamList, 'Settings'>;

type MaterialIconName = keyof typeof MaterialIcons.glyphMap;

interface SettingsRow {
  icon: MaterialIconName;
  label: string;
  onPress: () => void;
}

const APP_VERSION = (appJson as { expo?: { version?: string } }).expo?.version ?? '';

/** Speed choices for hosted recordings — the same set the hosted
 *  player's own settings sheet offers. */
const SPEED_OPTIONS = [0.75, 1, 1.25, 1.5, 2];

const THEME_OPTIONS: { value: ThemePreference; label: string }[] = [
  { value: 'system', label: 'System default' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

/**
 * Settings — rebuilt after the user found the LIVE page was still the
 * Phase-1 stub ("Settings will appear here", desktop header, no back,
 * no bottom nav: a total dead end). This screen contains ONLY real
 * things, every one of them wired, grouped under section headers the
 * way YouTube's settings are (Phase 12):
 *
 *  - Account block: the real signed-in profile (tap → Account), or,
 *    signed out, a real prompt with Sign in / Create account buttons.
 *  - General: the official channel inside the app and the channel on
 *    YouTube — real destinations.
 *  - Avatar (29 Nov 2026): opens the built-in avatar picker (the
 *    same sheet as the Profile hero); the choice is device-local.
 *  - Appearance (Phase 12): Theme — System default / Light / Dark,
 *    applied app-wide the moment it is picked (ThemeContext) and
 *    persisted. (Phase 13 removed the Phase 12 "Blur effects"
 *    switch on the user's order: the bars' glass blur is now
 *    unconditional and there is nothing left to toggle.)
 *  - Library rows: Sessions, History, Saved, Playlists — all real
 *    screens. Admin dashboard row for admins only.
 *  - Sign out: confirmation, busy state, error toast on failure, and
 *    on success the user is taken back to the Home tab.
 *  - Help: an in-app help page (how sessions, watching, accounts,
 *    saving, comments, theme and search work) — every line states
 *    something the app really does; no support contact is invented.
 *  - About: app name + real version (from app.json) and the honest
 *    playback note.
 *
 * Deliberately NOT here (no fake controls): notification settings —
 * there is no notification backend. It needs a product decision
 * before it can exist honestly.
 */
export function SettingsScreen({ navigation }: Props) {
  const { user, profile, isAdmin, signOut } = useAuth();
  const { toast, showToast } = useToast();
  const { colors, preference, setPreference, uiMode, setUiMode } = useTheme();
  const dockInset = useDockInset();
  // SW v108 (TV): cap the settings column on wide screens (see
  // styles.contentWide). Phones never reach the breakpoint.
  const { width: windowWidth } = useWindowDimensions();
  const wideContent = windowWidth >= 1024;
  const autoplay = usePreferencesStore((s) => s.autoplay);
  const setAutoplay = usePreferencesStore((s) => s.setAutoplay);
  const hostedSpeed = usePreferencesStore((s) => s.hostedSpeed);
  const setHostedSpeed = usePreferencesStore((s) => s.setHostedSpeed);
  const videoScale = usePreferencesStore((s) => s.videoScale);
  const setVideoScale = usePreferencesStore((s) => s.setVideoScale);
  const ambientHome = usePreferencesStore((s) => s.ambientHome);
  const setAmbientHome = usePreferencesStore((s) => s.setAmbientHome);
  // SW v139: ambient extraction diagnostics for the About block —
  // a silent extraction failure must never hide again (audit
  // ambient-not-showing-audit-2026-12-04.md, cause 3).
  const ambientStatsLine = useSyncExternalStore(subscribeAmbientStats, getAmbientStatsSnapshot);
  const styles = useMemo(() => createStyles(colors), [colors]);
  const [confirmingSignOut, setConfirmingSignOut] = useState(false);
  // Destructive clears confirm first (deepest-audit fix): they
  // used to fire on the first tap — unlike sign-out, which has
  // always had a ConfirmModal — and a rejected clear was silent.
  const [clearKind, setClearKind] = useState<'watch' | 'search' | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const [themeOpen, setThemeOpen] = useState(false);
  // Built-in avatar (user order, 29 Nov 2026): the Avatar row
  // under Appearance opens the same picker as the Profile hero.
  const avatarId = useAvatarStore((s) => s.avatarId);
  // Admin-exclusivity guard: the admin-only pick reads as "no
  // pick" for anyone who is not the admin (see config/avatars).
  const selectedAvatar = profileAvatarById(avatarId, isAdmin);
  const [avatarPickerOpen, setAvatarPickerOpen] = useState(false);

  const libraryRows: SettingsRow[] = [
    {
      icon: 'groups',
      label: 'Samagam Sessions',
      onPress: () => navigation.navigate('Sessions'),
    },
    {
      icon: 'history',
      label: 'History',
      onPress: () => navigation.navigate('History'),
    },
    {
      icon: 'bookmark',
      label: 'Saved',
      onPress: () => navigation.navigate('Saved'),
    },
    {
      icon: 'playlist-play',
      label: 'Playlists',
      onPress: () => navigation.navigate('Playlists'),
    },
  ];

  const doSignOut = async () => {
    setSigningOut(true);
    try {
      await signOut();
      setConfirmingSignOut(false);
      // Land somewhere sane: the Home tab, signed out.
      navigation.navigate('MainTabs', { screen: 'Home' });
    } catch {
      setConfirmingSignOut(false);
      showToast("Couldn't sign out. Check your connection and try again.");
    } finally {
      setSigningOut(false);
    }
  };

  const displayName = profile?.display_name ?? 'Sangat member';
  const initial = displayName.trim().charAt(0).toUpperCase() || 'S';
  const themeLabel =
    THEME_OPTIONS.find((option) => option.value === preference)?.label ??
    'System default';

  return (
    <View style={styles.container}>
      <StackHeader title="Settings" onBack={() => goBackOrTab(navigation, 'Library')} />

      <ScrollView contentContainerStyle={[styles.content, wideContent ? styles.contentWide : null, dockInset ? { paddingBottom: dockInset + spacing.xxl } : null]}>
        <Text style={styles.sectionLabel}>Account</Text>
        {user && !profile ? (
          // Profile still loading (deepest-audit fix): the row used
          // to flash the fake name "Sangat member" with an "S"
          // initial until the profile row landed. Mirror the real
          // row's geometry with skeleton blocks instead.
          <View style={styles.profileRow} accessibilityLabel="Loading account">
            <View style={[styles.avatar, { backgroundColor: colors.surfaceVariant }]} />
            <View style={styles.profileLines}>
              <View style={{ width: 130, height: 15, borderRadius: 4, backgroundColor: colors.surfaceVariant }} />
              <View style={{ width: 180, height: 13, borderRadius: 4, backgroundColor: colors.surfaceVariant, marginTop: 6 }} />
            </View>
          </View>
        ) : user ? (
          <Pressable
            style={({ pressed }) => [styles.profileRow, pressed && styles.rowPressed]}
            onPress={() => navigation.navigate('Account')}
            accessibilityRole="button"
            accessibilityLabel="Account"
          >
            {profile?.avatar_url || selectedAvatar ? (
              <UserAvatar
                avatarUrl={profile?.avatar_url ?? null}
                builtInSource={selectedAvatar?.image ?? null}
                initial={initial}
                size={40}
                initialFontSize={17}
                isAdmin={isAdmin}
              />
            ) : (
              <View style={styles.avatar}>
                <Text style={styles.avatarInitial}>{initial}</Text>
              </View>
            )}
            <View style={styles.profileLines}>
              <Text style={styles.profileName} numberOfLines={1}>
                {displayName}
              </Text>
              <Text style={styles.profileMeta} numberOfLines={1}>
                {user.email ?? ''}
              </Text>
            </View>
            <MaterialIcons name="chevron-right" size={22} color={colors.textSecondary} />
          </Pressable>
        ) : (
          <View>
            <Pressable
              style={({ pressed }) => [styles.profileRow, pressed && styles.rowPressed]}
              onPress={() => navigation.navigate('SignIn')}
              accessibilityRole="button"
              accessibilityLabel="Sign in"
            >
              <View style={[styles.avatar, styles.avatarGuest]}>
                <MaterialIcons name="person" size={24} color={colors.textSecondary} />
              </View>
              <View style={styles.profileLines}>
                <Text style={styles.profileName}>You&apos;re signed out</Text>
                <Text style={styles.profileMeta}>
                  Sign in to sync your history, saved videos and playlists.
                </Text>
              </View>
              <MaterialIcons name="chevron-right" size={22} color={colors.textSecondary} />
            </Pressable>
            <View style={styles.authButtons}>
              <Pressable
                style={styles.primaryButton}
                onPress={() => navigation.navigate('SignIn')}
                accessibilityRole="button"
              >
                <Text style={styles.primaryButtonText}>Sign in</Text>
              </Pressable>
              <Pressable
                style={styles.secondaryButton}
                onPress={() => navigation.navigate('SignUp')}
                accessibilityRole="button"
              >
                <Text style={styles.secondaryButtonText}>Create account</Text>
              </Pressable>
            </View>
          </View>
        )}

        {user ? (
          <Pressable
            style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
            onPress={() => navigation.navigate('EditProfile')}
            accessibilityRole="button"
            accessibilityLabel="Edit profile"
          >
            <MaterialIcons name="edit" size={24} color={colors.text} />
            <Text style={styles.rowText}>Edit profile</Text>
            <MaterialIcons name="chevron-right" size={22} color={colors.textSecondary} />
          </Pressable>
        ) : null}

        <Text style={styles.sectionLabel}>General</Text>
        <Pressable
          style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
          onPress={() => navigation.navigate('Channel', { channelId: OFFICIAL_CHANNEL_ID })}
          accessibilityRole="button"
        >
          <MaterialIcons name="smart-display" size={24} color={colors.text} />
          <Text style={styles.rowText}>Official channel</Text>
          <MaterialIcons name="chevron-right" size={22} color={colors.textSecondary} />
        </Pressable>
        <Pressable
          style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
          onPress={() => {
            void Linking.openURL(`https://www.youtube.com/channel/${OFFICIAL_CHANNEL_ID}`);
          }}
          accessibilityRole="button"
        >
          <MaterialIcons name="open-in-new" size={24} color={colors.text} />
          <Text style={styles.rowText}>Bhai Gursharan Singh Ji on YouTube</Text>
          <MaterialIcons name="chevron-right" size={22} color={colors.textSecondary} />
        </Pressable>

        <Text style={styles.sectionLabel}>Appearance</Text>
        {/* Avatar picker (user order, 29 Nov 2026): the same sheet
            the Profile hero opens — Female/Male slider, swipeable
            avatars, names under each. Device-local choice. */}
        <Pressable
          style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
          onPress={() => setAvatarPickerOpen(true)}
          accessibilityRole="button"
          accessibilityLabel="Avatar"
        >
          <MaterialIcons name="face" size={24} color={colors.text} />
          <Text style={styles.rowText}>Avatar</Text>
          <Text style={styles.rowValue}>{selectedAvatar?.name ?? 'None'}</Text>
          <MaterialIcons name="chevron-right" size={22} color={colors.textSecondary} />
        </Pressable>
        {/* Dual UI (Phase 5, user order 29 Nov 2026): the Settings
            toggle between the classic YouTube-style interface and
            the Advanced cream interface. The whole app re-palettes
            from the theme provider the moment this flips. */}
        <View style={styles.row}>
          <MaterialIcons name="palette" size={24} color={colors.text} />
          <View style={styles.profileLines}>
            <Text style={styles.rowText}>Advanced UI</Text>
            <Text style={styles.profileMeta}>
              Cream next-level interface — off keeps the classic YouTube-style look
            </Text>
          </View>
          <Switch
            value={uiMode === 'advanced'}
            onValueChange={(on) => setUiMode(on ? 'advanced' : 'youtube')}
            accessibilityLabel="Advanced UI"
            trackColor={{ false: colors.surfaceVariant, true: colors.text }}
            thumbColor={colors.background}
          />
        </View>
        <Pressable
          style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
          onPress={() => setThemeOpen((open) => !open)}
          accessibilityRole="button"
          accessibilityLabel="Theme"
          accessibilityState={{ expanded: themeOpen }}
        >
          <MaterialIcons name="brightness-6" size={24} color={colors.text} />
          <Text style={styles.rowText}>Theme</Text>
          <Text style={styles.rowValue}>{themeLabel}</Text>
          <MaterialIcons
            name={themeOpen ? 'expand-less' : 'expand-more'}
            size={22}
            color={colors.textSecondary}
          />
        </Pressable>
        {themeOpen
          ? THEME_OPTIONS.map((option) => {
              const selected = option.value === preference;
              return (
                <Pressable
                  key={option.value}
                  style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
                  onPress={() => {
                    setPreference(option.value);
                    setThemeOpen(false);
                  }}
                  accessibilityRole="radio"
                  accessibilityState={{ selected }}
                  accessibilityLabel={option.label}
                >
                  <MaterialIcons
                    name={selected ? 'radio-button-checked' : 'radio-button-unchecked'}
                    size={24}
                    color={selected ? colors.text : colors.textSecondary}
                  />
                  <Text style={styles.rowText}>{option.label}</Text>
                </Pressable>
              );
            })
          : null}
        {/* Ambient background (SW v135, user spec 3 Dec 2026):
            each Home card's section takes a soft pastel tint from
            its own thumbnail. Light mode only — in the dark theme
            the tint never renders, on or off (the gate lives in
            useAmbientTint); the copy says so plainly. */}
        <View style={styles.row}>
          <MaterialIcons name="gradient" size={24} color={colors.text} />
          <View style={styles.profileLines}>
            <Text style={styles.rowText}>Ambient background (Home)</Text>
            <Text style={styles.profileMeta}>
              A soft colour from each video&apos;s own thumbnail glows behind its card on Home.
              Works in light mode only.
            </Text>
          </View>
          <Switch
            value={ambientHome}
            onValueChange={setAmbientHome}
            accessibilityLabel="Ambient background (Home)"
            trackColor={{ false: colors.surfaceVariant, true: colors.text }}
            thumbColor={colors.background}
          />
        </View>
        <Text style={styles.sectionLabel}>Playback</Text>
        {/* Autoplay (fault 35): a preference that changes REAL
            behaviour — it governs the Watch/mini players and
            Shorts. Samagam Sessions are synced group playbacks and
            always start at their offset, preference or not. */}
        <View style={styles.row}>
          <MaterialIcons name="play-circle-outline" size={24} color={colors.text} />
          <View style={styles.profileLines}>
            <Text style={styles.rowText}>Autoplay</Text>
            <Text style={styles.profileMeta}>
              Start recordings and Shorts automatically when opened
            </Text>
          </View>
          <Switch
            value={autoplay}
            onValueChange={setAutoplay}
            accessibilityLabel="Autoplay"
            trackColor={{ false: colors.surfaceVariant, true: colors.text }}
            thumbColor={colors.background}
          />
        </View>
        {/* Hosted recordings speed (fix round 4, fault 35): a real
            default for the sangat's own hosted player — the same
            choice its in-player settings sheet offers, kept across
            recordings. YouTube recordings keep YouTube's own speed
            control; live sessions stay locked in sync. */}
        <View style={styles.row}>
          <MaterialIcons name="speed" size={24} color={colors.text} />
          <View style={styles.profileLines}>
            <Text style={styles.rowText}>Hosted recordings speed</Text>
            <Text style={styles.profileMeta}>
              Default speed for sangat-hosted recordings
            </Text>
          </View>
        </View>
        <View style={styles.speedChips}>
          {SPEED_OPTIONS.map((rate) => (
            <Pressable
              key={rate}
              style={[styles.speedChip, hostedSpeed === rate && styles.speedChipActive]}
              onPress={() => setHostedSpeed(rate)}
              accessibilityRole="button"
              accessibilityState={{ selected: hostedSpeed === rate }}
              accessibilityLabel={`Speed ${rate} times`}
            >
              <Text style={[styles.speedChipText, hostedSpeed === rate && styles.speedChipTextActive]}>
                {`${rate}×`}
              </Text>
            </Pressable>
          ))}
        </View>
        {/* Video scale (player-system fix, 30 Nov 2026): the user
            asked for this choice after the PWA read as zoomed. It
            drives the hosted player's contentFit on every platform
            — Fit shows the whole frame, Fill zooms to cover. The
            YouTube player's own frame is YouTube's and cannot be
            changed by any app setting; the copy says so plainly. */}
        <View style={styles.row}>
          <MaterialIcons name="aspect-ratio" size={24} color={colors.text} />
          <View style={styles.profileLines}>
            <Text style={styles.rowText}>Video scale</Text>
            <Text style={styles.profileMeta}>
              How hosted recordings fit the player. YouTube videos keep YouTube&apos;s own frame.
            </Text>
          </View>
        </View>
        <View style={styles.speedChips}>
          <Pressable
            style={[styles.speedChip, videoScale === 'fit' && styles.speedChipActive]}
            onPress={() => setVideoScale('fit')}
            accessibilityRole="button"
            accessibilityState={{ selected: videoScale === 'fit' }}
            accessibilityLabel="Fit — whole video"
          >
            <Text style={[styles.speedChipText, videoScale === 'fit' && styles.speedChipTextActive]}>
              Fit — whole video
            </Text>
          </Pressable>
          <Pressable
            style={[styles.speedChip, videoScale === 'fill' && styles.speedChipActive]}
            onPress={() => setVideoScale('fill')}
            accessibilityRole="button"
            accessibilityState={{ selected: videoScale === 'fill' }}
            accessibilityLabel="Fill — fill the screen (zoomed)"
          >
            <Text style={[styles.speedChipText, videoScale === 'fill' && styles.speedChipTextActive]}>
              Fill — fill the screen (zoomed)
            </Text>
          </Pressable>
        </View>
        <Text style={styles.sectionLabel}>Library</Text>
        {libraryRows.map((row) => (
          <Pressable
            key={row.label}
            style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
            onPress={row.onPress}
            accessibilityRole="button"
          >
            <MaterialIcons name={row.icon} size={24} color={colors.text} />
            <Text style={styles.rowText}>{row.label}</Text>
            <MaterialIcons name="chevron-right" size={22} color={colors.textSecondary} />
          </Pressable>
        ))}

        {isAdmin ? (
          <>
            <Text style={styles.sectionLabel}>Admin</Text>
            <Pressable
              style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
              onPress={() => navigation.navigate('Admin', { screen: 'AdminOverview' })}
              accessibilityRole="button"
            >
              <MaterialIcons name="admin-panel-settings" size={24} color={colors.text} />
              <Text style={styles.rowText}>Admin dashboard</Text>
              <MaterialIcons name="chevron-right" size={22} color={colors.textSecondary} />
            </Pressable>
          </>
        ) : null}

        {user ? (
          <Pressable
            style={({ pressed }) => [styles.signOutButton, pressed && styles.rowPressed]}
            onPress={() => setConfirmingSignOut(true)}
            accessibilityRole="button"
          >
            <Text style={styles.signOutText}>Sign out</Text>
          </Pressable>
        ) : null}

        <Pressable
          style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
          onPress={() => navigation.navigate('Help')}
          accessibilityRole="button"
          accessibilityLabel="Help"
        >
          <MaterialIcons name="help-outline" size={24} color={colors.text} />
          <Text style={styles.rowText}>Help</Text>
          <MaterialIcons name="chevron-right" size={22} color={colors.textSecondary} />
        </Pressable>

        <Text style={styles.sectionLabel}>Data &amp; privacy</Text>
        <Pressable
          style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
          onPress={() => setClearKind('watch')}
          accessibilityRole="button"
        >
          <MaterialIcons name="history" size={24} color={colors.text} />
          <Text style={styles.rowText}>Clear watch history on this device</Text>
        </Pressable>
        <Pressable
          style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
          onPress={() => setClearKind('search')}
          accessibilityRole="button"
        >
          <MaterialIcons name="search-off" size={24} color={colors.text} />
          <Text style={styles.rowText}>Clear search history</Text>
        </Pressable>

        <Text style={styles.sectionLabel}>About</Text>
        <View style={styles.aboutRow}>
          <View style={styles.profileLines}>
            <Text style={styles.aboutName}>{branding.appName}</Text>
            {APP_VERSION ? <Text style={styles.profileMeta}>Version {APP_VERSION}</Text> : null}
            {/* SW v109 (#56): the exact web build, so a tester on
                any device can read out which ship is on screen —
                the app.json version alone never changes between
                web builds. Kept in lockstep with public/sw.js by
                the verify gate (src/config/buildInfo.ts). */}
            <Text style={styles.profileMeta}>Build {WEB_BUILD_VERSION}</Text>
            {/* SW v139: ambient pipeline health for this app run
                (tints resolved vs failed) — extraction failures
                are silent in the UI by design, so this line is
                the one place a dead pipeline shows itself. */}
            <Text style={styles.profileMeta}>{ambientStatsLine}</Text>
          </View>
        </View>
        <Text style={styles.aboutNote}>
          Playback uses the official YouTube player. Samagam Sessions are scheduled group
          playbacks of recordings, labelled UPCOMING, NOW PLAYING or COMPLETED.
        </Text>
        <Pressable
          style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
          onPress={() => navigation.navigate('Terms')}
          accessibilityRole="button"
        >
          <MaterialIcons name="description" size={24} color={colors.text} />
          <Text style={styles.rowText}>Terms of Use</Text>
        </Pressable>
        <Pressable
          style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
          onPress={() => navigation.navigate('Privacy')}
          accessibilityRole="button"
        >
          <MaterialIcons name="privacy-tip" size={24} color={colors.text} />
          <Text style={styles.rowText}>Privacy Policy</Text>
        </Pressable>
      </ScrollView>

      <StackTabBar navigation={navigation} activeTab="Library" />
      <ConfirmModal
        visible={confirmingSignOut}
        title="Sign out?"
        message="Your history, saved videos and playlists stay in your account and will be there when you sign back in."
        confirmLabel="Sign out"
        busy={signingOut}
        onConfirm={() => {
          void doSignOut();
        }}
        onCancel={() => setConfirmingSignOut(false)}
      />
      <ConfirmModal
        visible={clearKind !== null}
        title={clearKind === 'watch' ? 'Clear watch history?' : 'Clear search history?'}
        message={
          clearKind === 'watch'
            ? 'The watch history stored on this device will be removed. This cannot be undone.'
            : 'Your recent searches will be removed. This cannot be undone.'
        }
        confirmLabel="Clear"
        onConfirm={() => {
          const kind = clearKind;
          setClearKind(null);
          if (kind === 'watch') {
            void clearLocalHistory()
              .then(() => showToast('Watch history on this device cleared'))
              .catch(() => showToast('Could not clear watch history — please try again'));
          } else if (kind === 'search') {
            void clearSearchHistory(user?.id ?? null)
              .then(() => showToast('Search history cleared'))
              .catch(() => showToast('Could not clear search history — please try again'));
          }
        }}
        onCancel={() => setClearKind(null)}
      />
      <AvatarPickerSheet visible={avatarPickerOpen} onClose={() => setAvatarPickerOpen(false)} />
      <Toast message={toast} />
    </View>
  );
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    container: { flex: 1, backgroundColor: colors.background },
    content: { paddingHorizontal: spacing.lg, paddingBottom: spacing.xxl },
    // SW v108 (TV): centred settings column on wide screens —
    // uncapped, a row's label and its switch sat ~1900px apart on
    // the TV. Only applied >=1024 (see wideContent below).
    contentWide: { width: '100%', maxWidth: 860, alignSelf: 'center' },
    sectionLabel: {
      fontSize: 14,
      fontWeight: '600',
      color: colors.textSecondary,
      marginTop: spacing.xl,
      marginBottom: spacing.sm,
    },
    profileRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      minHeight: 64,
      paddingVertical: spacing.sm,
    },
    avatar: {
      width: 40,
      height: 40,
      borderRadius: 20,
      backgroundColor: colors.subscribeBackground,
      alignItems: 'center',
      justifyContent: 'center',
    },
    avatarGuest: { backgroundColor: colors.surfaceVariant },
    avatarInitial: { fontSize: 17, fontWeight: '600', color: colors.subscribeText },
    profileLines: { flex: 1 },
    profileName: { fontSize: 16, fontWeight: '600', color: colors.text },
    profileMeta: { fontSize: 13, color: colors.textSecondary, marginTop: 2 },
    speedChips: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingBottom: spacing.md,
    },
    speedChip: {
      paddingHorizontal: 14,
      paddingVertical: 7,
      borderRadius: 16,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface,
      // 44px tap floor (deepest-audit fix): the chips were ≈33px
      // tall for a precision 5-option control.
      minHeight: 44,
      justifyContent: 'center',
    },
    speedChipActive: { backgroundColor: colors.text, borderColor: colors.text },
    speedChipText: { fontSize: 13, fontWeight: '600', color: colors.text },
    speedChipTextActive: { color: colors.background },
    authButtons: { flexDirection: 'row', gap: spacing.md, marginTop: spacing.md },
    primaryButton: {
      backgroundColor: colors.subscribeBackground,
      borderRadius: radii.pill,
      paddingHorizontal: spacing.lg,
      minHeight: 44,
      justifyContent: 'center',
    },
    primaryButtonText: { fontSize: 14, fontWeight: '600', color: colors.subscribeText },
    secondaryButton: {
      backgroundColor: colors.surfaceVariant,
      borderRadius: radii.pill,
      paddingHorizontal: spacing.lg,
      minHeight: 44,
      justifyContent: 'center',
    },
    secondaryButtonText: { fontSize: 14, fontWeight: '600', color: colors.text },
    rowPressed: { backgroundColor: colors.surfaceVariant },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.lg,
      minHeight: 56,
    },
    rowText: { flex: 1, fontSize: 16, color: colors.text },
    rowValue: { fontSize: 14, color: colors.textSecondary },
    signOutButton: {
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: radii.pill,
      minHeight: 48,
      justifyContent: 'center',
      alignItems: 'center',
      marginTop: spacing.xl,
    },
    signOutText: { fontSize: 15, fontWeight: '600', color: colors.text },
    aboutRow: {
      flexDirection: 'row',
      alignItems: 'center',
      minHeight: 56,
    },
    aboutName: { fontSize: 16, fontWeight: '600', color: colors.text },
    aboutNote: {
      fontSize: 13,
      lineHeight: 19,
      color: colors.textSecondary,
      marginTop: spacing.lg,
    },
  });
