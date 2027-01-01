import test from "node:test";
import assert from "node:assert/strict";
import { romanize } from "../.test-build/romanize.mjs";

test("Korean, Russian and kana lines read in Latin letters", () => {
  assert.equal(romanize("사랑해"), "saranghae");
  assert.equal(romanize("너를 사랑해"), "neoreul saranghae");
  assert.equal(romanize("Привет, мир"), "Privet, mir");
  assert.equal(romanize("さくら"), "sakura");
  assert.equal(romanize("トーキョー"), "tookyoo");
  assert.equal(romanize("ちょっと"), "chotto");
});

test("Indian scripts read the way people type lyrics", () => {
  assert.equal(romanize("मेरा दिल"), "mera dil");
  assert.equal(romanize("संगीत"), "sangeet");
  assert.equal(romanize("ప్రేమ"), "prema", "Telugu keeps the final a");
  assert.equal(romanize("நான்"), "naan");
  assert.equal(romanize("ज़िंदगी"), "zindagee");
});

test("Latin lines and kanji are left alone", () => {
  assert.equal(romanize("Hello world"), null);
  assert.equal(romanize("東京の夜"), null, "kanji needs a dictionary");
});

test("Indic precomposed nukta, ZWJ/ZWNJ, and South Indian anusvara read accurately", () => {
  assert.equal(romanize("\u095e\u093f\u0930"), "fir", "precomposed Devanagari fa (0x095E) is never dropped");
  assert.equal(romanize("మనం"), "manam", "word-final Telugu anusvara reads as m");
  assert.equal(romanize("ప్రే\u200dమ"), "prema", "ZWJ inside Indic word does not corrupt akshara count");
});

test("Korean phonological assimilation and standalone Jamo read naturally", () => {
  assert.equal(romanize("합니다"), "hamnida");
  assert.equal(romanize("없는"), "eomneun");
  assert.equal(romanize("있는"), "inneun");
  assert.equal(romanize("같이"), "gachi");
  assert.equal(romanize("좋아"), "joa");
  assert.equal(romanize("ㅋㅋㅋ"), "kkk");
});
