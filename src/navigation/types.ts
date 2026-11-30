import type { NavigatorScreenParams } from '@react-navigation/native';

/**
 * Main bottom-tab routes. There is NO Shorts route: the user decided
 * (26 Nov 2026) the app has no Shorts anywhere — this overrides the
 * Master Prompt §7 and the reference screenshots.
 */
export type MainTabParamList = {
  Home: undefined;
  Shorts: undefined;
  Subscriptions: undefined;
  Library: undefined;
};

/** Admin stack routes (reachable only by admin-role users; RLS enforces data access). */
export type AdminStackParamList = {
  AdminOverview: undefined;
  AdminAddVideo: undefined;
  AdminVideos: undefined;
  AdminHosted: undefined;
  AdminChannels: undefined;
  AdminSessions: undefined;
  AdminCategories: undefined;
  AdminMembers: undefined;
  AdminChatModeration: undefined;
  AdminAuditLogs: undefined;
};

export type RootStackParamList = {
  MainTabs: NavigatorScreenParams<MainTabParamList>;
  /** videoRowId = Supabase `videos` row id; youtubeVideoId = a YouTube id (API-sourced items). */
  Watch: {
    videoRowId?: string;
    youtubeVideoId?: string;
    sessionId?: string;
    /**
     * Deliberate resume position (seconds) for a PLAIN video,
     * passed by History / the Continue Watching rail (SW v114,
     * Exp B(b)): the entry's saved "Left at" place. The host's
     * plain player seeks to it at ready. Sessions never carry
     * it — they resume from sessionProgress.
     */
    startSeconds?: number;
  };
  Search: { q?: string } | undefined;
  SearchResults: { query: string };
  /** Defaults to the official channel when no id is passed. */
  Channel: { channelId?: string; tab?: 'videos' | 'live' | 'about' };
  Playlist: { playlistId: string };
  /** Saved videos screen (library stream). */
  Saved: undefined;
  /** All playlists list screen (library stream). */
  Playlists: undefined;
  /**
   * Samagam sessions list (sessions stream). `filter` is parsed
   * defensively by the screen: the only recognised value is 'live'
   * (the Home "Live" tab), which the screen maps to the real
   * NOW PLAYING status — any other/absent value shows the full list.
   * An unrecognised param must never crash or blank the screen.
   */
  Sessions: { filter?: string } | undefined;
  /** Synchronized Samagam watch screen (sessions stream). */
  SessionWatch: { sessionId: string };
  History: undefined;
  Settings: undefined;
  /** In-app help page (Settings → Help). */
  Help: undefined;
  /** Terms of Use (N6: linked from sign-in/sign-up + Settings). */
  Terms: undefined;
  /** Privacy Policy (N6). */
  Privacy: undefined;
  Account: undefined;
  /** Edit the signed-in user's own display name (profiles row). */
  EditProfile: undefined;
  SignIn: undefined;
  SignUp: undefined;
  /** Set-new-password gate shown after a password-recovery email link. */
  SetNewPassword: undefined;
  Admin: NavigatorScreenParams<AdminStackParamList>;
};
