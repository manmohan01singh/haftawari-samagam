/**
 * Row types mirroring supabase/migrations/0001_init.sql exactly.
 * Keep these in sync with the SQL schema by hand until generated types
 * (`supabase gen types typescript`) are wired up in a later phase.
 */

export type UserRole = 'member' | 'admin';

export type PublishState = 'draft' | 'published' | 'unpublished';

/** Session status — the ONLY labels a session may carry in the UI. */
export type SessionStatus = 'upcoming' | 'now_playing' | 'completed' | 'cancelled';

export type ParticipantState = 'joined' | 'left';

export interface Profile {
  id: string; // auth.users id
  display_name: string | null;
  /**
   * Real profile photo URL (migration 0004) — e.g. the Google avatar
   * synced from auth user metadata. Optional in the type because rows
   * fetched before 0004 is applied have no such key at runtime; the
   * app merges the metadata avatar in that case (see AuthContext).
   */
  avatar_url?: string | null;
  /**
   * Built-in avatar pick (migration 0009): the registry id from
   * src/config/avatars.ts, or null for no pick. Deliberately separate
   * from avatar_url — the pick must never overwrite the member's real
   * photo. Optional in the type because rows fetched before 0009 is
   * applied have no such key at runtime; the avatar sync treats a
   * missing key as "server sync unavailable" and the device-local
   * store stands alone, exactly as it did before 0009.
   */
  avatar_id?: string | null;
  role: UserRole;
  created_at: string;
  updated_at: string;
}

export interface Category {
  id: string;
  slug: string; // e.g. 'haftawari', 'amritvela', 'evening-kirtan'
  name: string;
  sort_order: number;
  created_at: string;
}

/** Where a video's media actually lives (migration 0005). */
export type VideoSource = 'youtube' | 'hosted';

export interface Video {
  id: string;
  /**
   * YouTube id for source='youtube' rows. NULL for hosted rows
   * (migration 0005 made the column nullable) — never invent one.
   * Optional because rows fetched before 0005 is applied have no
   * `source` key at runtime; treat a missing source as 'youtube'.
   */
  youtube_video_id: string | null;
  source?: VideoSource;
  title: string;
  description: string | null;
  category_id: string | null;
  thumbnail_url: string | null;
  /**
   * SW v146 (migration 0021): the TEMPORARY high-quality copy of a
   * custom thumbnail — a presigned R2 GET URL (1280×720 q0.85) minted
   * for 3 days at thumbnail-save time, plus its expiry. Optional:
   * rows fetched before 0021 is applied simply lack the keys, and
   * every surface then behaves exactly as before (base64 only).
   */
  thumbnail_hq_url?: string | null;
  thumbnail_hq_expires_at?: string | null;
  duration_seconds: number | null;
  /** The YouTube channel this recording originally came from
   *  (Part 5 columns; optional — rows fetched before they were
   *  added simply lack the keys). A session runs under this
   *  channel unless the admin picked another (user, 29 Nov 2026). */
  channel_id?: string | null;
  channel_title?: string | null;
  publish_state: PublishState;
  is_featured: boolean;
  published_at: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export type HostedAssetStatus = 'uploaded' | 'processing' | 'ready' | 'failed';

/**
 * The R2 media behind one hosted video (migration 0005). Object keys
 * are storage identifiers, NEVER playback URLs — playback uses
 * short-lived signed URLs minted by the r2-playback Edge Function.
 */
export interface HostedAsset {
  id: string;
  video_id: string;
  r2_object_key: string;
  hls_master_key: string | null;
  original_filename: string | null;
  content_type: string | null;
  size_bytes: number | null;
  /** Whole-file SHA-256 from the upload pre-pass (migration 0014).
   *  Client-claimed until verified; null for older uploads and
   *  whenever the column write has not landed yet. */
  sha256: string | null;
  duration_seconds: number | null;
  status: HostedAssetStatus;
  publish_at: string | null;
  expires_at: string | null;
  replacement_of: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * Recorded permission from the rights holder (migration 0005).
 * Admin-only table in the database (RLS grants members nothing);
 * a hosted video cannot be published without one of these rows —
 * the publish gate is a database trigger, not a UI convention.
 */
export interface ContentAuthorization {
  id: string;
  video_id: string;
  rights_holder: string;
  permission_note: string;
  permission_reference: string | null;
  permission_date: string; // date (YYYY-MM-DD)
  recorded_by: string | null;
  created_at: string;
}

export interface Playlist {
  id: string;
  title: string;
  description: string | null;
  is_public: boolean;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface PlaylistItem {
  playlist_id: string;
  video_id: string;
  position: number;
  added_at: string;
}

export interface SamagamSession {
  id: string;
  video_id: string;
  title: string | null;
  /** The channel this session is presented under: the admin's
   *  pick in the create flow, defaulting to the recording's
   *  original channel (Part 5 columns; optional for older rows). */
  channel_id?: string | null;
  channel_title?: string | null;
  scheduled_start_at: string; // ISO 8601 timestamptz
  scheduled_end_at: string | null;
  status: SessionStatus;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  /**
   * Recurrence link (migration 0013): the session_templates row this
   * session was materialised from, and the occurrence's local date in
   * the template's timezone. Optional because rows fetched before
   * 0013 is applied have no such keys at runtime; null for manual
   * one-off sessions.
   */
  template_id?: string | null;
  occurrence_date?: string | null;
  /**
   * Admin live control (migration 0015, hosted sessions only):
   * `paused_at` non-null ⇔ the broadcast is held at the frozen
   * offset; `accumulated_pause_seconds` totals all closed pauses;
   * `seek_offset_seconds` is the cumulative admin seek shift.
   * Optional because rows fetched before 0015 is applied have no
   * such keys at runtime — treat a missing key as null / 0.
   */
  paused_at?: string | null;
  accumulated_pause_seconds?: number;
  seek_offset_seconds?: number;
}

/**
 * A recurring-broadcast definition (migration 0013): the materialiser
 * turns each active template into one `sessions` row per occurrence
 * date. Admin-only table — sangat members never read these; they read
 * the materialised sessions.
 */
export interface SessionTemplate {
  id: string;
  video_id: string;
  /** Null → materialised sessions take the video's title. */
  title: string | null;
  /** Wall-clock start time in `timezone`, 'HH:MM:SS' as stored. */
  local_time: string;
  /** IANA timezone name; 'Asia/Kolkata' unless the admin changes it. */
  timezone: string;
  /**
   * Postgres dow numbering (0 = Sunday … 6 = Saturday).
   * Null or empty = every day.
   */
  weekdays: number[] | null;
  /** Fallback window when the video's duration is unknown. */
  window_minutes: number | null;
  active: boolean;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface SessionParticipant {
  session_id: string;
  user_id: string;
  state: ParticipantState;
  joined_at: string;
  last_seen_at: string;
}

export interface ChatMessage {
  id: string;
  session_id: string;
  user_id: string;
  body: string;
  is_removed: boolean;
  created_at: string;
}

/**
 * A real member comment on a recorded video
 * (supabase/migrations/0005_video_comments.sql). Keyed by
 * youtube_video_id — the identifier every watch resolves to —
 * because most watches are API-only videos with no catalogue row;
 * video_id carries the catalogue row id when one exists.
 */
export interface VideoComment {
  id: string;
  youtube_video_id: string;
  video_id: string | null;
  user_id: string;
  body: string;
  is_removed: boolean;
  created_at: string;
}

/** A real member like on a recorded video (migration 0005). */
export interface VideoLike {
  youtube_video_id: string;
  video_id: string | null;
  user_id: string;
  created_at: string;
}

export interface WatchHistoryEntry {
  user_id: string;
  video_id: string;
  last_position_seconds: number;
  watched_at: string;
  /** Real channel title captured at watch time (migration 0007).
   *  Optional: rows written before the migration have none, and
   *  the column itself is absent until 0007 is applied. */
  channel_title?: string | null;
}

export interface SavedVideo {
  user_id: string;
  video_id: string;
  saved_at: string;
}

/**
 * A YouTube channel the admin has chosen for the app
 * (supabase/migrations/0003_channels.sql). Title/avatar are an API
 * snapshot taken when the channel was added/refreshed; live state is
 * NEVER stored here — it always comes from the YouTube API at read time.
 */
export interface ChannelRecord {
  id: string;
  youtube_channel_id: string; // UC… id
  handle: string | null; // e.g. '@amritvelatrust'
  title: string;
  avatar_url: string | null;
  /** Extra typed name forms for search matching only; never displayed. */
  aliases: string[];
  is_active: boolean;
  sort_order: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface AuditLog {
  id: string;
  actor_id: string | null;
  action: string;
  entity_type: string | null;
  entity_id: string | null;
  details: Record<string, unknown> | null;
  created_at: string;
}
