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

test("on Linux native playback skips AudioContext when EQ is off and guards against GStreamer volume resets", () => {
  const made = [];
  const gains = [];
  const resumed = [];
  let ctxCreated = 0;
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
    fire(type) {
      this.dispatchEvent(new Event(type));
    }
  };
  const origAudioContext = globalThis.AudioContext;
  globalThis.AudioContext = class {
    state = "suspended";
    currentTime = 0;
    sampleRate = 48000;
    destination = { kind: "dest" };
    constructor(opts) {
      ctxCreated += 1;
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
    const el = made[0];

    // With EQ off, playback stays on native GStreamer/PipeWire (no AudioContext created).
    deck.volume = 0.35;
    void deck.play();
    assert.equal(ctxCreated, 0, "EQ-off playback on Linux must not create an AudioContext");
    assert.equal(el.volume, 0.35);

    // Simulate WebKitGTK/GStreamer reverting el.volume on track switch.
    el.volume = 0.8;
    el.fire("volumechange");
    assert.equal(el.volume, 0.35, "unexpected GStreamer volume reset is immediately restored");

    // Float32 rounding jitter (<1e-3) must not cause redundant rewrites.
    el.volume = 0.349998;
    el.fire("volumechange");
    assert.equal(el.volume, 0.349998);

    // Enabling EQ lazily builds AudioContext with balanced latency and switches volume to per-deck GainNodes.
    driver.applyEq({ enabled: true, gains: Array(10).fill(0), autoHeadroom: true, headroomDb: 0, makeupCancelDb: 0 });
    assert.equal(ctxCreated, 1, "enabling EQ creates AudioContext lazily");
    assert.deepEqual(ctxOpts, { latencyHint: "balanced" });
    assert.equal(resumed.length, 1, "enabling EQ resumes suspended AudioContext");
    assert.equal(el.volume, 1, "native element volume stays at 1.0 once GainNodes own volume");
    assert.equal(gains[0].gain.value, 0.35, "existing volume is carried into deck GainNode");

    deck.volume = 0.25;
    assert.equal(deck.volume, 0.25);
    assert.equal(gains[0].gain.value, 0.25, "slider changes update GainNode directly when EQ graph is active");
    assert.equal(el.volume, 1, "native element volume is never double-attenuated");
  } finally {
    globalThis.AudioContext = origAudioContext;
  }
});

test("on Linux a stalled forward seek nudges playback and then emits error if still wedged", async () => {
  const made = [];
  globalThis.window = { ritmo: { platform: "linux" } };
  globalThis.Audio = class extends EventTarget {
    src = "";
    readyState = 4;
    paused = false;
    ended = false;
    seeks = [];
    plays = 0;
    time = 10;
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
    play() {
      this.plays += 1;
      this.paused = false;
      return Promise.resolve();
    }
    pause() {
      this.paused = true;
    }
    removeAttribute() {}
    load() {}
    fire(type, time) {
      if (time !== undefined) this.time = time;
      this.dispatchEvent(new Event(type));
    }
  };
  const driver = createWebAudioDeckDriver({ seekStallMs: 25 });
  const deck = driver.decks[0];
  const el = made[0];
  let errors = 0;
  deck.on("error", () => {
    errors += 1;
  });

  // Healthy seek: timeupdate advances promptly -> no nudge, no error.
  deck.src = "http://127.0.0.1:1234/?id=abc";
  await deck.play();
  deck.currentTime = 40;
  el.fire("timeupdate", 40.5);
  await new Promise((r) => setTimeout(r, 70));
  assert.deepEqual(el.seeks, [40], "advancing seek must not be nudged");
  assert.equal(errors, 0);

  // Stalled seek: clock stays frozen at 95 -> first soft nudge, then error if still stuck.
  el.seeks = [];
  el.plays = 0;
  deck.currentTime = 95;
  await new Promise((r) => setTimeout(r, 90));
  assert.ok(el.seeks.length >= 2, "stalled seek should trigger soft re-seek nudge");
  assert.ok(el.plays >= 1, "stalled seek nudge should call play()");
  assert.equal(errors, 1, "persistent seek stall should emit error so audio engine reloads at target");

  // Paused seek: must never trigger stall recovery.
  el.seeks = [];
  el.plays = 0;
  errors = 0;
  deck.pause();
  deck.currentTime = 120;
  await new Promise((r) => setTimeout(r, 90));
  assert.deepEqual(el.seeks, [120]);
  assert.equal(el.plays, 0);
  assert.equal(errors, 0);
});

function createLinuxWebAudioClockHarness(platform = "linux") {
  const made = [];
  let ctx = null;
  globalThis.window = { ritmo: { platform } };
  globalThis.Audio = class extends EventTarget {
    src = "";
    readyState = 4;
    paused = true;
    ended = false;
    seeking = false;
    volume = 1;
    playbackRate = 1;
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
    }
    play() {
      this.paused = false;
      return Promise.resolve();
    }
    pause() {
      this.paused = true;
      this.dispatchEvent(new Event("pause"));
    }
    removeAttribute() {}
    load() {}
    fire(type, time) {
      if (time !== undefined) this.time = time;
      this.dispatchEvent(new Event(type));
    }
  };
  const origAudioContext = globalThis.AudioContext;
  globalThis.AudioContext = class {
    state = "suspended";
    currentTime = 0;
    outputLatency = 0.06;
    sampleRate = 48000;
    destination = { kind: "dest" };
    constructor() {
      ctx = this;
    }
    createGain() {
      return {
        gain: {
          value: 1,
          cancelScheduledValues() {},
          setTargetAtTime(v) {
            this.value = v;
          },
          setValueAtTime(v) {
            this.value = v;
          },
        },
        connect() {},
        disconnect() {},
      };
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
      return Promise.resolve();
    }
    suspend() {
      this.state = "suspended";
      return Promise.resolve();
    }
    close() {
      this.state = "closed";
      return Promise.resolve();
    }
  };
  const driver = createWebAudioDeckDriver();
  return {
    driver,
    deck: driver.decks[0],
    el: made[0],
    get ctx() {
      return ctx;
    },
    restore() {
      driver.dispose?.();
      globalThis.AudioContext = origAudioContext;
    },
  };
}

test("on Linux Web Audio clock compensates for AudioSourceProviderGStreamer 1s FIFO lead and outputLatency", async () => {
  const h = createLinuxWebAudioClockHarness("linux");
  try {
    h.driver.applyEq({ enabled: true, gains: Array(10).fill(0), autoHeadroom: true, headroomDb: 0, makeupCancelDb: 0 });
    h.deck.src = "http://127.0.0.1:1234/?id=track1";
    await h.deck.play();
    // WebKitGTK immediately fills its 1s GStreamer queue so el.currentTime jumps to 1.02s at t=0.
    h.el.fire("playing", 1.02);
    assert.ok(h.deck.currentTime < 0.05, `expected audible position near 0s, got ${h.deck.currentTime}`);

    // 1.5s of real Web Audio playback later: GStreamer write head is at 2.52s, heard audio is 1.5 - 0.06 = 1.44s.
    h.ctx.currentTime += 1.5;
    h.el.fire("timeupdate", 2.52);
    assert.ok(
      Math.abs(h.deck.currentTime - 1.44) < 0.03,
      `expected audible position ~1.44s, got ${h.deck.currentTime}`,
    );

    // Seeking to 30.0s resets the FIFO anchor; GStreamer refills to 31.02s immediately.
    h.deck.currentTime = 30.0;
    h.el.fire("seeking", 30.0);
    h.el.fire("seeked", 31.02);
    assert.ok(Math.abs(h.deck.currentTime - 30.0) < 0.03, `expected 30.0s right after seek, got ${h.deck.currentTime}`);

    h.ctx.currentTime += 2.0;
    h.el.fire("timeupdate", 33.02);
    assert.ok(
      Math.abs(h.deck.currentTime - 31.94) < 0.03,
      `expected audible position ~31.94s after seek+2s, got ${h.deck.currentTime}`,
    );
  } finally {
    h.restore();
  }
});

test("on Linux Web Audio clock freezes displayed time on pause and tracks FIFO drain on resume", async () => {
  const h = createLinuxWebAudioClockHarness("linux");
  try {
    h.driver.applyEq({ enabled: true, gains: Array(10).fill(0), autoHeadroom: true, headroomDb: 0, makeupCancelDb: 0 });
    h.deck.src = "http://127.0.0.1:1234/?id=track2";
    await h.deck.play();
    h.ctx.outputLatency = 0;
    h.el.fire("playing", 1.02);

    h.ctx.currentTime += 5.0;
    h.el.fire("timeupdate", 6.02);
    assert.ok(Math.abs(h.deck.currentTime - 5.0) < 0.03);

    // Pause freezes UI time even while AudioContext drains 0.35s before debounced suspend().
    h.deck.pause();
    h.ctx.currentTime += 0.35;
    assert.ok(
      Math.abs(h.deck.currentTime - 5.0) < 0.03,
      `paused position must stay frozen at 5.0s, got ${h.deck.currentTime}`,
    );

    // Resume: AudioSourceProviderGStreamer already drained 0.35s, so audio resumes at 5.35s.
    await h.deck.play();
    h.el.fire("playing", 6.02);
    h.ctx.currentTime += 1.0;
    h.el.fire("timeupdate", 7.02);
    assert.ok(
      Math.abs(h.deck.currentTime - 6.35) < 0.05,
      `expected ~6.35s after 0.35s drain + 1.0s playback, got ${h.deck.currentTime}`,
    );
  } finally {
    h.restore();
  }
});

test("on Linux Web Audio clock stays aligned after a mid-song playbackRate change", async () => {
  const h = createLinuxWebAudioClockHarness("linux");
  try {
    h.driver.applyEq({ enabled: true, gains: Array(10).fill(0), autoHeadroom: true, headroomDb: 0, makeupCancelDb: 0 });
    h.deck.src = "http://127.0.0.1:1234/?id=track3";
    await h.deck.play();
    h.ctx.outputLatency = 0;
    h.el.fire("playing", 1.0);

    h.ctx.currentTime += 1.2;
    h.el.fire("timeupdate", 2.2);
    assert.ok(Math.abs(h.deck.currentTime - 1.2) < 0.03);

    // Changing playbackRate while playing flushes the GStreamer FIFO at write head (2.2s) and refills 1.5s ahead.
    h.deck.playbackRate = 1.5;
    h.el.fire("ratechange", 3.7);
    h.ctx.currentTime += 0.6;
    h.el.fire("timeupdate", 4.6);
    assert.ok(
      Math.abs(h.deck.currentTime - 3.1) < 0.05,
      `expected ~3.1s (2.2 + 0.6*1.5) after rate change, got ${h.deck.currentTime}`,
    );
  } finally {
    h.restore();
  }
});

test("on Windows Web Audio EQ does not alter raw HTMLAudioElement currentTime", async () => {
  const h = createLinuxWebAudioClockHarness("win32");
  try {
    h.driver.applyEq({ enabled: true, gains: Array(10).fill(0), autoHeadroom: true, headroomDb: 0, makeupCancelDb: 0 });
    h.deck.src = "http://127.0.0.1:1234/?id=win";
    await h.deck.play();
    h.el.fire("playing", 1.25);
    assert.equal(h.deck.currentTime, 1.25);
  } finally {
    h.restore();
  }
});
