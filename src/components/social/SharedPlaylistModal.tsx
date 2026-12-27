/** The preview of a playlist somebody sent: its songs, Play all, and Save to library. */
import { useCallback, useEffect, useRef, useState } from "react";
import { requireBridge } from "../../lib/bridge";
import { fmtTime, fmtTotal, plural } from "../../lib/format";
import { useLibrary } from "../../stores/library";
import { usePlayer } from "../../stores/player";
import { useUI } from "../../stores/ui";
import type { SharedPlaylistData } from "../../types";
import { Artwork, Btn, ErrorState, ListSkeleton } from "../primitives";
import { Modal } from "../ui/Modal";

export function SharedPlaylistModal({ shareId, onClose }: { shareId: string; onClose: () => void }) {
  /** undefined while loading, null when it is gone */
  const [data, setData] = useState<SharedPlaylistData | null | undefined>();
  const [failed, setFailed] = useState(false);
  const [saved, setSaved] = useState(false);
  const savedRef = useRef(false);

  const load = useCallback(() => {
    setFailed(false);
    requireBridge().socialGetSharedPlaylist(shareId).then(setData, () => setFailed(true));
  }, [shareId]);
  useEffect(load, [load]);

  const save = (): void => {
    if (!data || savedRef.current) return;
    savedRef.current = true;
    useLibrary.getState().importPlaylist(data.name, data.tracks);
    setSaved(true);
    useUI.getState().toast("Saved to your library");
  };

  return (
    <Modal open onClose={onClose} title={data?.name ?? "Shared playlist"} size="custom" className="w-[min(440px,calc(100vw-32px))]">
      {failed ? (
        <ErrorState title="Couldn't load this playlist" onRetry={load} />
      ) : data === undefined ? (
        <div aria-busy="true" aria-label="Loading playlist">
          <ListSkeleton rows={4} />
        </div>
      ) : data === null ? (
        <p role="status" className="text-[13px] text-ink-dim py-4">
          This playlist is no longer available
        </p>
      ) : (
        <div className="space-y-3">
          <p className="text-[12px] text-ink-faint">
            {plural(data.tracks.length, "song", "songs")} · {fmtTotal(data.totalDurationSec)}
          </p>
          <ul className="max-h-[50vh] overflow-y-auto space-y-1">
            {data.tracks.map((t, i) => (
              <li key={`${t.id}-${i}`} className="flex items-center gap-3 min-h-[44px]">
                <Artwork src={t.thumb} className="w-9 h-9 shrink-0" iconClassName="w-4 h-4" />
                <span className="min-w-0 flex-1">
                  <span className="block text-[13px] text-ink-hi truncate">{t.title}</span>
                  <span className="block text-[11.5px] text-ink-faint truncate">{t.artist}</span>
                </span>
                {t.duration > 0 && <span className="text-[11px] text-ink-faint tabular-nums">{fmtTime(t.duration)}</span>}
              </li>
            ))}
          </ul>
          <div className="flex gap-2">
            <Btn variant="white" className="min-h-[44px] flex-1" onClick={() => usePlayer.getState().playQueue(data.tracks, 0, data.name)}>
              Play all
            </Btn>
            <Btn variant="subtle" className="min-h-[44px] flex-1" disabled={saved} onClick={save}>
              {saved ? "Saved" : "Save to library"}
            </Btn>
          </div>
        </div>
      )}
    </Modal>
  );
}
