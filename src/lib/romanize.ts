/**
 * A Latin-letters reading of a lyric line, worked out on this machine — no
 * network, no dictionaries. Covers Korean (Hangul + common phonological
 * assimilation + compatibility Jamo), Cyrillic, Japanese kana and the Indian
 * scripts that share Unicode's ISCII layout (Devanagari, Bengali, Gurmukhi,
 * Gujarati, Odia, Tamil, Telugu, Kannada, Malayalam). The readings are casual,
 * the way people type lyrics, not scholarly transliteration. Lines with
 * Chinese characters (kanji/hanzi) return null here (the backend enriches
 * those with contextual readings when available). Providers' own romanizations
 * always win over this.
 */

/* ------------------------------- Hangul ------------------------------- */

const HANGUL_L = ["g", "kk", "n", "d", "tt", "r", "m", "b", "pp", "s", "ss", "", "j", "jj", "ch", "k", "t", "p", "h"];
const HANGUL_V = ["a", "ae", "ya", "yae", "eo", "e", "yeo", "ye", "o", "wa", "wae", "oe", "yo", "u", "wo", "we", "wi", "yu", "eu", "ui", "i"];
// Final consonants, and how each sounds when the next syllable starts with a vowel.
const HANGUL_T = ["", "k", "k", "k", "n", "n", "n", "t", "l", "k", "m", "l", "l", "l", "p", "l", "m", "p", "p", "t", "t", "ng", "t", "t", "k", "t", "p", "t"];
const HANGUL_T_LINK = ["", "g", "kk", "ks", "n", "nj", "n", "d", "r", "lg", "lm", "lb", "ls", "lt", "lp", "r", "m", "b", "bs", "s", "ss", "ng", "j", "ch", "k", "t", "p", ""];
// Compatibility Jamo occasionally used standalone in modern K-pop lyrics (ㅋㅋ, ㅎㅎ, ㅠㅠ).
const JAMO_COMPAT: Record<string, string> = {
  ㄱ: "k", ㄲ: "kk", ㄴ: "n", ㄷ: "d", ㄸ: "tt", ㄹ: "r", ㅁ: "m", ㅂ: "b", ㅃ: "pp", ㅅ: "s", ㅆ: "ss",
  ㅇ: "ng", ㅈ: "j", ㅉ: "jj", ㅊ: "ch", ㅋ: "k", ㅌ: "t", ㅍ: "p", ㅎ: "h",
  ㅏ: "a", ㅐ: "ae", ㅑ: "ya", ㅓ: "eo", ㅔ: "e", ㅕ: "yeo", ㅗ: "o", ㅛ: "yo", ㅜ: "u", ㅠ: "yu", ㅡ: "eu", ㅣ: "i",
};

function hangul(text: string): string {
  let out = "";
  const chars = [...text];
  let prevFinal = 0;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const cp = ch.codePointAt(0)!;
    const s = cp - 0xac00;
    if (s < 0 || s > 11171) {
      prevFinal = 0;
      out += JAMO_COMPAT[ch] ?? ch;
      continue;
    }
    const l = Math.floor(s / 588);
    const v = Math.floor((s % 588) / 28);
    const t = s % 28;

    // Initial consonant adjusted by previous syllable's final (liquid assimilation ㄴ+ㄹ/ㄹ+ㄴ → ll).
    let init = HANGUL_L[l];
    if (prevFinal === 8 && l === 2) init = "l"; // ㄹ + ㄴ → ll
    else if (prevFinal === 4 && l === 5) init = "l"; // ㄴ + ㄹ → ll
    else if (prevFinal === 25 && l === 11 && v === 20) init = ""; // handled by previous ㅌ → ch

    const next = (chars[i + 1]?.codePointAt(0) ?? 0) - 0xac00;
    const hasNext = next >= 0 && next <= 11171;
    const nextL = hasNext ? Math.floor(next / 588) : -1;
    const nextV = hasNext ? Math.floor((next % 588) / 28) : -1;
    const nextIsVowel = nextL === 11;
    const nextIsNasal = nextL === 2 || nextL === 6; // ㄴ or ㅁ

    let coda = nextIsVowel ? HANGUL_T_LINK[t] : HANGUL_T[t];
    if (hasNext) {
      // Common Korean nasalization & liquid assimilation rules.
      if (nextIsNasal) {
        if (t === 17 || t === 18 || t === 26) coda = "m"; // ㅂ/ㅄ/ㅍ + ㄴ/ㅁ → m (합니다 → hamnida, 없는 → eomneun)
        else if (t === 7 || t === 19 || t === 20 || t === 22 || t === 23 || t === 25) coda = "n"; // ㄷ/ㅅ/ㅆ/ㅈ/ㅊ/ㅌ + ㄴ/ㅁ → n (있는 → inneun)
        else if (t === 1 || t === 2 || t === 24) coda = "ng"; // ㄱ/ㄲ/ㅋ + ㄴ/ㅁ → ng
      } else if (t === 4 && nextL === 5) {
        coda = "l"; // ㄴ + ㄹ → ll
      } else if (t === 25 && nextIsVowel && nextV === 20) {
        coda = "ch"; // ㅌ + 이 → chi (같이 → gachi)
      }
    }

    out += init + HANGUL_V[v] + coda;
    prevFinal = t;
  }
  return out;
}

/* ------------------------------ Cyrillic ------------------------------ */

const CYRILLIC: Record<string, string> = {
  а: "a", б: "b", в: "v", г: "g", ґ: "g", д: "d", е: "e", ё: "yo", є: "ye", ж: "zh", з: "z", и: "i", і: "i",
  ї: "yi", й: "y", к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ў: "w",
  ф: "f", х: "kh", ц: "ts", ч: "ch", ш: "sh", щ: "shch", ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya",
};

function cyrillic(text: string): string {
  let out = "";
  for (const ch of text) {
    const lower = ch.toLowerCase();
    const latin = CYRILLIC[lower];
    if (latin === undefined) out += ch;
    else out += ch !== lower && latin ? latin[0].toUpperCase() + latin.slice(1) : latin;
  }
  return out;
}

/* -------------------------------- Kana -------------------------------- */

const KANA_ROWS: [string, string[]][] = [
  ["", ["a", "i", "u", "e", "o"]],
  ["k", ["ka", "ki", "ku", "ke", "ko"]],
  ["g", ["ga", "gi", "gu", "ge", "go"]],
  ["s", ["sa", "shi", "su", "se", "so"]],
  ["z", ["za", "ji", "zu", "ze", "zo"]],
  ["t", ["ta", "chi", "tsu", "te", "to"]],
  ["d", ["da", "ji", "zu", "de", "do"]],
  ["n", ["na", "ni", "nu", "ne", "no"]],
  ["h", ["ha", "hi", "fu", "he", "ho"]],
  ["b", ["ba", "bi", "bu", "be", "bo"]],
  ["p", ["pa", "pi", "pu", "pe", "po"]],
  ["m", ["ma", "mi", "mu", "me", "mo"]],
  ["r", ["ra", "ri", "ru", "re", "ro"]],
];
const HIRAGANA_ROWS = ["あいうえお", "かきくけこ", "がぎぐげご", "さしすせそ", "ざじずぜぞ", "たちつてと", "だぢづでど", "なにぬねの", "はひふへほ", "ばびぶべぼ", "ぱぴぷぺぽ", "まみむめも", "らりるれろ"];
const KANA = new Map<string, string>();
HIRAGANA_ROWS.forEach((row, r) => [...row].forEach((ch, c) => KANA.set(ch, KANA_ROWS[r][1][c])));
for (const [ch, latin] of [["や", "ya"], ["ゆ", "yu"], ["よ", "yo"], ["わ", "wa"], ["を", "o"], ["ん", "n"], ["ゔ", "vu"],
  ["ぁ", "a"], ["ぃ", "i"], ["ぅ", "u"], ["ぇ", "e"], ["ぉ", "o"]] as const) KANA.set(ch, latin);
const SMALL_Y: Record<string, string> = { ゃ: "a", ゅ: "u", ょ: "o" };
const toHiragana = (ch: string): string => {
  const c = ch.codePointAt(0)!;
  return c >= 0x30a1 && c <= 0x30f6 ? String.fromCodePoint(c - 0x60) : ch;
};

function kana(text: string): string {
  const chars = [...text].map(toHiragana);
  let out = "";
  let doubleNext = false;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === "っ") {
      doubleNext = true;
      continue;
    }
    if (ch === "ー") {
      out += out.match(/[aeiou]$/)?.[0] ?? ""; // long vowel: say it again
      continue;
    }
    let latin = KANA.get(ch);
    if (latin === undefined) {
      out += ch;
      doubleNext = false;
      continue;
    }
    const small = SMALL_Y[chars[i + 1] ?? ""];
    if (small && latin.endsWith("i") && latin.length > 1) {
      // きゃ kya, しゃ sha, ちゃ cha, じゃ ja
      latin = /^(sh|ch|j)i$/.test(latin) ? latin.slice(0, -1) + small : latin.slice(0, -1) + "y" + small;
      i++;
    }
    if (doubleNext) latin = (latin.startsWith("ch") ? "t" : latin[0]) + latin;
    doubleNext = false;
    out += latin;
  }
  return out;
}

/* ------------------------------- Indic -------------------------------- */

// Offsets inside each 128-code-point block, shared across the ISCII-derived scripts.
const INDIC_BLOCKS: [number, string, boolean][] = [
  // start, name, drops the word-final inherent "a" (Hindi-style)
  [0x0900, "deva", true],
  [0x0980, "beng", false],
  [0x0a00, "guru", true],
  [0x0a80, "gujr", true],
  [0x0b00, "orya", false],
  [0x0b80, "taml", false],
  [0x0c00, "telu", false],
  [0x0c80, "knda", false],
  [0x0d00, "mlym", false],
];
const INDIC_VOWELS: Record<number, string> = {
  0x05: "a", 0x06: "aa", 0x07: "i", 0x08: "ee", 0x09: "u", 0x0a: "oo", 0x0b: "ri", 0x0c: "li",
  0x0d: "e", 0x0e: "e", 0x0f: "e", 0x10: "ai", 0x11: "o", 0x12: "o", 0x13: "o", 0x14: "au",
};
const INDIC_CONSONANTS: Record<number, string> = {
  0x15: "k", 0x16: "kh", 0x17: "g", 0x18: "gh", 0x19: "ng",
  0x1a: "ch", 0x1b: "chh", 0x1c: "j", 0x1d: "jh", 0x1e: "ny",
  0x1f: "t", 0x20: "th", 0x21: "d", 0x22: "dh", 0x23: "n",
  0x24: "t", 0x25: "th", 0x26: "d", 0x27: "dh", 0x28: "n", 0x29: "n",
  0x2a: "p", 0x2b: "ph", 0x2c: "b", 0x2d: "bh", 0x2e: "m",
  0x2f: "y", 0x30: "r", 0x31: "r", 0x32: "l", 0x33: "l", 0x34: "zh", 0x35: "v",
  0x36: "sh", 0x37: "sh", 0x38: "s", 0x39: "h",
  // Precomposed nukta consonants (Devanagari क़ ख़ ग़ ज़ ड़ ढ़ फ़ य़, Bengali ড় ঢ় য়, Gurmukhi ਖ਼ ਗ਼ ਜ਼ ड़ ਫ਼)
  0x58: "q", 0x59: "kh", 0x5a: "gh", 0x5b: "z", 0x5c: "r", 0x5d: "rh", 0x5e: "f", 0x5f: "y",
};
const INDIC_SIGNS: Record<number, string> = {
  0x3e: "a", 0x3f: "i", 0x40: "ee", 0x41: "u", 0x42: "oo", 0x43: "ri", 0x44: "ri",
  0x45: "e", 0x46: "e", 0x47: "e", 0x48: "ai", 0x49: "o", 0x4a: "o", 0x4b: "o", 0x4c: "au",
  0x55: "", 0x56: "ai", 0x57: "au",
};
const NUKTA_SOUNDS: Record<string, string> = { j: "z", ph: "f", k: "q", d: "r", dh: "rh", g: "gh", kh: "kh" };
const LABIAL_CONSONANTS = new Set([0x2a, 0x2b, 0x2c, 0x2d, 0x2e]);

function indicBlock(cp: number): [number, string, boolean] | null {
  for (const b of INDIC_BLOCKS) if (cp >= b[0] && cp < b[0] + 0x80) return b;
  return null;
}

function indic(text: string): string {
  // Strip zero-width joiners/non-joiners that Indic scripts insert inside ligatures so words stay intact.
  const cps = [...text].map((c) => c.codePointAt(0)!).filter((cp) => cp !== 0x200c && cp !== 0x200d);
  let out = "";
  let akshara = 0; // letters so far in this word (a one-letter word keeps its "a")
  let doubleNext = false; // Gurmukhi addak (0x0A71) doubles the following consonant
  for (let i = 0; i < cps.length; i++) {
    const block = indicBlock(cps[i]);
    if (!block) {
      out += String.fromCodePoint(cps[i]);
      akshara = 0;
      doubleNext = false;
      continue;
    }
    const [start, script, dropsFinalA] = block;
    const off = cps[i] - start;
    const offAt = (j: number): number | null => (j < cps.length && indicBlock(cps[j])?.[0] === start ? cps[j] - start : null);
    if (INDIC_CONSONANTS[off] !== undefined) {
      let c = INDIC_CONSONANTS[off];
      let j = i + 1;
      if (offAt(j) === 0x3c) {
        c = NUKTA_SOUNDS[c] ?? c;
        j++;
      }
      if (doubleNext) {
        c = (c.length > 0 ? c[0] : "") + c;
        doubleNext = false;
      }
      const nxt = offAt(j);
      akshara++;
      if (nxt === 0x4d) {
        out += c; // virama: no vowel
        i = j;
      } else if (nxt !== null && INDIC_SIGNS[nxt] !== undefined) {
        // Long "aa": Hindi lyrics are typed "mera", South Indian ones "naan".
        out += c + (nxt === 0x3e && !dropsFinalA ? "aa" : INDIC_SIGNS[nxt]);
        i = j;
      } else {
        const wordEnds =
          nxt === null ||
          (INDIC_CONSONANTS[nxt] === undefined && INDIC_VOWELS[nxt] === undefined && nxt !== 0x01 && nxt !== 0x02 && nxt !== 0x70);
        out += c + (dropsFinalA && wordEnds && akshara > 1 ? "" : "a");
        i = j - 1;
      }
    } else if (INDIC_VOWELS[off] !== undefined) {
      out += INDIC_VOWELS[off];
      akshara++;
      doubleNext = false;
    } else if (off === 0x01 || off === 0x02 || (script === "guru" && off === 0x70)) {
      // Anusvara / candrabindu / Gurmukhi tippi: in South Indian scripts (Telugu/Kannada/Malayalam/Tamil),
      // word-final or pre-labial anusvara reads as "m" (మనం → manam); elsewhere "n" (संगीत → sangeet).
      const nxt = offAt(i + 1);
      const useM = !dropsFinalA && (nxt === null || LABIAL_CONSONANTS.has(nxt));
      out += useM ? "m" : "n";
    } else if (script === "guru" && off === 0x71) {
      doubleNext = true; // Gurmukhi addak: geminate next consonant
    } else if (off === 0x03) {
      out += "h"; // visarga
    } else if (off === 0x64 || off === 0x65) {
      out += "."; // danda
    } else if (off >= 0x66 && off <= 0x6f) {
      out += String(off - 0x66);
    } else if (off === 0x3d) {
      // Avagraha: silent vowel prolongation marker
    } else {
      // Preserve any unmapped symbol instead of silently deleting it.
      out += String.fromCodePoint(cps[i]);
    }
  }
  return out;
}

/* -------------------------------- entry -------------------------------- */

export const HAS_HAN = /[㐀-䶿一-鿿豈-﫿]/;
const HAS_HANGUL = /[가-힣ㄱ-ㅣ]/;
const HAS_CYRILLIC = /[Ѐ-ӿ]/;
const HAS_KANA = /[ぁ-ヿ]/;
const HAS_INDIC = /[ऀ-ൿ]/;
const HAS_NON_LATIN_SCRIPT = /[㐀-䶿一-鿿豈-﫿가-힣ㄱ-ㅣぁ-ヿЀ-ӿऀ-ൿ\u0590-\u05FF\u0600-\u06FF\u0370-\u03FF\u0E00-\u0E7F]/;

/** True only when the line actually contains characters from a non-Latin script. */
export function needsRomanization(line: string): boolean {
  return HAS_NON_LATIN_SCRIPT.test(line);
}

function normalizeForDiff(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\u0370-\uFFFF]+/g, "");
}

/** The line in Latin letters, or null when it already is, or can't be read without a dictionary. */
export function romanize(line: string): string | null {
  if (!line) return null;
  // Pure Japanese/Chinese lines containing Han/Kanji characters need dictionary/contextual readings
  // (provided by backend enrichHanRomanization); don't emit half-broken Kanji output here.
  // Exception: Korean lines with an occasional Hanja character still romanize the Hangul around it.
  if (HAS_HAN.test(line) && !HAS_HANGUL.test(line)) return null;
  let out = line;
  let changed = false;
  if (HAS_HANGUL.test(out)) [out, changed] = [hangul(out), true];
  if (HAS_KANA.test(out)) [out, changed] = [kana(out), true];
  if (HAS_CYRILLIC.test(out)) [out, changed] = [cyrillic(out), true];
  if (HAS_INDIC.test(out)) [out, changed] = [indic(out), true];
  if (!changed) return null;
  const cleaned = out.replace(/\s+/g, " ").trim();
  if (!cleaned || normalizeForDiff(cleaned) === normalizeForDiff(line)) return null;
  return cleaned;
}

/**
 * Resolve the romanized subtitle to render under a lyric line.
 * Never returns a reading for lines that are already in Latin script (e.g. Italian,
 * English, Spanish) or when the provider's reading merely repeats the original line.
 */
export function resolveRomanization(original: string, providerRoman?: string | null): string | null {
  if (!original || !needsRomanization(original)) return null;
  const candidate = (providerRoman?.trim() || romanize(original))?.trim() ?? "";
  if (!candidate) return null;
  const normOrig = normalizeForDiff(original);
  const normCand = normalizeForDiff(candidate);
  if (!normCand || normOrig === normCand) return null;
  return candidate;
}
