(function () {
  const IS_MAC = /Mac/i.test(navigator.platform || "");
  let rec = null;
  let recId = null;
  let writes = Promise.resolve();
  let ctx = null;
  let tracks = [];
  let active = false;
  let levelTimer = null;
  const log = (m, k) => { try { window.__recLog ? window.__recLog(m, k) : console.log("[rec]", m); } catch {} };

  const TUNE = () => ({ fps: 15, maxW: 1920, maxH: 1080, bps: 3000000, codecs: ["vp8,opus", "vp8", "vp9,opus"], ...(window.__recTune || {}) });

  function pickMime() {
    const c = [...TUNE().codecs.map((x) => "video/webm;codecs=" + x), "video/webm"];
    for (const m of c) { try { if (window.MediaRecorder && MediaRecorder.isTypeSupported(m)) return m; } catch {} }
    return "video/webm";
  }

  async function getScreenVideoTrack() {
    if (navigator.mediaDevices.getDisplayMedia) {
      try {
        const T = TUNE();
        const s = await navigator.mediaDevices.getDisplayMedia({
          video: { frameRate: { ideal: T.fps, max: T.fps }, width: { max: T.maxW }, height: { max: T.maxH } },
          audio: false,
        });
        s.getAudioTracks().forEach((t) => t.stop());
        const vt = s.getVideoTracks()[0];
        if (vt) {
          tracks.push(s);
          log("recording video: display capture");
          return steady(vt);
        }
        s.getTracks().forEach((t) => t.stop());
      } catch (e) { log("recording video: display capture unavailable (" + e.message + "), using desktop capture"); }
    }
    const id = window.api.getDesktopSourceId ? await window.api.getDesktopSourceId() : null;
    if (!id) throw new Error("no screen source");
    const s = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { mandatory: { chromeMediaSource: "desktop", chromeMediaSourceId: id, maxFrameRate: TUNE().fps, maxWidth: TUNE().maxW, maxHeight: TUNE().maxH } },
    });
    tracks.push(s);
    return steady(s.getVideoTracks()[0]);
  }

  function steady(vt) {
    if (!IS_MAC || !vt || !window.steadyVideoTrack) return vt;
    const st = window.steadyVideoTrack(vt, { idleMs: 1000 });
    if (st !== vt) tracks.push(new MediaStream([st]));
    return st;
  }

  let mixDest = null;
  let sysTap = null;
  let micTap = null;
  let micGain = null;

  function tap(node) {
    const a = ctx.createAnalyser();
    a.fftSize = 2048;
    node.connect(a);
    return a;
  }

  async function addSystemAudio(cfg) {
    if (cfg.captureSystem === false) return;
    if (IS_MAC) {
      if (window.__macLoopbackStream) {
        try {
          const src = ctx.createMediaStreamSource(window.__macLoopbackStream);
          src.connect(mixDest);
          sysTap = tap(src);
          log("recording system audio: loopback device");
        } catch (e) { log("recording system audio (loopback device) failed: " + e.message, "err"); }
        return;
      }
      try {
        await ctx.audioWorklet.addModule("pcm-feed-worklet.js");
        const feed = new AudioWorkletNode(ctx, "pcm-feed", { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1], processorOptions: { inRate: 16000 } });
        feed.connect(mixDest);
        sysTap = tap(feed);
        window.__macRecSub = (buf) => { try { feed.port.postMessage(buf); } catch {} };
        log("recording system audio: macOS helper");
      } catch (e) { log("recording system audio (mac) failed: " + e.message, "err"); }
      return;
    }
    try {
      const id = await window.api.getDesktopSourceId();
      const s = await navigator.mediaDevices.getUserMedia({
        audio: { mandatory: { chromeMediaSource: "desktop", chromeMediaSourceId: id } },
        video: { mandatory: { chromeMediaSource: "desktop", chromeMediaSourceId: id, maxWidth: 1, maxHeight: 1, maxFrameRate: 1 } },
      });
      tracks.push(s);
      s.getVideoTracks().forEach((t) => t.stop());
      const at = s.getAudioTracks()[0];
      if (at) {
        const src = ctx.createMediaStreamSource(new MediaStream([at]));
        src.connect(mixDest);
        sysTap = tap(src);
        log("recording system audio: loopback");
      }
    } catch (e) { log("recording system audio (loopback) unavailable: " + e.message); }
  }

  async function addMicAudio(cfg) {
    try {
      if (window.api.getMicPermission) {
        const perm = await window.api.getMicPermission();
        if (perm === "denied" || perm === "restricted") { log("recording microphone unavailable: access is blocked", "err"); return; }
      }
      const base = { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 };
      const audio = cfg.micDeviceId ? { ...base, deviceId: { exact: cfg.micDeviceId } } : base;
      let s;
      try { s = await navigator.mediaDevices.getUserMedia({ audio, video: false }); }
      catch (e) {
        if (!cfg.micDeviceId) throw e;
        s = await navigator.mediaDevices.getUserMedia({ audio: base, video: false });
      }
      tracks.push(s);
      const src = ctx.createMediaStreamSource(s);
      micGain = ctx.createGain();
      micGain.gain.value = 2;
      const limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = -6; limiter.knee.value = 6; limiter.ratio.value = 12;
      limiter.attack.value = 0.003; limiter.release.value = 0.25;
      src.connect(micGain).connect(limiter).connect(mixDest);
      micTap = tap(src);
      log("recording microphone");
    } catch (e) {
      log("recording microphone unavailable: " + e.message, "err");
      try { if (window.__recToast) window.__recToast("The microphone could not be recorded: " + e.message); } catch {}
    }
  }

  function startLevelMatch() {
    if (!micTap || !micGain) return;
    const buf = new Float32Array(2048);
    const rms = (a) => { a.getFloatTimeDomainData(buf); let s = 0; for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i]; return Math.sqrt(s / buf.length); };
    const FLOOR = 0.006;
    const TARGET = 0.08;
    let mic = 0, sys = 0;
    levelTimer = setInterval(() => {
      if (!ctx || !micGain) return;
      const m = rms(micTap), s = sysTap ? rms(sysTap) : 0;
      if (m > FLOOR) mic = mic ? mic * 0.9 + m * 0.1 : m;
      if (s > FLOOR) sys = sys ? sys * 0.9 + s * 0.1 : s;
      if (!mic) return;
      const want = Math.max(0.5, Math.min(12, (sys || TARGET) / mic));
      const g = micGain.gain.value;
      micGain.gain.setTargetAtTime(g + (want - g) * 0.15, ctx.currentTime, 0.2);
    }, 250);
  }

  window.startRecording = async function startRecording(force) {
    if (active) return;
    let cfg = {};
    try { cfg = (await window.api.getTranscriptionConfig()) || {}; } catch {}
    if (!force && cfg.recordSession === false) return;
    active = true;
    tracks = [];
    try {
      let videoTrack = null;
      try { videoTrack = await getScreenVideoTrack(); }
      catch (e) {
        log("recording the screen unavailable (" + e.message + "); recording audio only", "err");
        try { if (window.__recToast) window.__recToast("The screen can't be recorded (allow Ace under Screen Recording in System Settings, then reopen it). Recording audio only."); } catch {}
      }
      ctx = new AudioContext();
      mixDest = ctx.createMediaStreamDestination();
      await addSystemAudio(cfg);
      await addMicAudio(cfg);
      startLevelMatch();
      const audioTrack = mixDest.stream.getAudioTracks()[0];
      const streamTracks = videoTrack ? [videoTrack] : [];
      if (audioTrack) streamTracks.push(audioTrack);
      if (!streamTracks.length) throw new Error("nothing to record");
      const begun = await window.api.recBegin();
      if (!begun || !begun.ok) throw new Error((begun && begun.error) || "the recording file could not be created");
      recId = begun.id;
      const id = recId;
      writes = Promise.resolve();
      const recOpts = videoTrack
        ? { mimeType: pickMime(), videoBitsPerSecond: TUNE().bps, audioBitsPerSecond: 128000, videoKeyFrameIntervalDuration: 2000 }
        : { mimeType: "audio/webm", audioBitsPerSecond: 128000 };
      rec = new MediaRecorder(new MediaStream(streamTracks), recOpts);
      rec.ondataavailable = (e) => {
        if (!e.data || !e.data.size) return;
        writes = writes.then(() => e.data.arrayBuffer()).then((b) => window.api.recChunk(id, b)).catch(() => {});
      };
      rec.start(2000);
      try { if (window.__recIndicator) window.__recIndicator(true); } catch {}
      const vs = videoTrack && videoTrack.getSettings ? videoTrack.getSettings() : {};
      log(`recording started (${rec.mimeType || recOpts.mimeType}${videoTrack ? `, ${vs.width || "?"}x${vs.height || "?"} at ${Math.round(vs.frameRate || 0) || "?"} fps` : ", audio only"})`);
    } catch (e) {
      active = false;
      log("recording could not start: " + e.message, "err");
      try { if (window.__recToast) window.__recToast("Screen recording could not start: " + e.message); } catch {}
      cleanup();
    }
  };

  function cleanup() {
    try { if (window.__recIndicator) window.__recIndicator(false); } catch {}
    window.__macRecSub = null;
    if (levelTimer) { clearInterval(levelTimer); levelTimer = null; }
    for (const s of tracks) { try { s.getTracks().forEach((t) => t.stop()); } catch {} }
    tracks = [];
    if (ctx) { try { ctx.close(); } catch {} ctx = null; }
    mixDest = null; sysTap = null; micTap = null; micGain = null;
    rec = null;
    recId = null;
  }

  window.stopRecording = function stopRecording() {
    if (!active) return Promise.resolve();
    active = false;
    const id = recId;
    return new Promise((resolve) => {
      const finish = async () => {
        try {
          await writes;
          const r = id && window.api.recEnd ? await window.api.recEnd(id) : null;
          if (r && r.ok) log("recording stopped; it will be saved with the session when you press End");
          else if (r) log("recording not saved: " + (r.error || "unknown"), "err");
        } catch (e) { log("recording save error: " + e.message, "err"); }
        cleanup();
        resolve();
      };
      if (rec && rec.state !== "inactive") { rec.onstop = finish; try { rec.stop(); } catch { finish(); } }
      else finish();
    });
  };

  window.isRecording = () => active;
})();
