/**
 * Tests for the native Linux GStreamer `AudioDeckDriver` bridge (`src/lib/audio-driver-linux.ts`):
 * lifecycle command ordering, event/clock sync, pure-math EQ peak headroom, sink filtering,
 * and clean disposal.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const { outputFiles } = await build({
  entryPoints: [`${root}src/lib/audio-driver-linux.ts`],
  bundle: true,
  format: "esm",
  write: false,
});
const { createLinuxAudioDeckDriver, computeGraphicEqPeakDb } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`
);

function makeMockBridge() {
  const calls = [];
  const handlers = new Map();
  let unlistenCount = 0;
  let loadResolver = null;
  const bridge = {
    invoke(cmd, args) {
      calls.push({ cmd, args });
      if (cmd === "linux_audio_load" && loadResolver === "hold") {
        return new Promise((res) => {
          loadResolver = res;
        });
      }
      return Promise.resolve();
    },
    listen(event, cb) {
      handlers.set(event, cb);
      return Promise.resolve(() => {
        unlistenCount += 1;
        handlers.delete(event);
      });
    },
  };
  return {
    bridge,
    calls,
    emit(event, payload) {
      handlers.get(event)?.({ payload });
    },
    holdNextLoad() {
      loadResolver = "hold";
    },
    releaseLoad() {
      if (typeof loadResolver === "function") {
        const fn = loadResolver;
        loadResolver = null;
        fn();
      }
    },
    get unlistenCount() {
      return unlistenCount;
    },
  };
}

test("linux audio driver coalesces same-tick load+seek+play into one fast IPC while volume/EQ dispatch immediately", async () => {
  const mock = makeMockBridge();
  const driver = createLinuxAudioDeckDriver({ bridge: mock.bridge });
  assert.equal(driver.kind, "linux");

  const deck = driver.decks[0];
  mock.holdNextLoad();
  deck.src = "http://127.0.0.1:41234/?id=track1";
  deck.currentTime = 42;
  const playPromise = deck.play();

  // Volume and EQ dispatch immediately without waiting on load.
  deck.volume = 0.6;
  driver.applyEq({
    enabled: true,
    gains: [6, 5, 4, 2, 0, 0, 0, 0, 0, 0],
    autoHeadroom: true,
    headroomDb: 7.5,
    makeupCancelDb: 0,
  });

  await Promise.resolve();
  assert.deepEqual(
    mock.calls.map((c) => c.cmd),
    ["linux_audio_set_volume", "linux_audio_set_eq", "linux_audio_load"],
  );
  assert.deepEqual(mock.calls[2].args, {
    deck: 0,
    url: "http://127.0.0.1:41234/?id=track1",
    autoplay: true,
    startPosition: 42,
  });

  // A subsequent seek after the same-tick load still serializes behind load.
  deck.currentTime = 80;
  mock.releaseLoad();
  await playPromise;
  await Promise.resolve();

  assert.deepEqual(
    mock.calls.map((c) => c.cmd),
    [
      "linux_audio_set_volume",
      "linux_audio_set_eq",
      "linux_audio_load",
      "linux_audio_seek",
    ],
  );
  assert.deepEqual(mock.calls[3].args, { deck: 0, position: 80 });

  driver.dispose();
  assert.equal(mock.unlistenCount, 3, "dispose removes all 3 native event listeners");
});

test("linux audio driver bridges GStreamer state/timeupdate/error events and interpolates clock", async () => {
  const mock = makeMockBridge();
  const driver = createLinuxAudioDeckDriver({ bridge: mock.bridge });
  const deck = driver.decks[0];
  const fired = [];
  for (const ev of ["loadedmetadata", "durationchange", "canplay", "playing", "waiting", "pause", "ended", "error", "timeupdate"]) {
    deck.on(ev, () => fired.push(ev));
  }

  deck.src = "http://127.0.0.1:41234/?id=song";
  mock.emit("ritmo-linux-audio://timeupdate", { deck: 0, currentTime: 0, duration: 200, bufferedFraction: 0.5 });
  mock.emit("ritmo-linux-audio://state", { deck: 0, state: "ready" });
  mock.emit("ritmo-linux-audio://state", { deck: 0, state: "playing" });
  mock.emit("ritmo-linux-audio://timeupdate", { deck: 0, currentTime: 10.5, duration: 200, bufferedFraction: 0.8 });

  assert.equal(deck.duration, 200);
  assert.equal(deck.readyState, 4);
  assert.equal(deck.bufferedFraction(), 0.8);
  assert.ok(deck.currentTime >= 10.45 && deck.currentTime <= 10.7, `expected ~10.5s, got ${deck.currentTime}`);
  assert.ok(fired.includes("loadedmetadata"));
  assert.ok(fired.includes("canplay"));
  assert.ok(fired.includes("playing"));

  mock.emit("ritmo-linux-audio://state", { deck: 0, state: "waiting" });
  mock.emit("ritmo-linux-audio://state", { deck: 0, state: "ended" });
  assert.equal(deck.ended, true);
  assert.ok(fired.includes("waiting"));
  assert.ok(fired.includes("ended"));

  mock.emit("ritmo-linux-audio://error", { deck: 0, code: 2, message: "decode error" });
  assert.equal(deck.errorCode, 2);
  assert.ok(fired.includes("error"));

  driver.dispose();
});

test("computeGraphicEqPeakDb estimates overlapping biquad headroom without AudioContext", () => {
  const bands = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
  assert.equal(computeGraphicEqPeakDb(bands, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), 0);
  assert.equal(computeGraphicEqPeakDb(bands, [-6, -4, -2, 0, 0, 0, 0, 0, 0, 0]), 0);

  const single = computeGraphicEqPeakDb(bands, [0, 0, 0, 0, 0, 6, 0, 0, 0, 0]);
  assert.ok(single >= 5.5 && single <= 6.5, `single +6 dB band peak should be ~6 dB, got ${single}`);

  const bassBoost = computeGraphicEqPeakDb(bands, [6, 5, 4, 2, 0, 0, 0, 0, 0, 0]);
  assert.ok(bassBoost > 6.0 && bassBoost < 12.0, `overlapping bass boost should exceed single-band 6 dB, got ${bassBoost}`);
  const flatBoost = computeGraphicEqPeakDb(bands, [0, 6, 6, 6, 0, 0, 0, 0, 0, 0]);
  assert.ok(flatBoost > 7.5 && flatBoost < 14.0, `adjacent +6 dB peaking bands should sum > 7.5 dB, got ${flatBoost}`);
});

test("linux audio driver filters opaque Chromium sink hashes, deduplicates unchanged sinks, and passes PulseAudio device names", async () => {
  const mock = makeMockBridge();
  const driver = createLinuxAudioDeckDriver({ bridge: mock.bridge });

  // Initial empty/opaque hash resolves to default "" (already active) -> must NOT invoke set_sink
  // (avoids triggering pulsesink pa_context_move_sink_input_by_name(NULL) on unrelated settings changes).
  await driver.applySink("");
  await driver.applySink("8b7d5e4f3a2c1b0e9d8c7b6a5f4e3d2c1b0a9f8e7d6c5b4a3f2e1d0c9b8a7f6e");
  await driver.applySink("alsa_output.usb-ME6S-00.analog-stereo");
  await driver.applySink("alsa_output.usb-ME6S-00.analog-stereo");
  await driver.applySink("");

  const sinkCalls = mock.calls.filter((c) => c.cmd === "linux_audio_set_sink");
  assert.deepEqual(sinkCalls, [
    { cmd: "linux_audio_set_sink", args: { sinkId: "alsa_output.usb-ME6S-00.analog-stereo" } },
    { cmd: "linux_audio_set_sink", args: { sinkId: "" } },
  ]);

  driver.dispose();
});
