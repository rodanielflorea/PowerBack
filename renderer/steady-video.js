(function () {
  window.steadyVideoTrack = function steadyVideoTrack(track, opts) {
    const idleMs = (opts && opts.idleMs) || 500;
    if (!track || track.kind !== "video") return track;
    if (typeof MediaStreamTrackProcessor !== "function" || typeof MediaStreamTrackGenerator !== "function" || typeof VideoFrame !== "function") return track;
    let proc, gen, reader, writer;
    try {
      proc = new MediaStreamTrackProcessor({ track });
      gen = new MediaStreamTrackGenerator({ kind: "video" });
      reader = proc.readable.getReader();
      writer = gen.writable.getWriter();
    } catch { return track; }
    try { gen.contentHint = track.contentHint || "detail"; } catch {}

    let last = null;
    let lastTs = -1;
    let lastWriteAt = 0;
    let pending = 0;
    let done = false;
    let timer = null;

    const MIN_GAP_US = 5000;
    function emit(frame) {
      if (done || pending > 2) { frame.close(); return; }
      const ts = Math.max(lastTs + MIN_GAP_US, Math.round(performance.now() * 1000));
      let f;
      try { f = new VideoFrame(frame, { timestamp: ts }); } catch { f = null; }
      frame.close();
      if (!f) return;
      lastTs = ts;
      lastWriteAt = performance.now();
      pending++;
      writer.write(f).catch(() => { try { f.close(); } catch {} }).finally(() => { pending--; });
    }

    function repeat() {
      if (done || !last || performance.now() - lastWriteAt < idleMs) return;
      let copy;
      try { copy = last.clone(); } catch { return; }
      emit(copy);
    }

    function finish() {
      if (done) return;
      done = true;
      clearInterval(timer);
      if (last) { try { last.close(); } catch {} last = null; }
      try { reader.cancel(); } catch {}
      try { track.stop(); } catch {}
      const wasLive = gen.readyState === "live";
      try { writer.close().catch(() => {}); } catch {}
      if (wasLive) {
        stopGen();
        try { gen.dispatchEvent(new Event("ended")); } catch {}
      }
    }

    const stopGen = gen.stop.bind(gen);
    gen.stop = () => { stopGen(); finish(); };

    (async () => {
      for (;;) {
        let r;
        try { r = await reader.read(); } catch { break; }
        if (r.done) break;
        const f = r.value;
        if (done) { f.close(); break; }
        if (last) last.close();
        try { last = f.clone(); } catch { last = null; }
        emit(f);
      }
      finish();
    })();
    timer = setInterval(repeat, Math.max(50, Math.round(idleMs / 2)));
    return gen;
  };
})();
