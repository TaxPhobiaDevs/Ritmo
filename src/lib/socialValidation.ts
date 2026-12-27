/**
 * What friends may send each other, checked on the way out and on the way in. Pure and isomorphic
 * (the social service and the renderer both use it). Nothing here may pass what
 * supabase/migrations/0011-friends-and-chat.sql refuses.
 */
import type { SocialAttachment, Track } from "../types";
import { isUuid, ROOM_CODE, roomTrack } from "./roomSync";

export const SOCIAL_EMOJIS = ["❤️", "🔥", "🎵", "😂", "👀", "👍"] as const;
export const MAX_CHAT_BODY = 1000, MAX_SHARED_TRACKS = 500, MAX_SHARE_RECIPIENTS = 10;

/** The server's size limits, in bytes of jsonb text. */
const MAX_TRACK_BYTES = 4096;
const MAX_ATTACHMENT_BYTES = 8192;
const MAX_SNAPSHOT_BYTES = 262_144;

const FRIEND_CODE = /^[A-HJKMNP-Z2-9]{8}$/;
const HANDLE = /^[a-z0-9_]{3,20}$/;
const BROWSE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const THUMB = /^https:\/\/([a-z0-9-]+\.)*(ytimg|googleusercontent|ggpht)\.com(\/[^\s\u0000]*)?$/i;

export function normalizeFriendCode(raw: string): string | null {
  const code = raw.replace(/[\s-]/g, "").toUpperCase();
  return FRIEND_CODE.test(code) ? code : null;
}

export const formatFriendCode = (code: string): string => `${code.slice(0, 4)}-${code.slice(4)}`;

export const normalizeHandle = (raw: string): string => raw.trim().replace(/^@/, "").toLowerCase();

export const handleProblem = (raw: string): string | null =>
  HANDLE.test(normalizeHandle(raw)) ? null : "A name is 3 to 20 letters, numbers or underscores";

export const friendLink = (code: string): string => `ritmo://friend/${code}`;

/** What to look up, out of what was typed, pasted or opened: a friend code or a handle (as @handle). */
export function friendQueryIn(raw: string): string | null {
  const link = /^ritmo:\/\/friend\/([^/?#]+)\/?$/i.exec(raw.trim());
  const query = (link ? link[1] : raw).trim();
  if (!query.startsWith("@")) {
    const code = normalizeFriendCode(query); // the server tries it as a handle too
    if (code || link) return code;
  }
  return handleProblem(query) ? null : `@${normalizeHandle(query)}`;
}

/** Postgres jsonb refuses NUL and half a surrogate pair. */
const wellFormed = (s: string): string => s.replace(/\u0000/g, "").replace(/\p{Surrogate}/gu, "\ufffd");

/** May return "": there is then nothing to send as text. */
export function cleanMessageBody(raw: string): string {
  const body = wellFormed(raw)
    .replace(/\r\n/g, "\n")
    .replace(/\t/g, " ")
    .replace(/[\u0001-\u0009\u000b-\u001f\u007f]/g, "")
    .trim();
  // The cut must not leave the first half of a pair behind.
  return body.slice(0, MAX_CHAT_BODY).replace(/[\ud800-\udbff]$/, "").trim();
}

export const cleanThumb = (raw: unknown): string =>
  typeof raw === "string" && raw.length <= 2000 && wellFormed(raw) === raw && THUMB.test(raw) ? raw : "";

/** Never less than the value's size as Postgres writes jsonb (a space after each ":" and ","). */
const jsonBytes = (v: unknown): number => new TextEncoder().encode(JSON.stringify(v, null, 1)).length;

export const record = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

/** A song of this computer's: never sent, even when it has a YouTube id. */
const isLocal = (id: unknown, localPath: unknown): boolean => (typeof id === "string" && id.startsWith("local:")) || !!localPath;

export function socialTrack(raw: unknown): Track | null {
  const o = record(raw);
  if (!o || isLocal(o.id, o.localPath)) return null;
  const clean = Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === "string" ? wellFormed(v) : v]));
  const base = roomTrack(clean);
  if (!base) return null;
  const { addedBy: _, ...rest } = base;
  const track: Track = { ...rest, thumb: cleanThumb(o.thumb), ...(o.episode === true ? { episode: true } : {}) };
  return jsonBytes(track) <= MAX_TRACK_BYTES ? track : null;
}

export function snapshotTracks(tracks: readonly Track[]): { tracks: Track[]; skippedLocal: number; overLimit: number } {
  const out: Track[] = [];
  let skippedLocal = 0;
  let overLimit = 0;
  let bytes = 2;
  for (const t of tracks) {
    if (isLocal(t.id, t.localPath)) {
      skippedLocal++;
      continue;
    }
    const track = socialTrack(t);
    if (!track) continue;
    const size = jsonBytes(track) + 2;
    // Once one doesn't fit, none after it goes in: the copy keeps the playlist's order, without holes.
    if (overLimit || out.length >= MAX_SHARED_TRACKS || bytes + size > MAX_SNAPSHOT_BYTES) {
      overLimit++;
      continue;
    }
    bytes += size;
    out.push(track);
  }
  return { tracks: out, skippedLocal, overLimit };
}

/** A string of min to max characters, counted as Postgres counts them; null otherwise. */
function text(v: unknown, min: number, max: number): string | null {
  if (typeof v !== "string") return null;
  const s = wellFormed(v);
  const length = [...s].length;
  return length >= min && length <= max ? s : null;
}

const num = (v: unknown, max: number): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= max ? v : null;

const browseId = (v: unknown): string | null => (typeof v === "string" && BROWSE_ID.test(v) ? v : null);

/** A Replay highlight: null when there is none, undefined when it is broken. */
function top<K extends string>(v: unknown, name: K, artist: boolean) {
  if (v === null || v === undefined) return null;
  const o = record(v);
  const title = text(o?.[name], 1, 300);
  const by = artist ? text(o?.artist, 0, 300) : "";
  if (!o || title === null || by === null) return undefined;
  return { [name]: title, ...(artist ? { artist: by } : {}), thumb: cleanThumb(o.thumb) } as Record<K, string> & { artist: string; thumb: string };
}

function build(a: Record<string, unknown>): SocialAttachment | null {
  const id = browseId(a.browseId);
  const title = text(a.title, 1, 300);
  const thumb = cleanThumb(a.thumb);
  switch (a.kind) {
    case "track": {
      const track = socialTrack(a.track);
      return track && { kind: "track", track };
    }
    case "album": {
      const artist = text(a.artist, 0, 300);
      const year = text(a.year, 0, 20);
      if (!id || title === null || artist === null) return null;
      return { kind: "album", browseId: id, title, artist, ...(year !== null ? { year } : {}), thumb };
    }
    case "artist": {
      const name = text(a.name, 1, 300);
      return id && name !== null ? { kind: "artist", browseId: id, name, thumb } : null;
    }
    case "yt_playlist": {
      const subtitle = text(a.subtitle, 0, 300);
      if (!id || title === null) return null;
      return { kind: "yt_playlist", browseId: id, title, ...(subtitle !== null ? { subtitle } : {}), thumb };
    }
    case "podcast": {
      const author = text(a.author, 0, 300);
      return id && title !== null && author !== null ? { kind: "podcast", browseId: id, title, author, thumb } : null;
    }
    case "playlist_snapshot": {
      const name = text(a.name, 1, 100);
      const trackCount = num(a.trackCount, MAX_SHARED_TRACKS);
      const totalDurationSec = num(a.totalDurationSec, MAX_SHARED_TRACKS * 86_400);
      if (!isUuid(a.shareId) || name === null || trackCount === null || totalDurationSec === null || !Array.isArray(a.coverThumbs)) return null;
      const coverThumbs = a.coverThumbs.map(cleanThumb).filter(Boolean).slice(0, 4);
      return { kind: "playlist_snapshot", shareId: a.shareId, name, trackCount, totalDurationSec, coverThumbs };
    }
    case "room_invite": {
      const hostName = text(a.hostName, 1, 300);
      const expiresAtMs = num(a.expiresAtMs, Number.MAX_SAFE_INTEGER);
      const code = typeof a.code === "string" && ROOM_CODE.test(a.code) ? a.code : null;
      if (!isUuid(a.inviteId) || !code || (a.title !== null && title === null) || hostName === null || expiresAtMs === null) return null;
      return { kind: "room_invite", inviteId: a.inviteId, code, title, hostName, track: socialTrack(a.track), expiresAtMs };
    }
    case "replay_snapshot": {
      const periodLabel = text(a.periodLabel, 1, 100);
      const totalMs = num(a.totalMs, 1e15);
      const plays = num(a.plays, 1e9);
      const topTrack = top(a.topTrack, "title", true);
      const topArtist = top(a.topArtist, "name", false);
      const topAlbum = top(a.topAlbum, "name", true);
      if (periodLabel === null || totalMs === null || plays === null) return null;
      if (topTrack === undefined || topArtist === undefined || topAlbum === undefined) return null;
      return { kind: "replay_snapshot", periodLabel, totalMs, plays, topTrack, topArtist, topAlbum };
    }
    default:
      return null;
  }
}

/** The attachment rebuilt field by field, or null. All kinds: only the server refuses a client's room_invite. */
export function parseAttachment(raw: unknown): SocialAttachment | null {
  const a = record(raw);
  const out = a && build(a);
  return out && jsonBytes(out) <= MAX_ATTACHMENT_BYTES ? out : null;
}

export const isUuidText: (raw: unknown) => raw is string = isUuid;
