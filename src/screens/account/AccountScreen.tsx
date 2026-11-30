import React, { useEffect, useMemo, useState } from 'react';
import { Animated, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { goBackOrTab } from '../../navigation/safeBack';
import { StackHeader } from '../../components/layout/StackHeader';
import { StackTabBar } from '../../components/layout/StackTabBar';
import { UserAvatar } from '../../components/common/UserAvatar';
import { ConfirmModal } from '../../features/library/components/ConfirmModal';
import { useAuth } from '../../features/auth';
import { useOwnBuiltInAvatarSource } from '../../features/avatar/useOwnBuiltInAvatar';
import { radii, spacing, typography, useTheme, type ThemeColors } from '../../theme';
import type { RootStackParamList } from '../../navigation/types';

type Props = NativeStackScreenProps<RootStackParamList, 'Account'>;

/**
 * Account screen: the signed-in user's real profile (display name,
 * email, role from `profiles`), an Admin entry that appears ONLY for
 * admin-role users (route registration + RLS enforce it server-side),
 * and sign-out. Signed-out visitors get sign-in / sign-up entries.
 */
export function AccountScreen({ navigation }: Props) {
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  // SW v108 (TV): cap the page column on wide screens (see
  // styles.contentWide). Phones never reach the breakpoint.
  const { width: windowWidth } = useWindowDimensions();
  const wideContent = windowWidth >= 1024;
  const { user, profile, isAdmin, loading, signOut } = useAuth();
  // Own DP: a built-in pick, when set, shows here too (29 Nov 2026).
  const builtInSource = useOwnBuiltInAvatarSource();
  const [signOutError, setSignOutError] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const [confirmingSignOut, setConfirmingSignOut] = useState(false);
  // Loading skeleton pulse — same rhythm as SkeletonCard (0.55 <-> 1,
  // 1100ms legs) so this screen's placeholder breathes like the rest.
  // State-held (not a ref): the repo's hooks lint bars ref reads
  // during render — the same pattern IkOnkarMark uses.
  const [pulse] = useState(() => new Animated.Value(0.55));
  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 1, duration: 1100, useNativeDriver: true }),
        Animated.timing(pulse, { toValue: 0.55, duration: 1100, useNativeDriver: true }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [pulse]);

  const handleSignOut = async () => {
    if (signingOut) return;
    setSigningOut(true);
    setSignOutError(null);
    try {
      await signOut();
      setConfirmingSignOut(false);
      goBackOrTab(navigation, 'Library');
    } catch (e) {
      // Before this, a failed sign-out was an unhandled rejection and
      // the tap appeared to do nothing at all.
      setSignOutError(e instanceof Error ? e.message : 'Could not sign out. Please try again.');
      setSigningOut(false);
      setConfirmingSignOut(false);
    }
  };

  return (
    <View style={styles.container}>
      <StackHeader title="Account" onBack={() => goBackOrTab(navigation, 'Library')} />
      <ScrollView contentContainerStyle={[styles.content, wideContent ? styles.contentWide : null]}>
        {loading ? (
          // Page-mirroring skeleton (deepest-audit fix): the bare
          // "Loading…" text left a blank page that jumped when the
          // profile landed. This mirrors the real profile block —
          // 72px avatar, name line, meta line, role chip — plus two
          // menu rows, in the shared pulse rhythm.
          <Animated.View style={{ opacity: pulse }} accessibilityLabel="Loading account">
            <View style={styles.profileBlock}>
              <View style={[styles.avatarWrap, styles.skelAvatar]} />
              <View style={[styles.skelLine, { width: 150, height: 20 }]} />
              <View style={[styles.skelLine, { width: 190, height: 14, marginTop: spacing.sm }]} />
              <View style={[styles.skelLine, { width: 74, height: 22, borderRadius: radii.pill, marginTop: spacing.sm }]} />
            </View>
            <View style={[styles.skelLine, { width: '100%', height: 22, marginTop: spacing.md }]} />
            <View style={[styles.skelLine, { width: '100%', height: 22, marginTop: spacing.lg }]} />
          </Animated.View>
        ) : user ? (
          <>
            <View style={styles.profileBlock}>
              <View style={styles.avatarWrap}>
                <UserAvatar
                  avatarUrl={profile?.avatar_url ?? null}
                  builtInSource={builtInSource}
                  initial={(profile?.display_name ?? user.email ?? '?').charAt(0).toUpperCase()}
                  size={72}
                  initialFontSize={28}
                  isAdmin={isAdmin}
                />
              </View>
              <Text style={styles.name}>{profile?.display_name ?? 'Sangat member'}</Text>
              <Text style={styles.meta}>{user.email}</Text>
              <View style={styles.roleChip}>
                <Text style={styles.roleText}>{isAdmin ? 'Admin' : 'Member'}</Text>
              </View>
            </View>

            <Pressable style={({ pressed }) => [styles.row, pressed && styles.rowPressed]} onPress={() => navigation.navigate('EditProfile')} accessibilityRole="button">
              <MaterialIcons name="edit" size={24} color={colors.text} />
              <Text style={styles.rowText}>Edit profile</Text>
              <MaterialIcons name="chevron-right" size={22} color={colors.textSecondary} />
            </Pressable>
            <Pressable style={({ pressed }) => [styles.row, pressed && styles.rowPressed]} onPress={() => navigation.navigate('History')} accessibilityRole="button">
              <MaterialIcons name="history" size={24} color={colors.text} />
              <Text style={styles.rowText}>History</Text>
              <MaterialIcons name="chevron-right" size={22} color={colors.textSecondary} />
            </Pressable>
            <Pressable
              style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
              onPress={() => navigation.navigate('MainTabs', { screen: 'Library' })}
              accessibilityRole="button"
            >
              <MaterialIcons name="video-library" size={24} color={colors.text} />
              <Text style={styles.rowText}>Your library</Text>
              <MaterialIcons name="chevron-right" size={22} color={colors.textSecondary} />
            </Pressable>
            {isAdmin ? (
              <Pressable
                style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
                onPress={() => navigation.navigate('Admin', { screen: 'AdminOverview' })}
                accessibilityRole="button"
              >
                <MaterialIcons name="admin-panel-settings" size={24} color={colors.text} />
                <Text style={styles.rowText}>Admin dashboard</Text>
                <MaterialIcons name="chevron-right" size={22} color={colors.textSecondary} />
              </Pressable>
            ) : null}

            {signOutError ? <Text style={styles.signOutError}>{signOutError}</Text> : null}
            <Pressable
              style={({ pressed }) => [styles.signOutButton, pressed && styles.rowPressed]}
              onPress={() => setConfirmingSignOut(true)}
              disabled={signingOut}
              accessibilityRole="button"
            >
              <Text style={styles.signOutText}>{signingOut ? 'Signing out…' : 'Sign out'}</Text>
            </Pressable>
          </>
        ) : (
          <>
            <Text style={styles.name}>You are signed out</Text>
            <Text style={styles.meta}>
              Sign in to keep your history, save samagams, and join Samagam sessions.
            </Text>
            <Pressable
              style={({ pressed }) => [styles.primaryButton, pressed && styles.buttonPressed]}
              onPress={() => navigation.navigate('SignIn')}
              accessibilityRole="button"
            >
              <Text style={styles.primaryButtonText}>Sign in</Text>
            </Pressable>
            <Pressable
              style={({ pressed }) => [styles.outlineButton, pressed && styles.rowPressed]}
              onPress={() => navigation.navigate('SignUp')}
              accessibilityRole="button"
            >
              <Text style={styles.outlineButtonText}>Create account</Text>
            </Pressable>
          </>
        )}
      </ScrollView>
      <ConfirmModal
        visible={confirmingSignOut}
        title="Sign out?"
        message="Your history, saved videos and playlists stay in your account and will be there when you sign back in."
        confirmLabel="Sign out"
        busy={signingOut}
        onConfirm={() => {
          void handleSignOut();
        }}
        onCancel={() => setConfirmingSignOut(false)}
      />
      <StackTabBar navigation={navigation} activeTab="Library" />
    </View>
  );
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  content: { padding: spacing.lg },
  // SW v108 (TV): centred page column on wide screens — see
  // SettingsScreen. Only applied >=1024.
  contentWide: { width: '100%', maxWidth: 860, alignSelf: 'center' },
  profileBlock: { alignItems: 'center', paddingVertical: spacing.lg },
  avatarWrap: { marginBottom: spacing.md },
  name: { fontSize: 20, fontWeight: '700', color: colors.text, textAlign: 'center' },
  meta: {
    ...typography.body,
    color: colors.textSecondary,
    textAlign: 'center',
    marginTop: spacing.xs,
  },
  roleChip: {
    backgroundColor: colors.surfaceVariant,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.md,
    paddingVertical: 4,
    marginTop: spacing.sm,
  },
  roleText: { fontSize: 13, fontWeight: '600', color: colors.text },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.lg,
    paddingVertical: spacing.lg,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  rowText: { flex: 1, fontSize: 16, color: colors.text },
  rowPressed: { backgroundColor: colors.surfaceVariant },
  buttonPressed: { opacity: 0.85 },
  skelAvatar: { width: 72, height: 72, borderRadius: 36, backgroundColor: colors.surfaceVariant },
  skelLine: { backgroundColor: colors.surfaceVariant, borderRadius: 4, alignSelf: 'center' },
  signOutButton: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.pill,
    paddingVertical: 13,
    alignItems: 'center',
    marginTop: spacing.xxl,
  },
  signOutText: { fontSize: 15, fontWeight: '600', color: colors.text },
  signOutError: { fontSize: 13, color: colors.danger, textAlign: 'center', marginTop: spacing.xl },
  primaryButton: {
    backgroundColor: colors.subscribeBackground,
    borderRadius: radii.pill,
    paddingVertical: 14,
    alignItems: 'center',
    marginTop: spacing.xl,
  },
  primaryButtonText: { fontSize: 16, fontWeight: '600', color: colors.subscribeText },
  outlineButton: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radii.pill,
    paddingVertical: 14,
    alignItems: 'center',
    marginTop: spacing.md,
  },
  outlineButtonText: { fontSize: 16, fontWeight: '600', color: colors.text },
});
