/**
 * Liked Songs: a wall of the covers of the songs you liked; how many, how long, and who you like most;
 * then the songs, each lit by its own cover as the pointer passes. A song dropped on the page is liked
 * (App's panel drop).
 */
import { Download, FileDown, Heart, ListPlus, MoreHorizontal, Play } from "lucide-react";
import { SpShuffle, SpSmartShuffle } from "../components/SpotifyIcons";
import { CollectionHero, HERO_PLAY } from "../components/CollectionHero";
import { HERO_ROUND } from "../components/PlaylistHero";
import { TrackList } from "../components/TrackList";
import { Btn, EmptyState } from "../components/primitives";
import { collectionFacts } from "../lib/collection";
import { downloadAll } from "../lib/downloads";
import { exportPlaylist } from "../lib/playlistShare";
import { useLibrary } from "../stores/library";
import { usePlayer } from "../stores/player";
import { useUI } from "../stores/ui";
import { playlistDraft, shareItem } from "../lib/trackActions";

export function LikedView() {
  const liked = useLibrary((s) => s.liked);
  const navigate = useUI((s) => s.navigate);
  const playingFrom = usePlayer((s) => s.playingFrom);
  const shuffleActive = usePlayer((s) => s.shuffle);
  const smartShuffleActive = usePlayer((s) => s.smartShuffle);
  const isThisContext = playingFrom === "__liked__";
  const facts = collectionFacts(liked);
  const play = (shuffle: boolean): void => {
    if (!liked.length) return;
    if (shuffle) {
      if (isThisContext) usePlayer.getState().toggleShuffle();
      else usePlayer.getState().playShuffled(liked, "__liked__");
    } else {
      usePlayer.getState().playQueue(liked, 0, "__liked__");
    }
  };

  return (
    <div className="pb-16">
      <CollectionHero
        icon={Heart}
        kind="Liked by you"
        title="Liked Songs"
        covers={liked.map((t) => t.thumb)}
        facts={
          <>
            {[facts.songs, facts.length].filter(Boolean).join(" · ")}
            {facts.topArtist && (
              <>
                {" · Your most liked: "}
                <span className="font-semibold text-white">{facts.topArtist.name}</span>
              </>
            )}
          </>
        }
      >
        <button type="button" className={HERO_PLAY} aria-label="Play Liked Songs" disabled={!liked.length} onClick={() => play(false)}>
          <Play className="w-5 h-5 fill-current" />
          Play
        </button>
        <button
          type="button"
          className={`${HERO_ROUND} ${isThisContext && shuffleActive ? "!text-primary" : ""}`}
          aria-label={isThisContext && smartShuffleActive ? "Smart Shuffle" : "Shuffle"}
          title={isThisContext && smartShuffleActive ? "Smart Shuffle" : isThisContext && shuffleActive ? "Enable Smart Shuffle" : "Shuffle"}
          aria-pressed={isThisContext && shuffleActive}
          disabled={!liked.length}
          onClick={() => play(true)}
        >
          {isThisContext && smartShuffleActive ? <SpSmartShuffle className="w-5 h-5" /> : <SpShuffle className="w-5 h-5" />}
        </button>
        <button
          type="button"
          className={HERO_ROUND}
          aria-label="More options"
          title="More options"
          disabled={!liked.length}
          onClick={(e) =>
            useUI.getState().openContextMenu(e.clientX, e.clientY, [
              {
                label: "Add all to queue",
                icon: ListPlus,
                action: () => {
                  usePlayer.getState().addToQueue(liked);
                  useUI.getState().toast("Liked Songs added to queue");
                },
              },
              { label: "Download all", icon: Download, action: () => downloadAll(liked, "Liked Songs") },
              { label: "Export Liked Songs", icon: FileDown, action: () => void exportPlaylist("Liked Songs", liked) },
              ...shareItem(playlistDraft("Liked Songs", liked)),
            ])
          }
        >
          <MoreHorizontal className="w-5 h-5" />
        </button>
      </CollectionHero>

      <div className="mt-6">
        {liked.length ? (
          <TrackList tracks={liked} from="__liked__" showAlbum />
        ) : (
          <EmptyState
            icon={Heart}
            title="Songs you like will show up here"
            body="Click the heart on any song, in the player, a playlist or search, and it lands here. Its cover joins the wall above."
            action={
              <Btn variant="white" onClick={() => navigate({ name: "search" })}>
                Find something to like
              </Btn>
            }
          />
        )}
      </div>
    </div>
  );
}
