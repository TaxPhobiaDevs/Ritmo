/** What was shared in a message: one card per kind, each handing over to the action the app already has. */
import { useEffect, useState } from "react";
import { MoreHorizontal } from "lucide-react";
import { fmtTotal, plural } from "../../lib/format";
import { trackMenuItems } from "../../lib/trackActions";
import { usePlayer } from "../../stores/player";
import { useUI } from "../../stores/ui";
import type { SocialAttachment } from "../../types";
import { Artwork, Btn, IconBtn } from "../primitives";
import { join } from "./FriendsPanel";
import { SharedPlaylistModal } from "./SharedPlaylistModal";

const BOX = "w-[min(280px,100%)] rounded-xl bg-ink-hi/[0.05] border border-[var(--border-subtle)]";
const ROW = "flex-1 min-w-0 flex items-center gap-3 min-h-[56px] p-2 rounded-xl text-left focus-visible:ring-2 focus-visible:ring-ink-hi/60";

function Info({ thumb, title, sub, round }: { thumb: string; title: string; sub: string; round?: boolean }) {
  return (
    <>
      <Artwork src={thumb} className="w-10 h-10 shrink-0" iconClassName="w-4 h-4" rounded={round ? "rounded-full" : "rounded-lg"} />
      <span className="min-w-0 flex-1">
        <span className="block text-[13px] font-semibold text-ink-hi truncate">{title}</span>
        <span className="block text-[11.5px] text-ink-faint truncate">{sub}</span>
      </span>
    </>
  );
}

function RoomInvite({ a, mine }: { a: Extract<SocialAttachment, { kind: "room_invite" }>; mine: boolean }) {
  const [expired, setExpired] = useState(() => a.expiresAtMs <= Date.now());
  useEffect(() => {
    const left = a.expiresAtMs - Date.now();
    setExpired(left <= 0);
    if (left <= 0) return;
    const timer = window.setTimeout(() => setExpired(true), Math.min(left, 2 ** 31 - 1));
    return () => window.clearTimeout(timer);
  }, [a.expiresAtMs]);
  return (
    <div className={`${BOX} p-2 space-y-2`}>
      <div className="flex items-center gap-3">
        <Info thumb={a.track?.thumb ?? ""} title={a.title ?? "Room invite"} sub={`Hosted by ${a.hostName}`} />
      </div>
      {expired ? (
        <p className="text-[12px] text-ink-faint">Expired</p>
      ) : (
        !mine && (
          <Btn variant="white" className="min-h-[44px] w-full" onClick={() => void join(a.code)}>
            Join
          </Btn>
        )
      )}
    </div>
  );
}

function Snapshot({ a }: { a: Extract<SocialAttachment, { kind: "playlist_snapshot" }> }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`${BOX} p-2 space-y-2`} onContextMenu={open ? (e) => e.stopPropagation() : undefined}>
      <div className="flex items-center gap-3">
        <Info thumb={a.coverThumbs[0] ?? ""} title={a.name} sub={`${plural(a.trackCount, "song", "songs")} · ${fmtTotal(a.totalDurationSec)}`} />
      </div>
      <Btn variant="subtle" className="min-h-[44px] w-full" onClick={() => setOpen(true)}>
        Preview
      </Btn>
      {open && <SharedPlaylistModal shareId={a.shareId} onClose={() => setOpen(false)} />}
    </div>
  );
}

export function ChatAttachmentCard({ attachment: a, mine }: { attachment: SocialAttachment; mine: boolean }) {
  const open = (name: "album" | "artist" | "ytplaylist" | "podcast", param: string, thumb: string, title: string, sub: string) => (
    <div className={`${BOX} flex`}>
      <button type="button" className={ROW} onClick={() => useUI.getState().navigate({ name, param })}>
        <Info thumb={thumb} title={title} sub={sub} round={name === "artist"} />
      </button>
    </div>
  );
  switch (a.kind) {
    case "track":
      return (
        <div className={`${BOX} flex items-center`}>
          <button type="button" className={ROW} onClick={() => usePlayer.getState().playTrack(a.track)}>
            <Info thumb={a.track.thumb} title={a.track.title} sub={a.track.artist} />
          </button>
          <IconBtn
            icon={MoreHorizontal}
            title={`Options for ${a.track.title}`}
            className="w-11 h-11 shrink-0 grid place-items-center"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              useUI.getState().openContextMenu(r.left, r.bottom, trackMenuItems(a.track));
            }}
          />
        </div>
      );
    case "album":
      return open("album", a.browseId, a.thumb, a.title, `Album · ${a.artist}`);
    case "artist":
      return open("artist", a.browseId, a.thumb, a.name, "Artist");
    case "yt_playlist":
      return open("ytplaylist", a.browseId, a.thumb, a.title, a.subtitle || "Playlist");
    case "podcast":
      return open("podcast", a.browseId, a.thumb, a.title, `Podcast · ${a.author}`);
    case "playlist_snapshot":
      return <Snapshot a={a} />;
    case "room_invite":
      return <RoomInvite a={a} mine={mine} />;
    case "replay_snapshot":
      return (
        <div className={`${BOX} p-3 text-[12px] text-ink-dim space-y-1`}>
          <p className="text-[13px] font-semibold text-ink-hi">Replay · {a.periodLabel}</p>
          <p>
            {fmtTotal(a.totalMs / 1000)} listened · {plural(a.plays, "play", "plays")}
          </p>
          {a.topTrack && <p className="truncate">Top song: {a.topTrack.title} by {a.topTrack.artist}</p>}
          {a.topArtist && <p className="truncate">Top artist: {a.topArtist.name}</p>}
          {a.topAlbum && <p className="truncate">Top album: {a.topAlbum.name} by {a.topAlbum.artist}</p>}
        </div>
      );
  }
}
