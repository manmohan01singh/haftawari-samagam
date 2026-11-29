import type { NavigationProp } from '@react-navigation/native';
import type { MainTabParamList, RootStackParamList } from './types';

/**
 * Back behaviour for root-stack screens (UX fix, navlib stream).
 *
 * `navigation.goBack()` is a silent no-op when the screen is the first
 * entry in the stack — which is exactly what happens on the PWA when a
 * screen is opened from a shared/refreshed URL, or after sign-in
 * replaces the auth screens. Users hit a dead back arrow and felt
 * "stuck". Every in-scope screen therefore goes back through here:
 * pop when there is somewhere to pop to, otherwise land on a sensible
 * main tab (Library for library/auth/account screens, Home for
 * sessions) instead of doing nothing.
 *
 * The fallback is a RESET, never a navigate (seamless-player fix 2,
 * 29 Nov 2026): a deep link parses to a stack holding ONLY the linked
 * screen (proven against the installed getStateFromPath with this
 * app's linking config — /session/:id yields routes: [SessionWatch]),
 * so canGoBack() is false and the old fallback `navigate('MainTabs')`
 * PUSHED the tabs over the current screen. A covered screen is not
 * removed, and `beforeRemove` fires only for routes dropped from the
 * state (installed @react-navigation/core, useOnPreventRemove) — so
 * the leave-cleanups that ride on it never ran: SessionWatch's
 * dock-on-leave (its back controls call this helper bare, relying on
 * beforeRemove → dockSession) never minimized, the playback store
 * stayed in 'full' mode on the Home route, PlaybackHost parked the
 * single player off-screen and its never-hidden-but-playing guard
 * paused it — the viewer landed on Home with no mini bar and the
 * samagam stopped. A reset drops the current route from the state,
 * so beforeRemove fires exactly as a pop would fire it, and the
 * landing tab is the same one the navigate used to reach.
 */
export function goBackOrTab(
  navigation: NavigationProp<RootStackParamList>,
  fallbackTab: keyof MainTabParamList = 'Home',
): void {
  if (navigation.canGoBack()) {
    navigation.goBack();
    return;
  }
  navigation.reset({
    index: 0,
    routes: [{ name: 'MainTabs', params: { screen: fallbackTab } }],
  });
}
