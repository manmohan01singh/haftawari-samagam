import { create } from 'zustand';

/**
 * Sign-in greeting trigger (user, 4 Dec 2026, SW v141).
 *
 * A one-shot sequence counter: an explicit, successful sign-in
 * calls requestSignInGreeting(), bumping `seq`.
 * SignInGreetingOverlay (mounted at the app root) watches the
 * sequence and plays the greeting exactly once per bump — it
 * remembers the last sequence it handled, so re-renders,
 * profile loads and token refreshes can never re-fire it.
 *
 * Deliberately NOT persisted: a silent session restore / app
 * reopen must never greet, and a persisted counter could
 * survive into exactly that path. The only callers are the
 * explicit sign-in completions:
 *   - SignInScreen email/password submit (success)
 *   - SignUpScreen submit when a session comes straight back
 *   - GoogleSignInButton native flow (after setSession succeeds)
 *   - AuthContext's web-landing gate: the FIRST session of a
 *     page load whose URL carried auth-callback params (Google
 *     OAuth return / signup-confirmation landing), excluding
 *     recovery landings and failed callbacks.
 */
interface GreetingState {
  seq: number;
  request: () => void;
}

export const useGreetingStore = create<GreetingState>((set) => ({
  seq: 0,
  request: () => set((s) => ({ seq: s.seq + 1 })),
}));

export function requestSignInGreeting(): void {
  useGreetingStore.getState().request();
}
