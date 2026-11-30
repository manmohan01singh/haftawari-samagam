import React, { useEffect, useMemo, useState } from 'react';
import {
  Animated,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { Image } from 'expo-image';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { nativeApp, radii, spacing, useTheme, type ThemeColors } from '../../theme';
import {
  ADMIN_ONLY_AVATAR_ID,
  avatarById,
  avatarsForGender,
  type AvatarGender,
  type BuiltInAvatar,
} from '../../config/avatars';
import { useAvatarStore } from '../../features/avatar/avatarStore';
import { useAuth } from '../../features/auth';

interface AvatarPickerSheetProps {
  visible: boolean;
  onClose: () => void;
}

const GENDERS: { value: AvatarGender; label: string }[] = [
  { value: 'female', label: 'Female' },
  { value: 'male', label: 'Male' },
];

/**
 * The avatar picker (user order, 29 Nov 2026): Snapchat-style —
 * a bottom sheet with a Female / Male slider, a horizontally
 * swipeable row of the built-in avatars for that side (each with
 * its name under it), and a tap to choose. The choice is stored on
 * the device (useAvatarStore) and takes effect everywhere the
 * user's own avatar is shown the moment the sheet closes.
 *
 * Only the avatars in src/config/avatars.ts exist here — every
 * one of them hand-picked or sent by the user himself. The pick
 * also syncs to the member's profile row (profiles.avatar_id,
 * migration 0009) so OTHER members see it beside the member's
 * comments and chat messages — it never overwrites the member's
 * real photo (avatar_url), which stays exactly as it was.
 */
export function AvatarPickerSheet({ visible, onClose }: AvatarPickerSheetProps) {
  const insets = useSafeAreaInsets();
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const avatarId = useAvatarStore((s) => s.avatarId);
  const setAvatarId = useAvatarStore((s) => s.setAvatarId);
  const { isAdmin } = useAuth();
  const selected = avatarById(avatarId);

  const [gender, setGender] = useState<AvatarGender>('female');
  const [segmentWidth, setSegmentWidth] = useState(0);
  // Held in state, not a ref: this repo's hooks lint (correctly)
  // bars ref reads during render, and the animated value is read
  // during render for the interpolation below.
  const [slide] = useState(() => new Animated.Value(0));

  // Open on the side of the current pick (a man who picked the
  // male avatar lands on Male), Female on a fresh start. State is
  // adjusted during render on the open transition — React's
  // documented pattern for "reset when a prop changes", and the
  // only shape this repo's set-state-in-effect rule accepts.
  const [wasVisible, setWasVisible] = useState(visible);
  if (visible !== wasVisible) {
    setWasVisible(visible);
    if (visible) setGender(avatarById(avatarId)?.gender ?? 'female');
  }

  // The slider thumb glides to the active side — a spring, not a
  // jump, so switching sides feels like the native segmented
  // controls the user compared this to.
  useEffect(() => {
    Animated.spring(slide, {
      toValue: gender === 'female' ? 0 : 1,
      friction: 9,
      tension: 90,
      useNativeDriver: true,
    }).start();
  }, [gender, slide]);

  const thumbTranslate = slide.interpolate({
    inputRange: [0, 1],
    outputRange: [0, Math.max(0, segmentWidth / 2)],
  });

  const choose = (avatar: BuiltInAvatar) => {
    setAvatarId(avatar.id);
    onClose();
  };

  const clear = () => {
    setAvatarId(null);
    onClose();
  };

  // Admin-exclusive avatar (user order, 30 Nov 2026): the admin's
  // own pick is never offered to anyone else — it is filtered out
  // of the grid for every non-admin viewer. The admin's own sheet
  // lists it like any other avatar.
  const options = avatarsForGender(gender).filter(
    (avatar) => isAdmin || avatar.id !== ADMIN_ONLY_AVATAR_ID,
  );

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <Pressable
          style={styles.backdropFill}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel="Close avatar picker"
        />
        {/* Bottom padding clears the gesture bar (deepest-audit
            fix): a flat spacing.xl crowded the home indicator. */}
        <View style={[styles.sheet, { paddingBottom: spacing.xl + insets.bottom }]}>
          <View style={styles.handle} />
          <Text style={styles.heading}>Choose your avatar</Text>
          <Text style={styles.subline}>
            It shows on your profile, and beside your comments and chat messages — everyone
            sees it, in place of your photo or initial.
          </Text>

          {/* Gender slider */}
          <View
            style={styles.segmentTrack}
            onLayout={(e) => setSegmentWidth(e.nativeEvent.layout.width)}
          >
            {segmentWidth > 0 ? (
              <Animated.View
                style={[
                  styles.segmentThumb,
                  { width: segmentWidth / 2 - 4, transform: [{ translateX: thumbTranslate }] },
                ]}
              />
            ) : null}
            {GENDERS.map((option) => {
              const active = option.value === gender;
              return (
                <Pressable
                  key={option.value}
                  style={styles.segment}
                  onPress={() => setGender(option.value)}
                  accessibilityRole="radio"
                  accessibilityState={{ selected: active }}
                  accessibilityLabel={option.label}
                >
                  <Text style={[styles.segmentText, active && styles.segmentTextActive]}>
                    {option.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {/* Swipeable avatar row for the chosen side */}
          <ScrollView
            key={gender}
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.rowContent}
          >
            {options.map((avatar) => {
              const isSelected = avatar.id === avatarId;
              return (
                <Pressable
                  key={avatar.id}
                  style={({ pressed }) => [styles.card, pressed && styles.cardPressed]}
                  onPress={() => choose(avatar)}
                  accessibilityRole="button"
                  accessibilityState={{ selected: isSelected }}
                  accessibilityLabel={`Choose avatar ${avatar.name}`}
                >
                  <View style={[styles.disc, isSelected && styles.discSelected]}>
                    <Image
                      source={avatar.image}
                      style={styles.discImage}
                      contentFit="cover"
                      contentPosition="top"
                    />
                    {isSelected ? (
                      <View style={styles.checkBadge}>
                        <MaterialIcons name="check" size={14} color={colors.subscribeText} />
                      </View>
                    ) : null}
                  </View>
                  <Text
                    style={[styles.avatarName, isSelected && styles.avatarNameSelected]}
                    numberOfLines={2}
                  >
                    {avatar.name}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>

          {selected ? (
            <Pressable
              style={({ pressed }) => [styles.clearRow, pressed && styles.cardPressed]}
              onPress={clear}
              accessibilityRole="button"
              accessibilityLabel="Remove avatar and use my photo or initial instead"
            >
              <MaterialIcons name="person-outline" size={20} color={colors.textSecondary} />
              <Text style={styles.clearText}>Use my photo or initial instead</Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    </Modal>
  );
}

const createStyles = (colors: ThemeColors) => StyleSheet.create({
  backdrop: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.45)' },
  backdropFill: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 },
  sheet: {
    backgroundColor: colors.background,
    borderTopLeftRadius: nativeApp.watchSheet.topRadius,
    borderTopRightRadius: nativeApp.watchSheet.topRadius,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
    paddingBottom: spacing.xl,
    // Wide screens (SW v108, TV): cap and centre the sheet — see
    // CardActionSheet. Never binds at phone widths.
    width: '100%',
    maxWidth: 560,
    alignSelf: 'center',
  },
  handle: {
    alignSelf: 'center',
    width: nativeApp.watchSheet.dragHandleWidth,
    height: nativeApp.watchSheet.dragHandleHeight,
    borderRadius: radii.pill,
    backgroundColor: colors.border,
    marginBottom: spacing.md,
  },
  heading: { fontSize: 20, fontWeight: '700', letterSpacing: -0.2, color: colors.text },
  subline: { fontSize: 13, lineHeight: 18, color: colors.textSecondary, marginTop: 4 },
  segmentTrack: {
    flexDirection: 'row',
    backgroundColor: colors.surfaceVariant,
    borderRadius: radii.pill,
    padding: 2,
    marginTop: spacing.lg,
    position: 'relative',
  },
  segmentThumb: {
    position: 'absolute',
    top: 2,
    left: 2,
    bottom: 2,
    borderRadius: radii.pill,
    backgroundColor: colors.background,
    shadowColor: '#000',
    shadowOpacity: 0.12,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 1 },
    elevation: 2,
  },
  // minHeight 44 = tap floor (deepest-audit fix): the sheet's
  // primary control was ≈38px tall.
  segment: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingVertical: 9, minHeight: 44 },
  segmentText: { fontSize: 15, fontWeight: '600', color: colors.textSecondary },
  segmentTextActive: { color: colors.text },
  rowContent: { gap: spacing.lg, paddingTop: spacing.lg, paddingHorizontal: spacing.xs },
  card: { width: 116, alignItems: 'center' },
  cardPressed: { opacity: 0.85 },
  disc: {
    width: 104,
    height: 104,
    borderRadius: 52,
    backgroundColor: colors.surfaceVariant,
    overflow: 'hidden',
    borderWidth: 2.5,
    borderColor: 'transparent',
  },
  discSelected: { borderColor: colors.subscribeBackground },
  discImage: { width: '100%', height: '100%' },
  checkBadge: {
    position: 'absolute',
    right: 6,
    bottom: 6,
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: colors.subscribeBackground,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarName: {
    fontSize: 14,
    fontWeight: '500',
    color: colors.textSecondary,
    textAlign: 'center',
    marginTop: spacing.sm,
    lineHeight: 18,
  },
  avatarNameSelected: { color: colors.text, fontWeight: '700' },
  clearRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    marginTop: spacing.lg,
    paddingVertical: spacing.sm,
    // Tap floor (deepest-audit fix): the only way to undo a pick
    // was a ≈36px row.
    minHeight: 44,
  },
  clearText: { fontSize: 14, fontWeight: '500', color: colors.textSecondary },
});
