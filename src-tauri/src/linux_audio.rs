//! Native Linux dual-deck GStreamer audio engine (`playbin3` + 32-bit float
//! 10-band `equalizer-nbands` + auto-headroom + per-deck software `volume` +
//! `scaletempo`).
//!
//! Why this exists on Linux:
//! WebKitGTK's `AudioSourceProviderGStreamer` (`MediaElementAudioSourceNode`)
//! has an upstream lock-contention bug that drops 89–128 sample blocks of zeros
//! every few seconds whenever Web Audio EQ is enabled, plus a 1 s internal
//! appsink queue that offsets `el.currentTime`. Running GStreamer directly in
//! Rust bypasses WebKitGTK's audio bridge completely: native 48 kHz PipeWire /
//! PulseAudio output, zero-glitch 10-band EQ in 32-bit float, exact position
//! reporting, and reliable seeking.
//!
//! Strictly compiled only on Linux (`#[cfg(target_os = "linux")]`), with
//! cross-platform pure DSP/validation helpers and no-op stubs elsewhere so
//! Windows/macOS/mobile builds are unaffected.

use serde::Serialize;

/// Standard 10-band ISO graphic EQ center frequencies (Hz), matching `src/lib/audio.ts`.
pub const DEFAULT_EQ_BANDS: [f64; 10] = [
    32.0, 64.0, 125.0, 250.0, 500.0, 1000.0, 2000.0, 4000.0, 8000.0, 16000.0,
];

/// Clamps an EQ band gain (dB) to GStreamer `equalizer-nbands`'s supported range.
pub fn clamp_gain_db(gain_db: f64) -> f64 {
    if !gain_db.is_finite() {
        return 0.0;
    }
    gain_db.clamp(-24.0, 12.0)
}

/// One-octave bandwidth (Hz) matching Q ≈ 1.414 used by the Web Audio & iOS EQs.
pub fn eq_band_bandwidth_hz(center_hz: f64) -> f64 {
    (center_hz * std::f64::consts::FRAC_1_SQRT_2).max(1.0)
}

/// Converts decibels to a clamped linear volume multiplier for GStreamer `volume`.
pub fn linear_gain_from_db(db: f64) -> f64 {
    if !db.is_finite() {
        return 1.0;
    }
    10.0_f64.powf(db / 20.0).clamp(0.0, 4.0)
}

/// Validates that a deck URL points only to the local loopback stream proxy or a local file.
pub fn validate_deck_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Empty audio URL".to_string());
    }
    let parsed = url::Url::parse(trimmed).map_err(|e| format!("Invalid audio URL: {e}"))?;
    match parsed.scheme() {
        "http" => {
            let host = parsed.host_str().unwrap_or("");
            if host == "127.0.0.1" || host == "localhost" || host == "[::1]" || host == "::1" {
                Ok(trimmed.to_string())
            } else {
                Err("Only loopback HTTP audio URLs are allowed".to_string())
            }
        }
        "file" => Ok(trimmed.to_string()),
        other => Err(format!("Unsupported audio URL scheme: {other}")),
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinuxAudioTimePayload {
    pub deck: u8,
    pub current_time: f64,
    pub duration: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub buffered_fraction: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinuxAudioStatePayload {
    pub deck: u8,
    pub state: &'static str,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinuxAudioErrorPayload {
    pub deck: u8,
    pub code: u8,
    pub message: String,
}

#[cfg(target_os = "linux")]
mod imp {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex, OnceLock};
    use std::thread::JoinHandle;
    use std::time::{Duration, Instant};

    use gstreamer as gst;
    use gstreamer::prelude::*;
    use tauri::{AppHandle, Emitter, State, Window};

    use super::{
        clamp_gain_db, eq_band_bandwidth_hz, linear_gain_from_db, validate_deck_url,
        LinuxAudioErrorPayload, LinuxAudioStatePayload, LinuxAudioTimePayload, DEFAULT_EQ_BANDS,
    };
    use crate::{linux_log, require_main_window, AppState};

    static GST_INIT: OnceLock<Result<(), String>> = OnceLock::new();

    fn ensure_gst_init() -> Result<(), String> {
        GST_INIT
            .get_or_init(|| gst::init().map_err(|e| format!("GStreamer init failed: {e}")))
            .clone()
    }

    #[derive(Debug, Clone)]
    struct EqSettings {
        enabled: bool,
        gains: [f64; 10],
        auto_headroom: bool,
        headroom_db: f64,
    }

    impl Default for EqSettings {
        fn default() -> Self {
            Self {
                enabled: false,
                gains: [0.0; 10],
                auto_headroom: true,
                headroom_db: 0.0,
            }
        }
    }

    struct DeckPipeline {
        id: u8,
        playbin: gst::Element,
        eq: Option<gst::Element>,
        eq_pregain: gst::Element,
        deck_vol: gst::Element,
        has_scaletempo: bool,
        sink: Option<gst::Element>,
        uri: String,
        volume: f64,
        rate: f64,
        rate_applied: bool,
        want_playing: bool,
        prerolled: bool,
        buffering: bool,
        ready_emitted: bool,
        playing_emitted: bool,
        ended: bool,
        pending_seek: Option<f64>,
        seeking_since: Option<Instant>,
        last_position: f64,
        last_duration: f64,
        last_tick_emit: Instant,
    }

    impl DeckPipeline {
        fn new(id: u8, eq_cfg: &EqSettings, sink_device: &str, use_fakesink: bool) -> Result<Self, String> {
            ensure_gst_init()?;

            let playbin = gst::ElementFactory::make("playbin3")
                .name(format!("ritmo-deck-{id}"))
                .build()
                .or_else(|_| {
                    gst::ElementFactory::make("playbin")
                        .name(format!("ritmo-deck-{id}"))
                        .build()
                })
                .map_err(|e| format!("Failed to create playbin for deck {id}: {e}"))?;

            // Decode audio only — never allocate video or subtitle pipelines.
            playbin.set_property_from_str("flags", "audio");
            // Keep enough network buffer headroom to absorb upstream chunk jitter without
            // triggering repeated Buffering pauses, while staying well under the 2 MB default.
            if playbin.has_property("buffer-size") {
                playbin.set_property("buffer-size", 512 * 1024_i32);
            }
            if playbin.has_property("buffer-duration") {
                playbin.set_property("buffer-duration", 2_000_000_000_i64);
            }

            // Keep scaletempo in audio-filter (upstream of playsink's 1000 ms aqueue so rate
            // seeks work properly), and place EQ + volume inside audio-sink (downstream of
            // playsink's aqueue, right in front of pulsesink) so volume, mute, crossfade, and
            // EQ adjustments reach the speakers in ~40-50 ms instead of ~1060 ms.
            let scaletempo = gst::ElementFactory::make("scaletempo").build().ok();
            let has_scaletempo = scaletempo.is_some();
            if let Some(ref tempo) = scaletempo {
                playbin.set_property("audio-filter", tempo);
            }

            let sink_bin = gst::Bin::with_name(&format!("ritmo-sink-{id}"));
            let conv_in = gst::ElementFactory::make("audioconvert")
                .build()
                .map_err(|e| format!("audioconvert missing: {e}"))?;
            let caps_f32 = gst::ElementFactory::make("capsfilter")
                .build()
                .map_err(|e| format!("capsfilter missing: {e}"))?;
            let f32_caps = gst::Caps::builder("audio/x-raw")
                .field("format", "F32LE")
                .build();
            caps_f32.set_property("caps", &f32_caps);

            let eq = gst::ElementFactory::make("equalizer-nbands").build().ok();
            if let Some(ref eq_el) = eq {
                eq_el.set_property("num-bands", 10u32);
                if let Some(proxy) = eq_el.dynamic_cast_ref::<gst::ChildProxy>() {
                    for (i, &freq) in DEFAULT_EQ_BANDS.iter().enumerate() {
                        if let Some(band) = proxy.child_by_index(i as u32) {
                            band.set_property("freq", freq);
                            band.set_property("bandwidth", eq_band_bandwidth_hz(freq));
                            let kind = match i {
                                0 => "low-shelf",
                                9 => "high-shelf",
                                _ => "peak",
                            };
                            band.set_property_from_str("type", kind);
                            band.set_property("gain", 0.0_f64);
                        }
                    }
                }
            }

            let eq_pregain = gst::ElementFactory::make("volume")
                .build()
                .map_err(|e| format!("volume plugin missing: {e}"))?;
            let deck_vol = gst::ElementFactory::make("volume")
                .build()
                .map_err(|e| format!("volume plugin missing: {e}"))?;
            let conv_out = gst::ElementFactory::make("audioconvert")
                .build()
                .map_err(|e| format!("audioconvert missing: {e}"))?;

            let sink = if use_fakesink {
                gst::ElementFactory::make("fakesink").build().ok()
            } else {
                gst::ElementFactory::make("pulsesink")
                    .build()
                    .or_else(|_| gst::ElementFactory::make("autoaudiosink").build())
                    .ok()
            };
            if let Some(ref sink_el) = sink {
                if sink_el.has_property("client-name") {
                    sink_el.set_property("client-name", "Ritmo");
                }
                // 50 ms / 12 ms (~2 PipeWire quanta) keeps output glitch-free while keeping
                // live volume, mute, EQ, and track-start latency snappy.
                if sink_el.has_property("buffer-time") {
                    sink_el.set_property("buffer-time", 50_000_i64);
                }
                if sink_el.has_property("latency-time") {
                    sink_el.set_property("latency-time", 12_000_i64);
                }
                if !sink_device.is_empty() && sink_el.has_property("device") {
                    sink_el.set_property("device", sink_device);
                }
            }
            let sink_el = sink
                .clone()
                .ok_or_else(|| "No GStreamer audio sink available".to_string())?;

            let mut chain: Vec<gst::Element> = vec![conv_in.clone(), caps_f32];
            if let Some(ref eq_el) = eq {
                chain.push(eq_el.clone());
            }
            chain.push(eq_pregain.clone());
            chain.push(deck_vol.clone());
            chain.push(conv_out.clone());
            chain.push(sink_el);

            for el in &chain {
                sink_bin
                    .add(el)
                    .map_err(|e| format!("Failed adding element to sink bin: {e}"))?;
            }
            for pair in chain.windows(2) {
                pair[0]
                    .link(&pair[1])
                    .map_err(|e| format!("Failed linking sink chain: {e}"))?;
            }

            let sink_pad = conv_in
                .static_pad("sink")
                .ok_or_else(|| "audioconvert has no sink pad".to_string())?;
            let ghost_sink = gst::GhostPad::with_target(&sink_pad)
                .map_err(|e| format!("Ghost sink pad error: {e}"))?;
            sink_bin
                .add_pad(&ghost_sink)
                .map_err(|e| format!("Add ghost sink pad failed: {e}"))?;

            playbin.set_property("audio-sink", &sink_bin);

            let mut deck = Self {
                id,
                playbin,
                eq,
                eq_pregain,
                deck_vol,
                has_scaletempo,
                sink,
                uri: String::new(),
                volume: 1.0,
                rate: 1.0,
                rate_applied: true,
                want_playing: false,
                prerolled: false,
                buffering: false,
                ready_emitted: false,
                playing_emitted: false,
                ended: false,
                pending_seek: None,
                seeking_since: None,
                last_position: 0.0,
                last_duration: 0.0,
                last_tick_emit: Instant::now(),
            };
            deck.apply_eq(eq_cfg);
            Ok(deck)
        }

        fn apply_eq(&mut self, cfg: &EqSettings) {
            if let Some(ref eq_el) = self.eq {
                if let Some(proxy) = eq_el.dynamic_cast_ref::<gst::ChildProxy>() {
                    for i in 0..10 {
                        if let Some(band) = proxy.child_by_index(i as u32) {
                            let g = if cfg.enabled {
                                clamp_gain_db(cfg.gains[i])
                            } else {
                                0.0
                            };
                            band.set_property("gain", g);
                        }
                    }
                }
            }
            let headroom = if cfg.enabled && cfg.auto_headroom {
                cfg.headroom_db.max(0.0)
            } else {
                0.0
            };
            self.eq_pregain
                .set_property("volume", linear_gain_from_db(-headroom));
        }

        fn set_volume(&mut self, v: f64) {
            let clamped = if v.is_finite() { v.clamp(0.0, 1.0) } else { 1.0 };
            self.volume = clamped;
            self.deck_vol.set_property("volume", clamped);
        }

        fn set_sink(&mut self, device: &str) {
            if let Some(ref sink_el) = self.sink {
                if sink_el.has_property("device") {
                    if device.is_empty() {
                        // Setting pulsesink `device` to NULL while active fails with
                        // `pa_context_move_sink_input_by_name((null)): Invalid argument`.
                        // Only clear `device` while the pipeline is idle (State::Null).
                        if self.uri.is_empty() {
                            sink_el.set_property("device", None::<&str>);
                        }
                    } else {
                        sink_el.set_property("device", Some(device));
                    }
                }
            }
        }

        fn load(&mut self, url: &str, autoplay: bool, start_position: Option<f64>) -> Result<(), String> {
            let validated = validate_deck_url(url)?;
            // Reset cleanly to NULL so playbin3 tears down any prior souphttpsrc/demuxer
            // state and cannot leak stale EOS/Buffering/AsyncDone messages into the new track.
            let _ = self.playbin.set_state(gst::State::Null);
            // Flush any stale bus messages from the previous track.
            if let Some(bus) = self.playbin.bus() {
                while bus.pop().is_some() {}
            }
            let seek_pos = start_position.filter(|p| p.is_finite() && *p > 0.0);
            self.uri = validated.clone();
            self.want_playing = autoplay;
            self.prerolled = false;
            self.buffering = false;
            self.ready_emitted = false;
            self.playing_emitted = false;
            self.ended = false;
            self.pending_seek = seek_pos;
            self.seeking_since = None;
            self.rate_applied = (self.rate - 1.0).abs() < 0.001;
            self.last_position = seek_pos.unwrap_or(0.0);
            self.last_duration = 0.0;

            self.playbin.set_property("uri", &validated);
            // Go straight to PLAYING when autoplaying from 0.0s (avoids a PAUSED->PLAYING double
            // preroll); pause until AsyncDone only when a non-zero start seek must be applied first.
            let target_state = if autoplay && seek_pos.is_none() {
                gst::State::Playing
            } else {
                gst::State::Paused
            };
            self.playbin
                .set_state(target_state)
                .map_err(|e| format!("playbin load failed: {e:?}"))?;
            Ok(())
        }

        fn clear(&mut self) {
            let _ = self.playbin.set_state(gst::State::Null);
            if let Some(bus) = self.playbin.bus() {
                while bus.pop().is_some() {}
            }
            self.uri.clear();
            self.want_playing = false;
            self.prerolled = false;
            self.buffering = false;
            self.ready_emitted = false;
            self.playing_emitted = false;
            self.ended = false;
            self.pending_seek = None;
            self.seeking_since = None;
            self.last_position = 0.0;
            self.last_duration = 0.0;
        }

        fn play(&mut self) -> Result<(), String> {
            if self.uri.is_empty() {
                return Ok(());
            }
            self.want_playing = true;
            self.ended = false;
            // If a pre-preroll seek is queued, wait for AsyncDone so we don't play a brief
            // blip from 0.0s before jumping to the target offset.
            if self.pending_seek.is_some() && !self.prerolled {
                let _ = self.playbin.set_state(gst::State::Paused);
                return Ok(());
            }
            if !self.buffering {
                self.playbin
                    .set_state(gst::State::Playing)
                    .map_err(|e| format!("playbin play failed: {e:?}"))?;
            }
            Ok(())
        }

        fn pause(&mut self) {
            self.want_playing = false;
            self.playing_emitted = false;
            if !self.uri.is_empty() {
                let _ = self.playbin.set_state(gst::State::Paused);
            }
        }

        fn apply_seek_now(&mut self, pos_sec: f64) -> bool {
            let clamped = pos_sec.max(0.0);
            let ns = (clamped * 1_000_000_000.0) as u64;
            let rate = if self.has_scaletempo { self.rate } else { 1.0 };
            let flags = gst::SeekFlags::FLUSH | gst::SeekFlags::ACCURATE;
            let ok = self
                .playbin
                .seek(
                    rate,
                    flags,
                    gst::SeekType::Set,
                    gst::ClockTime::from_nseconds(ns),
                    gst::SeekType::None,
                    gst::ClockTime::NONE,
                )
                .is_ok();
            if ok {
                self.rate_applied = true;
                self.last_position = clamped;
                self.ended = false;
                self.seeking_since = Some(Instant::now());
            }
            ok
        }

        fn seek(&mut self, pos_sec: f64) {
            let clamped = if pos_sec.is_finite() { pos_sec.max(0.0) } else { 0.0 };
            self.ended = false;
            self.last_position = clamped;
            if !self.prerolled {
                self.pending_seek = Some(clamped);
                return;
            }
            self.pending_seek = None;
            let _ = self.apply_seek_now(clamped);
            if self.want_playing && !self.buffering {
                let _ = self.playbin.set_state(gst::State::Playing);
            }
        }

        fn set_rate(&mut self, rate: f64) {
            let clamped = if rate.is_finite() { rate.clamp(0.5, 2.0) } else { 1.0 };
            if (clamped - self.rate).abs() < 0.001 {
                return;
            }
            self.rate = clamped;
            if !self.has_scaletempo || self.uri.is_empty() {
                return;
            }
            if !self.prerolled {
                self.rate_applied = false;
                return;
            }
            let pos = self.query_position_sec().unwrap_or(self.last_position);
            let _ = self.apply_seek_now(pos);
        }

        fn query_position_sec(&self) -> Option<f64> {
            self.playbin
                .query_position::<gst::ClockTime>()
                .map(|ct| ct.nseconds() as f64 / 1_000_000_000.0)
        }

        fn query_duration_sec(&self) -> Option<f64> {
            self.playbin
                .query_duration::<gst::ClockTime>()
                .map(|ct| ct.nseconds() as f64 / 1_000_000_000.0)
        }

        fn query_buffered_fraction(&self) -> Option<f64> {
            let mut q = gst::query::Buffering::new(gst::Format::Percent);
            if self.playbin.query(&mut q) {
                let (_, stop, _) = q.range();
                if let gst::GenericFormattedValue::Percent(Some(pct)) = stop {
                    return Some((pct.ppm() as f64 / 1_000_000.0).clamp(0.0, 1.0));
                }
            }
            None
        }
    }

    struct Inner {
        decks: [Option<DeckPipeline>; 2],
        eq: EqSettings,
        sink_device: String,
    }

    pub struct LinuxAudioManager {
        inner: Arc<Mutex<Inner>>,
        // Dedicated fast-path volume handles so live slider drags never block on playbin load/seek.
        fast_vol: [Mutex<(f64, Option<gst::Element>)>; 2],
        stop: Arc<AtomicBool>,
        worker: Mutex<Option<JoinHandle<()>>>,
        app: AppHandle,
    }

    impl LinuxAudioManager {
        pub fn new(app: AppHandle) -> Arc<Self> {
            let inner = Arc::new(Mutex::new(Inner {
                decks: [None, None],
                eq: EqSettings::default(),
                sink_device: String::new(),
            }));
            let stop = Arc::new(AtomicBool::new(false));
            let mgr = Arc::new(Self {
                inner,
                fast_vol: [Mutex::new((1.0, None)), Mutex::new((1.0, None))],
                stop,
                worker: Mutex::new(None),
                app,
            });
            mgr.start_worker();
            mgr
        }

        fn start_worker(&self) {
            let inner = Arc::clone(&self.inner);
            let stop = Arc::clone(&self.stop);
            let app = self.app.clone();
            let handle = std::thread::Builder::new()
                .name("ritmo-gst-bus".to_string())
                .spawn(move || {
                    while !stop.load(Ordering::Relaxed) {
                        let mut time_events: Vec<LinuxAudioTimePayload> = Vec::new();
                        let mut state_events: Vec<LinuxAudioStatePayload> = Vec::new();
                        let mut error_events: Vec<LinuxAudioErrorPayload> = Vec::new();

                        let mut fast_poll = false;
                        if let Ok(mut guard) = inner.lock() {
                            for slot in guard.decks.iter_mut() {
                                let Some(deck) = slot.as_mut() else { continue };
                                if deck.uri.is_empty() {
                                    continue;
                                }
                                if !deck.prerolled || deck.buffering {
                                    fast_poll = true;
                                }
                                let bus = deck.playbin.bus();
                                if let Some(bus) = bus {
                                    while let Some(msg) = bus.pop() {
                                        use gst::MessageView;
                                        match msg.view() {
                                            MessageView::AsyncDone(_) => {
                                                deck.prerolled = true;
                                                deck.seeking_since = None;
                                                if let Some(dur) = deck.query_duration_sec() {
                                                    if dur > 0.0 {
                                                        deck.last_duration = dur;
                                                    }
                                                }
                                                if let Some(target) = deck.pending_seek.take() {
                                                    if !deck.apply_seek_now(target) {
                                                        // Keep pending_seek so we don't silently restart from 0:00
                                                        // if the demuxer isn't seekable yet on the first AsyncDone.
                                                        deck.pending_seek = Some(target);
                                                    }
                                                } else if !deck.rate_applied && deck.has_scaletempo {
                                                    let pos = deck
                                                        .query_position_sec()
                                                        .unwrap_or(deck.last_position);
                                                    let _ = deck.apply_seek_now(pos);
                                                }
                                                if !deck.ready_emitted {
                                                    deck.ready_emitted = true;
                                                    state_events.push(LinuxAudioStatePayload {
                                                        deck: deck.id,
                                                        state: "ready",
                                                    });
                                                }
                                                if deck.want_playing && !deck.buffering && !deck.ended {
                                                    let _ = deck.playbin.set_state(gst::State::Playing);
                                                    if !deck.playing_emitted {
                                                        deck.playing_emitted = true;
                                                        state_events.push(LinuxAudioStatePayload {
                                                            deck: deck.id,
                                                            state: "playing",
                                                        });
                                                    }
                                                }
                                                let pos = deck
                                                    .query_position_sec()
                                                    .unwrap_or(deck.last_position);
                                                deck.last_position = pos;
                                                deck.last_tick_emit = Instant::now();
                                                time_events.push(LinuxAudioTimePayload {
                                                    deck: deck.id,
                                                    current_time: pos,
                                                    duration: deck.last_duration,
                                                    buffered_fraction: deck.query_buffered_fraction(),
                                                });
                                            }
                                            MessageView::Buffering(b) => {
                                                let pct = b.percent();
                                                if pct < 100 {
                                                    if !deck.buffering {
                                                        deck.buffering = true;
                                                        deck.playing_emitted = false;
                                                        if deck.want_playing {
                                                            let _ = deck
                                                                .playbin
                                                                .set_state(gst::State::Paused);
                                                            state_events.push(
                                                                LinuxAudioStatePayload {
                                                                    deck: deck.id,
                                                                    state: "waiting",
                                                                },
                                                            );
                                                        }
                                                    }
                                                } else if deck.buffering {
                                                    deck.buffering = false;
                                                    if deck.want_playing && !deck.ended {
                                                        let _ = deck
                                                            .playbin
                                                            .set_state(gst::State::Playing);
                                                        deck.playing_emitted = true;
                                                        state_events.push(LinuxAudioStatePayload {
                                                            deck: deck.id,
                                                            state: "playing",
                                                        });
                                                    }
                                                }
                                            }
                                            MessageView::StateChanged(sc) => {
                                                if sc
                                                    .src()
                                                    .is_some_and(|s| s == &deck.playbin)
                                                {
                                                    let cur = sc.current();
                                                    if cur == gst::State::Playing
                                                        && deck.want_playing
                                                        && !deck.playing_emitted
                                                    {
                                                        deck.playing_emitted = true;
                                                        state_events.push(LinuxAudioStatePayload {
                                                            deck: deck.id,
                                                            state: "playing",
                                                        });
                                                    } else if cur == gst::State::Paused
                                                        && !deck.want_playing
                                                        && deck.prerolled
                                                        && !deck.ended
                                                        && sc.old() == gst::State::Playing
                                                    {
                                                        deck.playing_emitted = false;
                                                        state_events.push(LinuxAudioStatePayload {
                                                            deck: deck.id,
                                                            state: "paused",
                                                        });
                                                    }
                                                }
                                            }
                                            MessageView::DurationChanged(_) => {
                                                if let Some(dur) = deck.query_duration_sec() {
                                                    if dur > 0.0 {
                                                        deck.last_duration = dur;
                                                        if deck.prerolled {
                                                            if let Some(target) = deck.pending_seek.take() {
                                                                let _ = deck.apply_seek_now(target);
                                                            }
                                                        }
                                                        time_events.push(LinuxAudioTimePayload {
                                                            deck: deck.id,
                                                            current_time: deck
                                                                .query_position_sec()
                                                                .unwrap_or(deck.last_position),
                                                            duration: dur,
                                                            buffered_fraction: deck
                                                                .query_buffered_fraction(),
                                                        });
                                                    }
                                                }
                                            }
                                            MessageView::Eos(_) => {
                                                deck.ended = true;
                                                deck.want_playing = false;
                                                deck.playing_emitted = false;
                                                let _ = deck.playbin.set_state(gst::State::Paused);
                                                let final_pos = if deck.last_duration > 0.0 {
                                                    deck.last_duration
                                                } else {
                                                    deck.last_position
                                                };
                                                deck.last_position = final_pos;
                                                time_events.push(LinuxAudioTimePayload {
                                                    deck: deck.id,
                                                    current_time: final_pos,
                                                    duration: deck.last_duration,
                                                    buffered_fraction: Some(1.0),
                                                });
                                                state_events.push(LinuxAudioStatePayload {
                                                    deck: deck.id,
                                                    state: "ended",
                                                });
                                            }
                                            MessageView::Error(err) => {
                                                let msg_str = err.error().to_string();
                                                let dbg_str = err.debug().map(|d| d.to_string()).unwrap_or_default();
                                                let src_name = err
                                                    .src()
                                                    .map(|s| s.name().to_string())
                                                    .unwrap_or_else(|| "unknown".to_string());
                                                linux_log::log_line(
                                                    "linux-audio",
                                                    &format!(
                                                        "deck {} error ({}): {} [{}]",
                                                        deck.id, src_name, msg_str, dbg_str
                                                    ),
                                                );
                                                deck.uri.clear();
                                                deck.want_playing = false;
                                                deck.playing_emitted = false;
                                                let _ = deck.playbin.set_state(gst::State::Null);
                                                error_events.push(LinuxAudioErrorPayload {
                                                    deck: deck.id,
                                                    code: 2,
                                                    message: msg_str,
                                                });
                                            }
                                            _ => {}
                                        }
                                    }
                                }

                                // Periodic 10 Hz clock sync while playing (feeds smooth lyrics clock + progress bar).
                                // Suppress briefly while a FLUSH seek is still settling so the bar never
                                // flickers back to the pre-seek timestamp for one frame.
                                let seek_settling = deck
                                    .seeking_since
                                    .is_some_and(|t| t.elapsed() < Duration::from_millis(350));
                                if !seek_settling {
                                    deck.seeking_since = None;
                                }
                                if deck.want_playing
                                    && deck.prerolled
                                    && !deck.buffering
                                    && !deck.ended
                                    && !seek_settling
                                    && deck.last_tick_emit.elapsed() >= Duration::from_millis(100)
                                {
                                    if let Some(dur) = deck.query_duration_sec() {
                                        if dur > 0.0 {
                                            deck.last_duration = dur;
                                        }
                                    }
                                    if let Some(pos) = deck.query_position_sec() {
                                        deck.last_position = pos;
                                        deck.last_tick_emit = Instant::now();
                                        time_events.push(LinuxAudioTimePayload {
                                            deck: deck.id,
                                            current_time: pos,
                                            duration: deck.last_duration,
                                            buffered_fraction: deck.query_buffered_fraction(),
                                        });
                                    }
                                }
                            }
                        }

                        for ev in time_events {
                            let _ = app.emit_to("main", "ritmo-linux-audio://timeupdate", ev);
                        }
                        for ev in state_events {
                            let _ = app.emit_to("main", "ritmo-linux-audio://state", ev);
                        }
                        for ev in error_events {
                            let _ = app.emit_to("main", "ritmo-linux-audio://error", ev);
                        }

                        std::thread::sleep(Duration::from_millis(if fast_poll { 8 } else { 20 }));
                    }
                });
            if let Ok(h) = handle {
                if let Ok(mut w) = self.worker.lock() {
                    *w = Some(h);
                }
            }
        }

        fn ensure_deck<'a>(
            &self,
            guard: &'a mut Inner,
            deck: u8,
        ) -> Result<&'a mut DeckPipeline, String> {
            let idx = if deck == 1 { 1 } else { 0 };
            if guard.decks[idx].is_none() {
                let mut d = DeckPipeline::new(idx as u8, &guard.eq, &guard.sink_device, false)?;
                if let Ok(mut fv) = self.fast_vol[idx].lock() {
                    d.set_volume(fv.0);
                    fv.1 = Some(d.deck_vol.clone());
                }
                guard.decks[idx] = Some(d);
            }
            Ok(guard.decks[idx].as_mut().expect("deck initialized"))
        }

        pub fn load(
            &self,
            deck: u8,
            url: &str,
            autoplay: bool,
            start_position: Option<f64>,
        ) -> Result<(), String> {
            let mut guard = self.inner.lock().map_err(|_| "Audio lock poisoned".to_string())?;
            self.ensure_deck(&mut guard, deck)?.load(url, autoplay, start_position)
        }

        pub fn play(&self, deck: u8) -> Result<(), String> {
            let mut guard = self.inner.lock().map_err(|_| "Audio lock poisoned".to_string())?;
            self.ensure_deck(&mut guard, deck)?.play()
        }

        pub fn pause(&self, deck: u8) -> Result<(), String> {
            let mut guard = self.inner.lock().map_err(|_| "Audio lock poisoned".to_string())?;
            let idx = if deck == 1 { 1 } else { 0 };
            if let Some(d) = guard.decks[idx].as_mut() {
                d.pause();
            }
            Ok(())
        }

        pub fn seek(&self, deck: u8, position: f64) -> Result<(), String> {
            let mut guard = self.inner.lock().map_err(|_| "Audio lock poisoned".to_string())?;
            let idx = if deck == 1 { 1 } else { 0 };
            if let Some(d) = guard.decks[idx].as_mut() {
                d.seek(position);
            }
            Ok(())
        }

        pub fn set_volume(&self, deck: u8, volume: f64) -> Result<(), String> {
            let idx = if deck == 1 { 1 } else { 0 };
            let clamped = if volume.is_finite() {
                volume.clamp(0.0, 1.0)
            } else {
                1.0
            };
            if let Ok(mut fv) = self.fast_vol[idx].lock() {
                fv.0 = clamped;
                if let Some(ref vol_el) = fv.1 {
                    vol_el.set_property("volume", clamped);
                }
            }
            Ok(())
        }

        pub fn set_rate(&self, deck: u8, rate: f64) -> Result<(), String> {
            let mut guard = self.inner.lock().map_err(|_| "Audio lock poisoned".to_string())?;
            self.ensure_deck(&mut guard, deck)?.set_rate(rate);
            Ok(())
        }

        pub fn clear(&self, deck: u8) -> Result<(), String> {
            let mut guard = self.inner.lock().map_err(|_| "Audio lock poisoned".to_string())?;
            let idx = if deck == 1 { 1 } else { 0 };
            if let Some(d) = guard.decks[idx].as_mut() {
                d.clear();
            }
            Ok(())
        }

        pub fn set_eq(
            &self,
            enabled: bool,
            gains: Vec<f64>,
            auto_headroom: bool,
            headroom_db: f64,
        ) -> Result<(), String> {
            let mut guard = self.inner.lock().map_err(|_| "Audio lock poisoned".to_string())?;
            let mut fixed = [0.0_f64; 10];
            for (i, g) in gains.iter().take(10).enumerate() {
                fixed[i] = clamp_gain_db(*g);
            }
            guard.eq = EqSettings {
                enabled,
                gains: fixed,
                auto_headroom,
                headroom_db: if headroom_db.is_finite() {
                    headroom_db.max(0.0)
                } else {
                    0.0
                },
            };
            let eq_snapshot = guard.eq.clone();
            for slot in guard.decks.iter_mut() {
                if let Some(d) = slot.as_mut() {
                    d.apply_eq(&eq_snapshot);
                }
            }
            Ok(())
        }

        pub fn set_headroom(&self, headroom_db: f64) -> Result<(), String> {
            let mut guard = self.inner.lock().map_err(|_| "Audio lock poisoned".to_string())?;
            guard.eq.headroom_db = if headroom_db.is_finite() {
                headroom_db.max(0.0)
            } else {
                0.0
            };
            let eq_snapshot = guard.eq.clone();
            for slot in guard.decks.iter_mut() {
                if let Some(d) = slot.as_mut() {
                    d.apply_eq(&eq_snapshot);
                }
            }
            Ok(())
        }

        pub fn set_sink(&self, device: String) -> Result<(), String> {
            let mut guard = self.inner.lock().map_err(|_| "Audio lock poisoned".to_string())?;
            if guard.sink_device == device {
                return Ok(());
            }
            guard.sink_device = device.clone();
            for slot in guard.decks.iter_mut() {
                if let Some(d) = slot.as_mut() {
                    d.set_sink(&device);
                }
            }
            Ok(())
        }

        pub fn shutdown(&self) {
            self.stop.store(true, Ordering::SeqCst);
            for slot in &self.fast_vol {
                if let Ok(mut fv) = slot.lock() {
                    fv.1 = None;
                }
            }
            if let Ok(mut guard) = self.inner.lock() {
                for slot in guard.decks.iter_mut() {
                    if let Some(d) = slot.take() {
                        let _ = d.playbin.set_state(gst::State::Null);
                    }
                }
            }
            if let Ok(mut w) = self.worker.lock() {
                if let Some(h) = w.take() {
                    let _ = h.join();
                }
            }
        }
    }

    impl Drop for LinuxAudioManager {
        fn drop(&mut self) {
            self.shutdown();
        }
    }

    #[tauri::command]
    pub async fn linux_audio_load(
        window: Window,
        state: State<'_, AppState>,
        deck: u8,
        url: String,
        autoplay: Option<bool>,
        start_position: Option<f64>,
    ) -> Result<(), String> {
        require_main_window(&window)?;
        let mgr = Arc::clone(&state.linux_audio);
        let auto = autoplay.unwrap_or(false);
        tokio::task::spawn_blocking(move || mgr.load(deck, &url, auto, start_position))
            .await
            .map_err(|e| format!("linux_audio_load join error: {e}"))?
    }

    #[tauri::command]
    pub async fn linux_audio_play(
        window: Window,
        state: State<'_, AppState>,
        deck: u8,
    ) -> Result<(), String> {
        require_main_window(&window)?;
        let mgr = Arc::clone(&state.linux_audio);
        tokio::task::spawn_blocking(move || mgr.play(deck))
            .await
            .map_err(|e| format!("linux_audio_play join error: {e}"))?
    }

    #[tauri::command]
    pub async fn linux_audio_pause(
        window: Window,
        state: State<'_, AppState>,
        deck: u8,
    ) -> Result<(), String> {
        require_main_window(&window)?;
        let mgr = Arc::clone(&state.linux_audio);
        tokio::task::spawn_blocking(move || mgr.pause(deck))
            .await
            .map_err(|e| format!("linux_audio_pause join error: {e}"))?
    }

    #[tauri::command]
    pub async fn linux_audio_seek(
        window: Window,
        state: State<'_, AppState>,
        deck: u8,
        position: f64,
    ) -> Result<(), String> {
        require_main_window(&window)?;
        let mgr = Arc::clone(&state.linux_audio);
        tokio::task::spawn_blocking(move || mgr.seek(deck, position))
            .await
            .map_err(|e| format!("linux_audio_seek join error: {e}"))?
    }

    #[tauri::command]
    pub fn linux_audio_set_volume(
        window: Window,
        state: State<'_, AppState>,
        deck: u8,
        volume: f64,
    ) -> Result<(), String> {
        require_main_window(&window)?;
        state.linux_audio.set_volume(deck, volume)
    }

    #[tauri::command]
    pub fn linux_audio_set_rate(
        window: Window,
        state: State<'_, AppState>,
        deck: u8,
        rate: f64,
    ) -> Result<(), String> {
        require_main_window(&window)?;
        state.linux_audio.set_rate(deck, rate)
    }

    #[tauri::command]
    pub async fn linux_audio_clear(
        window: Window,
        state: State<'_, AppState>,
        deck: u8,
    ) -> Result<(), String> {
        require_main_window(&window)?;
        let mgr = Arc::clone(&state.linux_audio);
        tokio::task::spawn_blocking(move || mgr.clear(deck))
            .await
            .map_err(|e| format!("linux_audio_clear join error: {e}"))?
    }

    #[tauri::command]
    pub fn linux_audio_set_eq(
        window: Window,
        state: State<'_, AppState>,
        enabled: bool,
        gains: Vec<f64>,
        auto_headroom: bool,
        headroom_db: f64,
    ) -> Result<(), String> {
        require_main_window(&window)?;
        state
            .linux_audio
            .set_eq(enabled, gains, auto_headroom, headroom_db)
    }

    #[tauri::command]
    pub fn linux_audio_set_headroom(
        window: Window,
        state: State<'_, AppState>,
        headroom_db: f64,
    ) -> Result<(), String> {
        require_main_window(&window)?;
        state.linux_audio.set_headroom(headroom_db)
    }

    #[tauri::command]
    pub fn linux_audio_set_sink(
        window: Window,
        state: State<'_, AppState>,
        sink_id: String,
    ) -> Result<(), String> {
        require_main_window(&window)?;
        state.linux_audio.set_sink(sink_id)
    }

    /// Smoke-test helper used by unit tests to verify the real GStreamer pipeline
    /// constructs, links, configures 10-band EQ, prerolls, seeks, and shuts down cleanly.
    #[cfg(test)]
    pub(super) fn run_pipeline_eq_smoke(wav_uri: &str) -> Result<f64, String> {
        let mut eq_cfg = EqSettings {
            enabled: true,
            gains: [6.0, 5.0, 4.0, 2.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            auto_headroom: true,
            headroom_db: 6.0,
        };
        let mut deck = DeckPipeline::new(0, &eq_cfg, "", true)?;
        deck.set_volume(0.5);
        deck.load(wav_uri, false, None)?;
        let (res, _, _) = deck.playbin.state(gst::ClockTime::from_seconds(5));
        res.map_err(|e| format!("preroll state failed: {e:?}"))?;
        let dur = deck.query_duration_sec().unwrap_or(0.0);
        // Live EQ update while prerolled must succeed cleanly.
        eq_cfg.gains = [0.0; 10];
        deck.apply_eq(&eq_cfg);
        deck.prerolled = true;
        deck.seek(0.25);
        let _ = deck.playbin.state(gst::ClockTime::from_seconds(2));
        deck.clear();
        Ok(dur)
    }
}

#[cfg(not(target_os = "linux"))]
mod imp {
    use std::sync::Arc;
    use tauri::{AppHandle, State, Window};

    use crate::{require_main_window, AppState};

    pub struct LinuxAudioManager;

    impl LinuxAudioManager {
        pub fn new(_app: AppHandle) -> Arc<Self> {
            Arc::new(Self)
        }
        pub fn shutdown(&self) {}
    }

    #[tauri::command]
    pub async fn linux_audio_load(
        window: Window,
        _state: State<'_, AppState>,
        _deck: u8,
        _url: String,
        _autoplay: Option<bool>,
        _start_position: Option<f64>,
    ) -> Result<(), String> {
        require_main_window(&window)?;
        Err("Linux native audio is only available on Linux".to_string())
    }
    #[tauri::command]
    pub async fn linux_audio_play(window: Window, _state: State<'_, AppState>, _deck: u8) -> Result<(), String> {
        require_main_window(&window)?;
        Err("Linux native audio is only available on Linux".to_string())
    }
    #[tauri::command]
    pub async fn linux_audio_pause(window: Window, _state: State<'_, AppState>, _deck: u8) -> Result<(), String> {
        require_main_window(&window)?;
        Ok(())
    }
    #[tauri::command]
    pub async fn linux_audio_seek(window: Window, _state: State<'_, AppState>, _deck: u8, _position: f64) -> Result<(), String> {
        require_main_window(&window)?;
        Ok(())
    }
    #[tauri::command]
    pub fn linux_audio_set_volume(window: Window, _state: State<'_, AppState>, _deck: u8, _volume: f64) -> Result<(), String> {
        require_main_window(&window)?;
        Ok(())
    }
    #[tauri::command]
    pub fn linux_audio_set_rate(window: Window, _state: State<'_, AppState>, _deck: u8, _rate: f64) -> Result<(), String> {
        require_main_window(&window)?;
        Ok(())
    }
    #[tauri::command]
    pub async fn linux_audio_clear(window: Window, _state: State<'_, AppState>, _deck: u8) -> Result<(), String> {
        require_main_window(&window)?;
        Ok(())
    }
    #[tauri::command]
    pub fn linux_audio_set_eq(
        window: Window,
        _state: State<'_, AppState>,
        _enabled: bool,
        _gains: Vec<f64>,
        _auto_headroom: bool,
        _headroom_db: f64,
    ) -> Result<(), String> {
        require_main_window(&window)?;
        Ok(())
    }
    #[tauri::command]
    pub fn linux_audio_set_headroom(window: Window, _state: State<'_, AppState>, _headroom_db: f64) -> Result<(), String> {
        require_main_window(&window)?;
        Ok(())
    }
    #[tauri::command]
    pub fn linux_audio_set_sink(window: Window, _state: State<'_, AppState>, _sink_id: String) -> Result<(), String> {
        require_main_window(&window)?;
        Ok(())
    }
}

pub use imp::*;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamps_eq_gains_and_computes_octave_bandwidths() {
        assert_eq!(clamp_gain_db(6.0), 6.0);
        assert_eq!(clamp_gain_db(30.0), 12.0);
        assert_eq!(clamp_gain_db(-40.0), -24.0);
        assert_eq!(clamp_gain_db(f64::NAN), 0.0);

        let bw = eq_band_bandwidth_hz(1000.0);
        assert!((bw - 707.106).abs() < 0.01);
        assert!((linear_gain_from_db(-6.0) - 0.50118).abs() < 0.001);
        assert_eq!(linear_gain_from_db(f64::INFINITY), 1.0);
    }

    #[test]
    fn validates_only_loopback_and_file_audio_urls() {
        assert!(validate_deck_url("http://127.0.0.1:43210/?id=abc").is_ok());
        assert!(validate_deck_url("http://localhost:43210/?lid=xyz").is_ok());
        assert!(validate_deck_url("file:///tmp/song.wav").is_ok());
        assert!(validate_deck_url("https://evil.example/song.mp3").is_err());
        assert!(validate_deck_url("http://192.168.1.5:8000/a.mp3").is_err());
        assert!(validate_deck_url("").is_err());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn gstreamer_playbin_with_10band_eq_prerolls_seeks_and_clears() {
        // Generate a tiny 1-second 48 kHz stereo WAV in temp dir.
        let sr = 48_000u32;
        let samples = sr as usize;
        let data_len = (samples * 4) as u32;
        let mut wav = Vec::with_capacity(44 + data_len as usize);
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(36 + data_len).to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&2u16.to_le_bytes());
        wav.extend_from_slice(&sr.to_le_bytes());
        wav.extend_from_slice(&(sr * 4).to_le_bytes());
        wav.extend_from_slice(&4u16.to_le_bytes());
        wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&data_len.to_le_bytes());
        wav.resize(44 + data_len as usize, 0);

        let path = std::env::temp_dir().join(format!(
            "ritmo-gst-unit-{}.wav",
            std::process::id()
        ));
        std::fs::write(&path, &wav).expect("write temp wav");
        let uri = url::Url::from_file_path(&path).unwrap().to_string();
        let res = imp::run_pipeline_eq_smoke(&uri);
        let _ = std::fs::remove_file(&path);

        let dur = res.expect("GStreamer 10-band EQ pipeline smoke test failed");
        assert!(
            (dur - 1.0).abs() < 0.05,
            "expected ~1.0s WAV duration, got {dur}"
        );
    }
}
