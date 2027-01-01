/**
 * The light on Ritmo's song lists: made of the cover of the row under the pointer, blurred and
 * stretched across it, it glides from row to row; the playing song keeps a softer one of its own.
 * Moved by hand rather than through state, so a long list doesn't re-render for every row the
 * pointer crosses (only the light itself draws again, for a new cover). Motion: index.css
 * (.tl-light, .tl-playing, .tl-row). The paint is CoverLight: light added to what's under it (lib/
 * ditherGlow), where a CSS blur stepped one shade at a time.
 */
import { useEffect, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { upgradeArtwork } from "../lib/artwork";
import { DitherGlow } from "./DitherGlow";

/**
 * A cover blurred (30px) and stretched across a row, a card or a menu's top, as light added to what's
 * under it. Its box (`className`, .cover-light by default) overhangs the row, which clips it.
 */
export function CoverLight({
  thumb,
  className = "cover-light",
  saturate = 1.7,
  strength = 0.4,
  fade,
  active,
  clip = true,
}: {
  thumb: string;
  /** how strong, drawn in (an opacity over it would shrink the dither below a shade) */
  strength?: number;
  className?: string;
  saturate?: number;
  /** alpha down its box: [y 0..1, alpha] stops */
  fade?: ReadonlyArray<readonly [number, number]>;
  active?: boolean;
  /** clipped by the element it's in (a row); the menu's top light spills past its own */
  clip?: boolean;
}) {
  return <DitherGlow className={className} clip={clip ? "parent" : undefined} active={active} spec={{ src: upgradeArtwork(thumb), blur: 30, saturate, fit: "fill", fade, opacity: strength, add: true }} />;
}

/** The playing row's own light, inside that row (a .tl-row). */
export function PlayingLight({ thumb }: { thumb?: string | null }) {
  return thumb ? (
    <span aria-hidden className="tl-playing">
      {/* Drawn at its brightest; its breathing dims it (index.css). */}
      <CoverLight thumb={thumb} strength={0.34} />
    </span>
  ) : null;
}

/**
 * A card's own light, the same paint under its content while it's hovered (the card is a relative,
 * isolated .group). Drawn the first time the card is hovered or focused, not for every card up front.
 */
export function HoverLight({ thumb }: { thumb?: string | null }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [woken, setWoken] = useState(false);
  useEffect(() => {
    const card = ref.current?.parentElement;
    if (!card || woken) return;
    const wake = (): void => setWoken(true);
    card.addEventListener("pointerenter", wake);
    card.addEventListener("focusin", wake);
    return () => {
      card.removeEventListener("pointerenter", wake);
      card.removeEventListener("focusin", wake);
    };
  }, [woken]);
  return thumb ? (
    <span ref={ref} aria-hidden className="tl-hover">
      <CoverLight thumb={thumb} active={woken} />
    </span>
  ) : null;
}

/** A moving light's paint: coalesces rapid sweeps so fast hovering across rows never queues WebGL blur storms. */
export function MovingLightPaint({ bind }: { bind: MutableRefObject<(thumb: string, instant?: boolean) => void> }) {
  const [thumb, setThumb] = useState<string | null>(null);
  const currentRef = useRef<string | null>(null);
  const activeRef = useRef(false);
  const timerRef = useRef<number>(0);

  useEffect(() => {
    return () => {
      if (timerRef.current) window.clearTimeout(timerRef.current);
    };
  }, []);

  bind.current = (next: string, instant = false) => {
    if (timerRef.current) {
      window.clearTimeout(timerRef.current);
      timerRef.current = 0;
    }
    if (!next) {
      activeRef.current = false;
      return;
    }
    if (next === currentRef.current) {
      activeRef.current = true;
      return;
    }
    // First entry (or re-entry after leaving the list) paints immediately so the
    // previous row's color never flashes on a freshly entered row. Rapid row-to-row
    // sweeps coalesce briefly (24ms) to avoid queueing overlapping WebGL2 blur renders.
    if (instant || !activeRef.current || !currentRef.current) {
      activeRef.current = true;
      currentRef.current = next;
      setThumb(next);
      return;
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = 0;
      activeRef.current = true;
      currentRef.current = next;
      setThumb(next);
    }, 24);
  };

  return thumb ? <CoverLight thumb={thumb} /> : null;
}

/**
 * A list's moving light. `light` goes in a relative container that also holds the rows; each row's
 * mouseenter calls `hover`, the container's mouseleave calls `leave`. Also re-syncs cleanly when
 * the user scrolls the list underneath a stationary pointer so the light never trails or disappears.
 */
export function useRowLight(): {
  light: ReactNode;
  hover: (row: HTMLElement, thumb: string | null | undefined) => void;
  leave: () => void;
} {
  const ref = useRef<HTMLSpanElement | null>(null);
  const paint = useRef<(thumb: string, instant?: boolean) => void>(() => {});
  const lastHeight = useRef(0);
  const pointer = useRef<{ x: number; y: number; inside: boolean }>({ x: 0, y: 0, inside: false });
  const detachRef = useRef<(() => void) | null>(null);

  const placeOn = (row: HTMLElement, thumb: string | null | undefined, snap: boolean): void => {
    const el = ref.current;
    const box = el?.parentElement?.getBoundingClientRect();
    if (!el || !box) return;
    const r = row.getBoundingClientRect();
    const top = Math.round(r.top - box.top);
    const height = Math.round(r.height);
    const apply = (): void => {
      el.style.transform = `translate3d(0, ${top}px, 0)`;
      if (height > 0 && height !== lastHeight.current) {
        lastHeight.current = height;
        el.style.height = `${height}px`;
      }
    };
    const wasOn = el.classList.contains("is-on");
    if (wasOn && !snap) {
      apply();
    } else {
      el.style.transition = "none";
      apply();
      void el.offsetHeight;
      el.style.transition = "";
    }
    if (thumb) paint.current(thumb, !wasOn || snap);
    el.classList.toggle("is-on", !!thumb);
  };

  const leave = (): void => {
    pointer.current.inside = false;
    detachRef.current?.();
    detachRef.current = null;
    paint.current("");
    ref.current?.classList.remove("is-on");
  };

  // Attach global pointer/scroll tracking only while the pointer is actively over this list,
  // avoiding idle window listeners across mounted views when not hovering.
  const ensureTracking = (): void => {
    if (detachRef.current) return;
    let scrollFrame = 0;
    const onPointerMove = (e: PointerEvent): void => {
      pointer.current.x = e.clientX;
      pointer.current.y = e.clientY;
    };
    const syncUnderPointer = (): void => {
      scrollFrame = 0;
      const el = ref.current;
      const container = el?.parentElement;
      if (!el || !container || !pointer.current.inside) return;
      const hit = document.elementFromPoint(pointer.current.x, pointer.current.y);
      const row = hit?.closest<HTMLElement>(".tl-row") ?? null;
      if (row && container.contains(row)) {
        placeOn(row, row.dataset.rowThumb || "", true);
      } else {
        leave();
      }
    };
    const onScroll = (): void => {
      if (!pointer.current.inside || scrollFrame) return;
      scrollFrame = requestAnimationFrame(syncUnderPointer);
    };
    window.addEventListener("pointermove", onPointerMove, { passive: true });
    window.addEventListener("scroll", onScroll, { capture: true, passive: true });
    detachRef.current = () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("scroll", onScroll, { capture: true });
      if (scrollFrame) cancelAnimationFrame(scrollFrame);
    };
  };

  const hover = (row: HTMLElement, thumb: string | null | undefined): void => {
    pointer.current.inside = true;
    ensureTracking();
    placeOn(row, thumb, false);
  };

  useEffect(() => {
    return () => {
      detachRef.current?.();
      detachRef.current = null;
    };
  }, []);

  return {
    light: (
      <span ref={ref} aria-hidden className="tl-light">
        <MovingLightPaint bind={paint} />
      </span>
    ),
    hover,
    leave,
  };
}
