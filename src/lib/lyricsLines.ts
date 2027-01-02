import type { SyncedLyricLine } from "../types";

/**
 * The synced lines worth showing. Providers attach backing-vocal / credit
 * lines wrapped in parentheses (or stamped 0:00) at the head of the song —
 * they render as phantom lyrics before the first real line, so they're
 * dropped there; later in the song a "(…)" line is a real lyric. A line that
 * is only a [label] ("[Chorus]") is a section heading and goes anywhere.
 * Instrumental gap markers always stay.
 */
const HEAD_CREDIT = /^(?:(?:lyrics|words|music|composed|written|produced|arranged|vocals?|singer|artist|instrumental|pure music)\b|[^:：]{1,24}[:：])|\bcredits?\b/i;

export function visibleLyricLines(synced: SyncedLyricLine[]): SyncedLyricLine[] {
  const hasTimed = synced.some((l) => !l.gap && l.time > 0 && !!l.text.trim());
  const first = hasTimed
    ? synced.findIndex((l) => {
        if (l.gap) return false;
        const t = l.text.trim();
        if (!t || /^[[(]/.test(t)) return false;
        if (l.time <= 0 && HEAD_CREDIT.test(t)) return false;
        return true;
      })
    : -1;
  const head = first < 0 ? synced.length : first;
  return synced.filter((l, i) => l.gap || (!!l.text && i >= head && !/^\[[^\]]*\]$/.test(l.text.trim())));
}
