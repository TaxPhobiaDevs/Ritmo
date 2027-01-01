/**
 * WebKitGTK's <audio> (Linux): a position set before the metadata is in would leave the song stuck, and a
 * song played again after its end would show as loading for ever. Elsewhere the element is left alone.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const { outputFiles } = await build({
  entryPoints: [`${root}src/lib/audio-driver-web.ts`],
  bundle: true,
  format: "esm",
  write: false,
});
const { createWebAudioDeckDriver } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`
);

function deckOn(platform) {
  const made = [];
  globalThis.window = { ritmo: { platform } };
  globalThis.Audio = class extends EventTarget {
    src = "";
    readyState = 0;
    seeks = [];
    time = 0;
    constructor() {
      super();
      made.push(this);
    }
    get currentTime() {
      return this.time;
    }
    set currentTime(t) {
      this.time = t;
      this.seeks.push(t);
    }
    pause() {}
    removeAttribute() {}
    load() {}
    fire(type, time) {
      if (time !== undefined) this.time = time;
      this.dispatchEvent(new Event(type));
    }
  };
  const deck = createWebAudioDeckDriver().decks[0];
  return { deck, el: made[0] };
}

test("on Linux a position set before the metadata waits for it", () => {
  const { deck, el } = deckOn("linux");
  deck.src = "a.opus";
  deck.currentTime = 42;
  assert.deepEqual(el.seeks, []);
  assert.equal(deck.currentTime, 42, "the player already shows where it will resume");
  el.readyState = 1;
  el.fire("loadedmetadata");
  assert.deepEqual(el.seeks, [42]);
  deck.currentTime = 7;
  assert.deepEqual(el.seeks, [42, 7]);
});

test("a held position isn't carried to another song", () => {
  const { deck, el } = deckOn("linux");
  deck.src = "a.opus";
  deck.currentTime = 42;
  deck.src = "b.opus";
  assert.equal(deck.currentTime, 0);
  el.fire("loadedmetadata");
  assert.deepEqual(el.seeks, []);
});

test("on Linux a song that plays on after 'waiting' stops showing as loading", () => {
  const { deck, el } = deckOn("linux");
  let ready = 0;
  deck.on("canplay", () => ready++);
  el.fire("waiting", 0);
  el.fire("timeupdate", 0.1);
  assert.equal(ready, 0, "a real wait, where the clock stands still, stays one");
  el.fire("timeupdate", 0.4);
  el.fire("timeupdate", 0.7);
  assert.equal(ready, 1);
});

test("a seek during a wait doesn't count as playing on", () => {
  const { deck, el } = deckOn("linux");
  let ready = 0;
  deck.on("canplay", () => ready++);
  el.fire("waiting", 5);
  el.fire("seeking", 60);
  el.fire("timeupdate", 60);
  assert.equal(ready, 0);
});

test("on Windows the element gets the position at once and no extra events", () => {
  const { deck, el } = deckOn("win32");
  let ready = 0;
  deck.on("canplay", () => ready++);
  deck.currentTime = 42;
  assert.deepEqual(el.seeks, [42]);
  el.fire("waiting", 0);
  el.fire("timeupdate", 3);
  assert.equal(ready, 0);
});

test("on Linux volume is driven by per-deck Web Audio GainNodes (with and without EQ)", () => {
  const made = [];
  const gains = [];
  const resumed = [];
  let ctxOpts = null;
  globalThis.window = { ritmo: { platform: "linux" } };
  globalThis.Audio = class extends EventTarget {
    src = "";
    readyState = 0;
    volume = 1;
    constructor() {
      super();
      made.push(this);
    }
    play() {
      return Promise.resolve();
    }
    pause() {}
    removeAttribute() {}
    load() {}
  };
  const origAudioContext = globalThis.AudioContext;
  globalThis.AudioContext = class {
    state = "suspended";
    currentTime = 0;
    sampleRate = 48000;
    destination = { kind: "dest" };
    constructor(opts) {
      ctxOpts = opts;
    }
    createGain() {
      const node = {
        connections: [],
        gain: {
          value: 1,
          targets: [],
          cancelScheduledValues() {},
          setTargetAtTime(v) {
            this.value = v;
            this.targets.push(v);
          },
        },
        connect(target) {
          this.connections.push(target);
          return target;
        },
        disconnect() {
          this.connections = [];
        },
      };
      gains.push(node);
      return node;
    }
    createMediaElementSource() {
      return { connect() {} };
    }
    createDynamicsCompressor() {
      return { threshold: {}, knee: {}, ratio: {}, attack: {}, release: {}, connect() {} };
    }
    createBiquadFilter() {
      return {
        type: "",
        frequency: {},
        Q: {},
        gain: { value: 0, setTargetAtTime() {} },
        getFrequencyResponse(_f, mag) {
          mag.fill(1);
        },
        connect() {},
      };
    }
    resume() {
      this.state = "running";
      resumed.push(true);
      return Promise.resolve();
    }
    close() {
      return Promise.resolve();
    }
  };
  try {
    const driver = createWebAudioDeckDriver();
    const deck = driver.decks[0];
    deck.volume = 0.35;
    void deck.play();
    assert.deepEqual(ctxOpts, { latencyHint: "interactive" });
    assert.equal(resumed.length, 1, "play() resumes suspended AudioContext");
    assert.equal(made[0].volume, 1, "native element volume stays at 1.0 under GainNode control");
    assert.equal(gains[0].gain.value, 0.35, "initial volume is carried into deck GainNode");

    deck.volume = 0.7;
    assert.equal(deck.volume, 0.7);
    assert.equal(gains[0].gain.value, 0.7, "slider changes update GainNode directly");
    assert.equal(made[0].volume, 1, "native element volume is never double-attenuated");

    driver.applyEq({ enabled: true, gains: Array(10).fill(0), autoHeadroom: true, headroomDb: 0, makeupCancelDb: 0 });
    deck.volume = 0.25;
    assert.equal(gains[0].gain.value, 0.25, "volume still works when EQ is enabled");
  } finally {
    globalThis.AudioContext = origAudioContext;
  }
});
