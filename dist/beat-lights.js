(() => {
  "use strict";

  const canvas = document.getElementById("beat-canvas");
  const button = document.getElementById("beat-open");
  if (!canvas || !button) return;

  const ctx = canvas.getContext("2d", { alpha: true });
  const bridge = () => window.RIDE_BRIDGE;
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

  let active = false;
  let rafId = 0;
  let width = 0;
  let height = 0;
  let dpr = 1;

  // Web Audio API (connected lazily on user toggle so normal mode is 100% untouched)
  let audioCtx = null;
  let analyser = null;
  let freqData = null;
  let mediaSourceConnected = false;

  // Beat & flow state
  let smoothBass = 0;
  let smoothMid = 0;
  let smoothTreble = 0;
  let avgBass = 0.15;
  let lastBeatTime = 0;
  let hueBase = 190;
  let flowPhase = 0;

  const shockwaves = [];
  const streaks = Array.from({ length: 88 }, (_, i) => makeStreak(i, true));

  function makeStreak(seed, randomProgress = false) {
    const angle = (seed / 88) * Math.PI * 2 + (Math.random() - 0.5) * 0.25;
    return {
      angle,
      progress: randomProgress ? Math.random() : 0.02 + Math.random() * 0.06,
      speed: 0.28 + Math.random() * 0.55,
      size: 1.3 + Math.random() * 2.6,
      hueOffset: Math.random() * 140,
      curve: (Math.random() - 0.5) * 0.45
    };
  }

  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    width = canvas.clientWidth || window.innerWidth;
    height = canvas.clientHeight || window.innerHeight;
    canvas.width = Math.max(1, Math.floor(width * dpr));
    canvas.height = Math.max(1, Math.floor(height * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function ensureAudioAnalyser() {
    const b = bridge();
    if (!b?.audio) return;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    try {
      if (!audioCtx) audioCtx = new AudioCtx();
      if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
      if (!mediaSourceConnected) {
        const source = audioCtx.createMediaElementSource(b.audio);
        analyser = audioCtx.createAnalyser();
        analyser.fftSize = 512;
        analyser.smoothingTimeConstant = 0.78;
        source.connect(analyser);
        analyser.connect(audioCtx.destination);
        freqData = new Uint8Array(analyser.frequencyBinCount);
        mediaSourceConnected = true;
      }
    } catch {
      // Fallback to synced beat synthesis if Web Audio cannot attach.
    }
  }

  function hashTrack(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return Math.abs(h);
  }

  function bandAverage(arr, start, end) {
    let sum = 0;
    const clampedEnd = Math.min(arr.length, end);
    for (let i = start; i < clampedEnd; i++) sum += arr[i];
    return sum / Math.max(1, (clampedEnd - start) * 255);
  }

  function sampleEnergy(now) {
    const state = bridge()?.getState() || { playing: false, source: "idle", track: null, position: 0, positionAt: now };

    if (state.source === "local" && analyser && freqData && state.playing) {
      if (audioCtx?.state === "suspended") audioCtx.resume().catch(() => {});
      analyser.getByteFrequencyData(freqData);
      const bass = bandAverage(freqData, 1, 9);
      const mid = bandAverage(freqData, 9, 44);
      const treble = bandAverage(freqData, 44, 150);
      if (bass + mid + treble > 0.015) {
        return { bass: Math.min(1, bass * 1.35), mid: Math.min(1, mid * 1.45), treble: Math.min(1, treble * 1.65), active: true };
      }
    }

    if (!state.playing) {
      const idle = 0.08 + 0.04 * Math.sin(now * 0.0014);
      return { bass: idle, mid: idle * 1.1, treble: idle * 0.7, active: false };
    }

    // Synced beat & phrase flow for YouTube / SoundCloud / buffered streams
    const songTime = Math.max(0, state.position + (now - state.positionAt) / 1000);
    const genre = state.track?.genre || "Road Trip";
    const seed = hashTrack(state.track?.title || "Himalayas");
    const baseBpm = genre === "Energy" ? 124 + (seed % 11) : genre === "Vibe" ? 84 + (seed % 12) : 108 + (seed % 12);
    const beatPos = (songTime * baseBpm) / 60;
    const beatFrac = beatPos % 1;
    const barFrac = (beatPos / 4) % 1;

    // Kick on every beat, brighter accent on offbeats/backbeats, phrase swell across 8 bars
    const kick = Math.pow(Math.max(0, 1 - beatFrac * 2.8), 2.1);
    const snare = Math.pow(Math.max(0, 1 - ((beatFrac + 0.5) % 1) * 3.4), 2.4) * 0.55;
    const phrase = 0.62 + 0.38 * Math.sin(songTime * 0.34 + (seed % 7));
    const dropBoost = genre === "Energy" ? 1.12 : genre === "Road Trip" ? 1.0 : 0.85;

    return {
      bass: Math.min(1, (0.18 + kick * 0.78 * phrase) * dropBoost),
      mid: Math.min(1, (0.24 + (0.5 + 0.5 * Math.sin(barFrac * Math.PI * 2)) * 0.45 + snare * 0.45) * phrase),
      treble: Math.min(1, 0.16 + snare * 0.65 + (0.5 + 0.5 * Math.cos(beatPos * Math.PI * 2)) * 0.32 * phrase),
      active: true
    };
  }

  function spawnShockwave(hue, power) {
    if (shockwaves.length > 7) shockwaves.shift();
    shockwaves.push({
      radius: 10,
      alpha: 0.55 + power * 0.42,
      hue,
      lineWidth: 2.2 + power * 5.5,
      speed: 320 + power * 420
    });
  }

  function drawAurora(cx, cy, t, bass, mid, treble) {
    const ribbons = 4;
    for (let r = 0; r < ribbons; r++) {
      const yBase = height * (0.16 + r * 0.085);
      const amp = (18 + r * 9) * (0.65 + mid * 1.45);
      const ribbonHue = (hueBase + r * 54 + Math.sin(t * 0.4 + r) * 28) % 360;
      const alpha = (0.16 + mid * 0.24 + bass * 0.14) * (1 - r * 0.12);

      const grad = ctx.createLinearGradient(0, yBase - amp * 2.2, 0, yBase + amp * 1.4);
      grad.addColorStop(0, `hsla(${ribbonHue}, 95%, 65%, 0)`);
      grad.addColorStop(0.45, `hsla(${ribbonHue}, 96%, 62%, ${alpha})`);
      grad.addColorStop(0.75, `hsla(${(ribbonHue + 48) % 360}, 95%, 58%, ${alpha * 0.65})`);
      grad.addColorStop(1, `hsla(${(ribbonHue + 80) % 360}, 90%, 50%, 0)`);

      ctx.beginPath();
      const steps = 28;
      for (let s = 0; s <= steps; s++) {
        const u = s / steps;
        const x = u * width;
        const wave =
          Math.sin(u * 5.2 + flowPhase * (0.9 + r * 0.15) + r * 1.4) * amp +
          Math.cos(u * 9.5 - flowPhase * 0.65 + r) * (amp * 0.42 * (0.5 + treble));
        const y = yBase + wave;
        if (s === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.lineTo(width, yBase - amp * 2.8 - bass * 55);
      ctx.lineTo(0, yBase - amp * 2.8 - bass * 55);
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.fill();

      // Glowing crest line along each aurora ribbon
      ctx.beginPath();
      for (let s = 0; s <= steps; s++) {
        const u = s / steps;
        const x = u * width;
        const wave =
          Math.sin(u * 5.2 + flowPhase * (0.9 + r * 0.15) + r * 1.4) * amp +
          Math.cos(u * 9.5 - flowPhase * 0.65 + r) * (amp * 0.42 * (0.5 + treble));
        const y = yBase + wave;
        if (s === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = `hsla(${(ribbonHue + 20) % 360}, 100%, 74%, ${0.22 + bass * 0.45})`;
      ctx.lineWidth = 1.6 + bass * 2.6;
      ctx.stroke();
    }
  }

  function drawBeamsAndHalo(cx, cy, t, bass, mid, treble) {
    const maxR = Math.max(width, height) * 0.65;
    const haloR = maxR * (0.28 + bass * 0.24);
    const halo = ctx.createRadialGradient(cx, cy, 4, cx, cy, haloR);
    halo.addColorStop(0, `hsla(${hueBase}, 100%, 76%, ${0.26 + bass * 0.42})`);
    halo.addColorStop(0.35, `hsla(${(hueBase + 62) % 360}, 95%, 60%, ${0.14 + mid * 0.24})`);
    halo.addColorStop(1, "hsla(0, 0%, 0%, 0)");
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(cx, cy, haloR, 0, Math.PI * 2);
    ctx.fill();

    // Sweeping laser fans rising from behind the Himalayan horizon
    const beamCount = 7;
    for (let i = 0; i < beamCount; i++) {
      const spread = -Math.PI * 0.88 + (i / (beamCount - 1)) * Math.PI * 0.76;
      const sway = Math.sin(flowPhase * 0.55 + i * 1.1) * 0.14;
      const angle = spread + sway;
      const len = maxR * (0.62 + bass * 0.34 + (i % 2) * treble * 0.18);
      const beamWidth = 0.045 + mid * 0.055;
      const bHue = (hueBase + i * 42) % 360;

      const grad = ctx.createRadialGradient(cx, cy, 10, cx, cy, len);
      grad.addColorStop(0, `hsla(${bHue}, 100%, 72%, ${0.14 + bass * 0.22})`);
      grad.addColorStop(1, `hsla(${bHue}, 100%, 55%, 0)`);

      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, len, angle - beamWidth, angle + beamWidth);
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.fill();
    }
  }

  function drawShockwaves(dt, cx, cy) {
    const maxDist = Math.hypot(width, height) * 0.72;
    for (let i = shockwaves.length - 1; i >= 0; i--) {
      const sw = shockwaves[i];
      sw.radius += sw.speed * dt;
      sw.alpha *= Math.pow(0.28, dt);
      if (sw.radius > maxDist || sw.alpha < 0.015) {
        shockwaves.splice(i, 1);
        continue;
      }
      ctx.beginPath();
      ctx.ellipse(cx, cy, sw.radius, sw.radius * 0.62, 0, 0, Math.PI * 2);
      ctx.strokeStyle = `hsla(${sw.hue}, 100%, 70%, ${sw.alpha})`;
      ctx.lineWidth = sw.lineWidth;
      ctx.stroke();

      ctx.beginPath();
      ctx.ellipse(cx, cy, sw.radius * 0.88, sw.radius * 0.54, 0, 0, Math.PI * 2);
      ctx.strokeStyle = `hsla(${(sw.hue + 90) % 360}, 100%, 76%, ${sw.alpha * 0.45})`;
      ctx.lineWidth = Math.max(1, sw.lineWidth * 0.45);
      ctx.stroke();
    }
  }

  function drawFlowStreaks(dt, cx, cy, bass, mid, treble) {
    const maxR = Math.hypot(width, height) * 0.62;
    const speedBoost = 0.45 + bass * 2.1 + mid * 0.9;
    for (let i = 0; i < streaks.length; i++) {
      const st = streaks[i];
      const prevProg = st.progress;
      st.progress += st.speed * speedBoost * dt * (0.4 + st.progress * 1.8);
      if (st.progress >= 1) {
        streaks[i] = makeStreak(i, false);
        continue;
      }
      const swirl = st.curve * Math.sin(flowPhase * 0.8 + st.progress * 4) * (0.4 + mid);
      const a1 = st.angle + swirl * 0.5;
      const a2 = st.angle + swirl;
      const r1 = Math.pow(prevProg, 1.45) * maxR;
      const r2 = Math.pow(st.progress, 1.45) * maxR;

      const x1 = cx + Math.cos(a1) * r1;
      const y1 = cy + Math.sin(a1) * r1 * 0.72;
      const x2 = cx + Math.cos(a2) * r2;
      const y2 = cy + Math.sin(a2) * r2 * 0.72;

      const alpha = Math.sin(st.progress * Math.PI) * (0.28 + treble * 0.5 + bass * 0.32);
      const sHue = (hueBase + st.hueOffset) % 360;

      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.strokeStyle = `hsla(${sHue}, 100%, 72%, ${alpha})`;
      ctx.lineWidth = st.size * (0.55 + st.progress * 1.4 + bass * 0.9);
      ctx.lineCap = "round";
      ctx.stroke();
    }
  }

  let prevTime = performance.now();
  function frame(now) {
    if (!active) return;
    const dt = Math.min(0.05, Math.max(0.004, (now - prevTime) / 1000));
    prevTime = now;

    const energy = sampleEnergy(now);
    smoothBass += (energy.bass - smoothBass) * 0.28;
    smoothMid += (energy.mid - smoothMid) * 0.18;
    smoothTreble += (energy.treble - smoothTreble) * 0.24;
    avgBass += (smoothBass - avgBass) * 0.04;

    hueBase = (hueBase + dt * (18 + smoothMid * 46 + smoothBass * 42)) % 360;
    flowPhase += dt * (1.2 + smoothMid * 2.4 + smoothBass * 1.6);

    // Trigger beat shockwave on bass transient peak
    if (!reducedMotion.matches && energy.active && smoothBass > avgBass * 1.18 + 0.14 && now - lastBeatTime > 210) {
      lastBeatTime = now;
      spawnShockwave((hueBase + 35) % 360, smoothBass);
    }

    document.body.style.setProperty("--beat-hue", String(Math.round(hueBase)));
    document.body.style.setProperty("--beat-hue2", String(Math.round((hueBase + 130) % 360)));
    document.body.style.setProperty("--beat-energy", smoothBass.toFixed(3));

    ctx.clearRect(0, 0, width, height);
    ctx.save();
    ctx.globalCompositeOperation = "lighter";

    const cx = width * 0.5;
    const cy = height * 0.44;

    drawBeamsAndHalo(cx, cy, now * 0.001, smoothBass, smoothMid, smoothTreble);
    drawAurora(cx, cy, now * 0.001, smoothBass, smoothMid, smoothTreble);
    if (!reducedMotion.matches) {
      drawShockwaves(dt, cx, cy);
      drawFlowStreaks(dt, cx, cy, smoothBass, smoothMid, smoothTreble);
    }

    ctx.restore();
    rafId = requestAnimationFrame(frame);
  }

  function setBeatMode(on) {
    active = on;
    document.body.classList.toggle("beat-lights", on);
    button.setAttribute("aria-pressed", String(on));
    button.title = on ? "Exit beat lights mode" : "Beat lights mode";
    button.setAttribute("aria-label", on ? "Exit beat lights mode" : "Enter beat lights mode");
    if (on) {
      canvas.hidden = false;
      resize();
      ensureAudioAnalyser();
      prevTime = performance.now();
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(frame);
    } else {
      cancelAnimationFrame(rafId);
      rafId = 0;
      shockwaves.length = 0;
      ctx.clearRect(0, 0, width, height);
      canvas.hidden = true;
      document.body.style.removeProperty("--beat-hue");
      document.body.style.removeProperty("--beat-hue2");
      document.body.style.removeProperty("--beat-energy");
    }
  }

  button.addEventListener("click", () => setBeatMode(!active));
  window.addEventListener("resize", () => { if (active) resize(); });
})();
