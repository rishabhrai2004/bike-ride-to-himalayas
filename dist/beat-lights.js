(() => {
  "use strict";

  const canvas = document.getElementById("beat-canvas");
  const auraBtn = document.getElementById("beat-open");
  const bassBtn = document.getElementById("bass-open");
  const tapBtn = document.getElementById("tap-beat");
  if (!canvas || !auraBtn || !bassBtn) return;

  const bridge = () => window.RIDE_BRIDGE;
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

  // mode: "off" | "aura" | "bass"
  let mode = "off";
  let rafId = 0;
  let width = 0;
  let height = 0;
  let dpr = 1;
  let videoWasPlaying = false;

  // WebGL state
  let gl = null;
  let program = null;
  let uniforms = null;
  let glFailed = false;

  // Web Audio API (fftSize = 2048 -> ~23.4 Hz/bin so bins 1..5 are pure 23-117Hz sub-bass!)
  let audioCtx = null;
  let analyser = null;
  let freqData = null;
  let mediaSourceConnected = false;

  // Audio-reactive smoothed state
  let smoothBass = 0;
  let smoothMid = 0;
  let smoothTreble = 0;
  let avgBass = 0.14;
  let beatPulse = 0;
  let beatWavePhase = 1.0;
  let lastBeatAt = 0;
  let flowTime = 0;
  let bassStepPhase = 0;

  // Tap-to-Sync state per track for exact YouTube beat locking
  let syncedTrackIndex = -1;
  let tapTimes = [];
  let manualBpm = null;
  let manualAnchorPos = 0;

  const PALETTES = {
    "Road Trip": [
      [0.02, 0.03, 0.08],
      [0.04, 0.56, 0.90],
      [0.08, 0.72, 0.65],
      [0.95, 0.58, 0.14]
    ],
    "Vibe": [
      [0.03, 0.02, 0.08],
      [0.32, 0.24, 0.88],
      [0.72, 0.18, 0.78],
      [0.95, 0.42, 0.56]
    ],
    "Energy": [
      [0.03, 0.02, 0.06],
      [0.48, 0.16, 0.92],
      [0.92, 0.20, 0.56],
      [0.98, 0.54, 0.18]
    ]
  };

  // Electric high-contrast palettes for Bass Reactor Mode
  const BASS_PALETTES = [
    [[0.01, 0.01, 0.03], [0.00, 0.95, 1.00], [1.00, 0.08, 0.62], [1.00, 0.78, 0.05]],
    [[0.01, 0.01, 0.03], [0.58, 0.14, 1.00], [0.00, 1.00, 0.66], [1.00, 0.18, 0.48]],
    [[0.01, 0.01, 0.03], [1.00, 0.16, 0.42], [0.08, 0.88, 1.00], [0.76, 1.00, 0.10]]
  ];

  let curPalette = PALETTES["Road Trip"].map(c => [...c]);

  const VERT_SRC = `
    attribute vec2 a_pos;
    varying vec2 v_uv;
    void main() {
      v_uv = a_pos * 0.5 + 0.5;
      gl_Position = vec4(a_pos, 0.0, 1.0);
    }
  `;

  const FRAG_SRC = `
    precision highp float;
    varying vec2 v_uv;

    uniform vec2 u_res;
    uniform float u_mode;
    uniform float u_time;
    uniform float u_flow;
    uniform float u_bass;
    uniform float u_mid;
    uniform float u_treble;
    uniform float u_beat;
    uniform float u_wave;
    uniform vec3 u_c0;
    uniform vec3 u_c1;
    uniform vec3 u_c2;
    uniform vec3 u_c3;

    vec3 mod289(vec3 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
    vec2 mod289(vec2 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
    vec3 permute(vec3 x) { return mod289(((x * 34.0) + 1.0) * x); }

    float snoise(vec2 v) {
      const vec4 C = vec4(0.211324865405187, 0.366025403784439, -0.577350269189626, 0.024390243902439);
      vec2 i = floor(v + dot(v, C.yy));
      vec2 x0 = v - i + dot(i, C.xx);
      vec2 i1 = (x0.x > x0.y) ? vec2(1.0, 0.0) : vec2(0.0, 1.0);
      vec4 x12 = x0.xyxy + C.xxzz;
      x12.xy -= i1;
      i = mod289(i);
      vec3 p = permute(permute(i.y + vec3(0.0, i1.y, 1.0)) + i.x + vec3(0.0, i1.x, 1.0));
      vec3 m = max(0.5 - vec3(dot(x0, x0), dot(x12.xy, x12.xy), dot(x12.zw, x12.zw)), 0.0);
      m = m * m;
      m = m * m;
      vec3 x = 2.0 * fract(p * C.www) - 1.0;
      vec3 h = abs(x) - 0.5;
      vec3 ox = floor(x + 0.5);
      vec3 a0 = x - ox;
      m *= 1.79284291400159 - 0.85373472095314 * (a0 * a0 + h * h);
      vec3 g;
      g.x = a0.x * x0.x + h.x * x0.y;
      g.yz = a0.yz * x12.xz + h.yz * x12.yw;
      return 130.0 * dot(m, g);
    }

    float fbm(vec2 p) {
      float f = 0.0;
      float amp = 0.52;
      mat2 rot = mat2(0.80, 0.60, -0.60, 0.80);
      for (int i = 0; i < 4; i++) {
        f += amp * snoise(p);
        p = rot * p * 2.02;
        amp *= 0.5;
      }
      return f;
    }

    float hash12(vec2 p) {
      vec3 p3 = fract(vec3(p.xyx) * 0.1031);
      p3 += dot(p3, p3.yzx + 33.33);
      return fract((p3.x + p3.y) * p3.z);
    }

    vec3 renderAura(vec2 p) {
      float t = u_flow * 0.22;
      vec2 q = vec2(
        fbm(p * 1.15 + vec2(t * 0.42, -t * 0.28)),
        fbm(p * 1.15 + vec2(-t * 0.31, t * 0.36) + vec2(3.1, 1.7))
      );
      vec2 r = vec2(
        fbm(p * 1.35 + q * (1.25 + u_bass * 0.65) + vec2(t * 0.18, 1.9)),
        fbm(p * 1.35 + q * (1.25 + u_mid * 0.55) + vec2(5.2, -t * 0.22))
      );
      float f = fbm(p * 1.1 + r * (1.15 + u_beat * 0.45));

      vec2 cPos1 = vec2(cos(t * 0.85) * 0.48, sin(t * 0.65) * 0.28);
      vec2 cPos2 = vec2(sin(t * 0.62 + 2.1) * 0.54, cos(t * 0.74 + 1.1) * 0.30);
      vec2 cPos3 = vec2(cos(t * 0.52 + 4.2) * 0.40, sin(t * 0.90 + 3.0) * 0.24);

      vec2 wp = p + r * (0.28 + u_bass * 0.14);
      float w1 = exp(-length(wp - cPos1) * (1.65 - u_bass * 0.35));
      float w2 = exp(-length(wp - cPos2) * (1.75 - u_mid * 0.30));
      float w3 = exp(-length(wp - cPos3) * (1.90 - u_treble * 0.30));

      vec3 mesh = u_c0;
      mesh = mix(mesh, u_c1, clamp(w1 * 0.92 + smoothstep(-0.3, 0.7, f) * 0.35, 0.0, 1.0));
      mesh = mix(mesh, u_c2, clamp(w2 * 0.85 + smoothstep(0.0, 0.8, length(q)) * 0.28, 0.0, 1.0));
      mesh = mix(mesh, u_c3, clamp(w3 * (0.55 + u_beat * 0.40) + smoothstep(0.25, 0.95, f) * 0.25, 0.0, 1.0));

      float fold = pow(clamp(1.0 - abs(f * 1.6 - 0.15), 0.0, 1.0), 4.0);
      mesh += mix(u_c1, u_c3, 0.5) * fold * (0.14 + u_treble * 0.26 + u_beat * 0.18);

      vec3 waveColor = vec3(0.0);
      for (int i = 0; i < 5; i++) {
        float fi = float(i);
        float layerScale = 1.0 - fi * 0.14;
        float speed = u_flow * (0.75 + fi * 0.16);
        float ridgeNoise = snoise(vec2(p.x * (1.4 + fi * 0.45) + speed * 0.35, fi * 2.3 + u_time * 0.08));
        float harmonic = sin(p.x * (2.6 + fi * 1.1) - speed * 1.3 + fi) * (0.045 + u_bass * 0.095);
        float fineRipple = sin(p.x * (7.5 + fi * 2.5) + speed * 2.2) * (0.008 + u_treble * 0.032);
        float envelope = exp(-p.x * p.x * (0.55 + fi * 0.12));
        float yWave = (0.03 * (fi - 2.0) * 0.55) + (harmonic + ridgeNoise * (0.045 + u_mid * 0.065) + fineRipple) * envelope;

        float dist = abs(p.y - yWave);
        float core = (0.0014 + u_bass * 0.0014) / (dist + 0.0016);
        float halo = (0.008 + u_mid * 0.008) / (dist * dist * 24.0 + 0.015);
        float intensity = (core * 0.42 + halo * 0.18) * layerScale * envelope;

        vec3 wCol = mix(u_c1, u_c2, fi / 4.0);
        wCol = mix(wCol, u_c3, 0.28 + 0.25 * sin(fi + u_time * 0.5));
        waveColor += wCol * intensity;
      }

      if (p.y < 0.0) {
        float reflMask = exp(p.y * 5.5) * 0.35;
        float shimmer = 0.75 + 0.25 * snoise(vec2(p.x * 8.0, p.y * 28.0 - u_flow * 2.2));
        waveColor += mix(u_c1, u_c2, 0.5) * reflMask * shimmer * (0.08 + u_bass * 0.18);
      }

      float distCenter = length(p * vec2(0.85, 1.15));
      float waveRadius = u_wave * 1.25;
      float ringDist = abs(distCenter - waveRadius);
      float ringGlow = exp(-ringDist * 18.0) * (1.0 - smoothstep(0.35, 1.0, u_wave)) * (0.28 + u_beat * 0.35);
      vec3 ringCol = mix(u_c2, u_c3, 0.6) * ringGlow;

      return mesh * (0.52 + u_bass * 0.22) + waveColor * 0.65 + ringCol;
    }

    vec3 renderBassReactor(vec2 p) {
      float b = u_bass;
      float k = u_beat;
      float t = u_flow * 0.45;

      vec3 col = vec3(0.008, 0.006, 0.018);

      // 1. 3D Perspective Neon Cyber-Highway Grid (strictly below horizon y = -0.10)
      float horizonY = -0.10;
      if (p.y < horizonY) {
        float depthY = horizonY - p.y;
        float z = 0.32 / (depthY + 0.025);
        float gx = p.x * z * 2.4;
        float gz = z + t * 1.8;

        float lineX = smoothstep(0.055, 0.0, abs(fract(gx) - 0.5));
        float lineZ = smoothstep(0.055, 0.0, abs(fract(gz) - 0.5));
        float grid = max(lineX, lineZ);

        // Bass shockwave sweeping across the 3D highway grid
        float pulseSweep = exp(-abs(depthY - u_wave * 0.48) * 14.0) * (0.2 + k * 1.2);
        float distFade = exp(-depthY * 1.4) * smoothstep(0.0, 0.08, depthY);
        vec3 gridCol = mix(u_c1, u_c2, clamp(0.35 + sin(z * 0.6 - t) * 0.35, 0.0, 1.0));
        col += gridCol * grid * distFade * (0.14 + b * 0.95 + pulseSweep);

        // Subtle highway neon mist right along horizon line
        float hGlow = exp(-depthY * 18.0);
        col += mix(u_c2, u_c3, 0.5) * hGlow * (0.08 + b * 0.55 + k * 0.35);
      }

      // 2. Central 3D Radial Bass Reactor Orb + Polar Spike Corona
      vec2 center = vec2(0.0, 0.07);
      vec2 d = p - center;
      float rad = length(d);
      float ang = atan(d.y, d.x + 1e-6);

      // 24 symmetric radial bass spikes + 8 primary corona rays
      float spikes24 = pow(0.5 + 0.5 * cos(ang * 24.0 + t * 0.7), 5.0);
      float spikes8 = pow(0.5 + 0.5 * cos(ang * 8.0 - t * 0.4), 4.0);
      float coreR = 0.13 + b * 0.085 + k * 0.045;
      float coronaReach = coreR + (0.015 + b * 0.24 + k * 0.14) * spikes24 + (0.01 + b * 0.14) * spikes8;

      // Dark obsidian inner core with vivid iridescent Fresnel rim
      float insideCore = smoothstep(coreR + 0.004, coreR - 0.004, rad);
      float fresnel = pow(clamp(rad / max(0.01, coreR), 0.0, 1.0), 3.6);
      vec3 orbFill = mix(u_c1, u_c2, 0.5 + 0.5 * sin(ang * 2.0 + t));
      col = mix(col, vec3(0.01, 0.01, 0.025) + orbFill * fresnel * (0.45 + b * 1.3 + k * 0.8), insideCore);

      // Sharp glowing reactor ring
      float ringGlow = (0.0025 + b * 0.005) / (abs(rad - coreR) + 0.0024);
      vec3 ringTint = mix(u_c1, u_c3, 0.5 + 0.5 * cos(ang * 3.0 - t * 0.9));
      col += ringTint * ringGlow * (0.35 + b * 1.15 + k * 0.65);

      // Vibrant radial bass corona rays shooting out from the orb
      float outsideMask = smoothstep(coreR - 0.008, coreR + 0.012, rad);
      float spikeMask = smoothstep(coronaReach + 0.03, coronaReach - 0.02, rad);
      float rayGlow = outsideMask * spikeMask * (spikes24 * 0.75 + spikes8 * 0.55);
      vec3 rayTint = mix(u_c2, u_c3, 0.5 + 0.5 * sin(ang * 4.0 + t));
      rayTint = mix(rayTint, u_c1, spikes8 * 0.6);
      col += rayTint * rayGlow * (0.18 + b * 1.45 + k * 0.85);

      // Outer luminous aura bloom around reactor
      float auraBloom = exp(-max(0.0, rad - coreR) * (5.2 - b * 2.4));
      col += mix(u_c1, u_c2, 0.5 + 0.5 * sin(ang + t)) * auraBloom * (0.08 + b * 0.65 + k * 0.45);

      // 3. Expanding Chromatic RGB Shockwave Ring on bass kicks
      float waveR = 0.14 + u_wave * 0.95;
      float disp = 0.016 * (0.3 + k);
      float wR = exp(-abs(rad - (waveR + disp)) * 28.0);
      float wG = exp(-abs(rad - waveR) * 28.0);
      float wB = exp(-abs(rad - (waveR - disp)) * 28.0);
      float wFade = (1.0 - smoothstep(0.20, 1.0, u_wave)) * (0.05 + k * 1.25 + b * 0.30);
      col += (u_c2 * wR + u_c3 * wG + u_c1 * wB) * wFade;

      return col;
    }

    void main() {
      vec2 uv = v_uv;
      float aspect = u_res.x / max(1.0, u_res.y);
      vec2 p = (uv - 0.5) * vec2(aspect, 1.0);

      vec3 col = (u_mode > 0.5) ? renderBassReactor(p) : renderAura(p);

      float vignette = smoothstep(1.32, 0.22, length(p * vec2(0.75, 1.0)));
      col *= 0.42 + 0.68 * vignette;

      col = col / (1.0 + col * 0.34);
      col += (hash12(gl_FragCoord.xy + fract(u_time) * 100.0) - 0.5) * (2.2 / 255.0);

      gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
    }
  `;

  function compileShader(type, src) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  }

  function initWebGL() {
    if (gl || glFailed) return Boolean(gl);
    try {
      gl = canvas.getContext("webgl", { alpha: false, antialias: false, powerPreference: "high-performance" }) ||
           canvas.getContext("experimental-webgl", { alpha: false, antialias: false });
      if (!gl) { glFailed = true; return false; }

      const vs = compileShader(gl.VERTEX_SHADER, VERT_SRC);
      const fs = compileShader(gl.FRAGMENT_SHADER, FRAG_SRC);
      if (!vs || !fs) { glFailed = true; gl = null; return false; }

      program = gl.createProgram();
      gl.attachShader(program, vs);
      gl.attachShader(program, fs);
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        glFailed = true; gl = null; return false;
      }

      gl.useProgram(program);
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      const loc = gl.getAttribLocation(program, "a_pos");
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

      uniforms = {
        res: gl.getUniformLocation(program, "u_res"),
        mode: gl.getUniformLocation(program, "u_mode"),
        time: gl.getUniformLocation(program, "u_time"),
        flow: gl.getUniformLocation(program, "u_flow"),
        bass: gl.getUniformLocation(program, "u_bass"),
        mid: gl.getUniformLocation(program, "u_mid"),
        treble: gl.getUniformLocation(program, "u_treble"),
        beat: gl.getUniformLocation(program, "u_beat"),
        wave: gl.getUniformLocation(program, "u_wave"),
        c0: gl.getUniformLocation(program, "u_c0"),
        c1: gl.getUniformLocation(program, "u_c1"),
        c2: gl.getUniformLocation(program, "u_c2"),
        c3: gl.getUniformLocation(program, "u_c3")
      };
      return true;
    } catch {
      glFailed = true;
      gl = null;
      return false;
    }
  }

  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    width = canvas.clientWidth || window.innerWidth;
    height = canvas.clientHeight || window.innerHeight;
    canvas.width = Math.max(1, Math.floor(width * dpr));
    canvas.height = Math.max(1, Math.floor(height * dpr));
    if (gl) gl.viewport(0, 0, canvas.width, canvas.height);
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
        // 2048 FFT gives ~23.4 Hz per bin so bins 1..5 isolate true 23-117Hz sub-bass/kick!
        analyser.fftSize = 2048;
        analyser.smoothingTimeConstant = 0.45;
        source.connect(analyser);
        analyser.connect(audioCtx.destination);
        freqData = new Uint8Array(analyser.frequencyBinCount);
        mediaSourceConnected = true;
      }
    } catch {}
  }

  function bandAverage(arr, start, end) {
    let sum = 0;
    const clampedEnd = Math.min(arr.length, end);
    for (let i = start; i < clampedEnd; i++) sum += arr[i];
    return sum / Math.max(1, (clampedEnd - start) * 255);
  }

  function sampleAudio(now) {
    const state = bridge()?.getState() || { index: -1, playing: false, source: "idle", track: null, position: 0, positionAt: now };
    if (state.index !== syncedTrackIndex) {
      syncedTrackIndex = state.index;
      tapTimes = [];
      manualBpm = null;
      manualAnchorPos = 0;
      if (tapBtn) tapBtn.textContent = "Tap Beat";
    }
    if (tapBtn) {
      tapBtn.hidden = !(mode === "bass" && state.index >= 0 && state.source !== "local");
    }

    const isBassMode = mode === "bass";

    if (state.source === "local" && analyser && freqData && state.playing) {
      if (audioCtx?.state === "suspended") audioCtx.resume().catch(() => {});
      analyser.getByteFrequencyData(freqData);
      // With fftSize=2048: bins 1..5 = 23-117Hz (pure sub-bass & kick), bins 10..65 = mids, 65..220 = highs
      const rawBass = bandAverage(freqData, 1, isBassMode ? 6 : 8);
      const mid = isBassMode ? 0 : bandAverage(freqData, 10, 65);
      const treble = isBassMode ? 0 : bandAverage(freqData, 65, 220);
      if (rawBass + mid + treble > 0.01) {
        const bass = isBassMode
          ? Math.min(1, Math.pow(Math.max(0, rawBass * 1.45 - 0.14), 1.5))
          : Math.min(1, rawBass * 1.35);
        return {
          bass,
          mid: Math.min(1, mid * 1.5),
          treble: Math.min(1, treble * 1.75),
          genre: state.track?.genre || "Road Trip",
          playing: true
        };
      }
    }

    if (!state.playing) {
      const rest = isBassMode ? 0.02 : (0.1 + 0.04 * Math.sin(now * 0.0012));
      return { bass: rest, mid: isBassMode ? 0 : rest, treble: isBassMode ? 0 : rest * 0.6, genre: state.track?.genre || "Road Trip", playing: false };
    }

    const songTime = Math.max(0, state.position + (now - state.positionAt) / 1000);
    const genre = state.track?.genre || "Road Trip";
    const bpm = manualBpm || state.track?.bpm || (genre === "Energy" ? 120 : genre === "Vibe" ? 94 : 112);
    const elapsedSinceAnchor = Math.max(0, songTime - manualAnchorPos);
    const beatPos = (elapsedSinceAnchor * bpm) / 60;
    const beatFrac = beatPos % 1;
    const barFrac = (beatPos / 4) % 1;

    if (isBassMode) {
      const kick = Math.pow(Math.max(0, 1 - beatFrac * 4.5), 2.8);
      const subHold = Math.pow(Math.max(0, 1 - beatFrac * 1.8), 2.2) * 0.22;
      const gain = genre === "Energy" ? 1.12 : genre === "Road Trip" ? 1.0 : 0.88;
      return {
        bass: Math.min(1, (kick * 0.94 + subHold) * gain),
        mid: 0,
        treble: 0,
        genre,
        playing: true
      };
    }

    const kick = Math.pow(Math.max(0, 1 - beatFrac * 2.9), 2.2);
    const snare = Math.pow(Math.max(0, 1 - ((beatFrac + 0.5) % 1) * 3.5), 2.4) * 0.55;
    const phrase = 0.65 + 0.35 * Math.sin(songTime * 0.32);
    const gain = genre === "Energy" ? 1.12 : genre === "Road Trip" ? 1.0 : 0.86;

    return {
      bass: Math.min(1, (0.16 + kick * 0.78 * phrase) * gain),
      mid: Math.min(1, (0.22 + (0.5 + 0.5 * Math.sin(barFrac * Math.PI * 2)) * 0.45 + snare * 0.4) * phrase),
      treble: Math.min(1, 0.15 + snare * 0.6 + (0.5 + 0.5 * Math.cos(beatPos * Math.PI * 2)) * 0.3 * phrase),
      genre,
      playing: true
    };
  }

  let prevTime = performance.now();
  function frame(now) {
    if (mode === "off") return;
    const dt = Math.min(0.05, Math.max(0.004, (now - prevTime) / 1000));
    prevTime = now;

    const s = sampleAudio(now);
    const isBassMode = mode === "bass";

    if (isBassMode) {
      smoothBass += (s.bass - smoothBass) * (s.bass > smoothBass ? 0.65 : 0.20);
      smoothMid = 0;
      smoothTreble = 0;
    } else {
      smoothBass += (s.bass - smoothBass) * 0.24;
      smoothMid += (s.mid - smoothMid) * 0.14;
      smoothTreble += (s.treble - smoothTreble) * 0.2;
    }
    avgBass += (smoothBass - avgBass) * 0.05;

    if (!reducedMotion.matches && s.playing && smoothBass > avgBass * 1.18 + 0.10 && now - lastBeatAt > 210) {
      lastBeatAt = now;
      beatPulse = 1.0;
      beatWavePhase = 0.0;
      if (isBassMode) bassStepPhase++;
    } else {
      beatPulse *= Math.pow(isBassMode ? 0.025 : 0.06, dt);
    }
    beatWavePhase = Math.min(1.0, beatWavePhase + dt * (isBassMode ? 1.25 + smoothBass * 0.9 : 0.85 + smoothBass * 0.55));

    flowTime += isBassMode
      ? dt * (smoothBass * 3.8 + beatPulse * 2.1)
      : dt * (0.65 + smoothMid * 1.45 + smoothBass * 0.85);

    const targetPalette = isBassMode
      ? BASS_PALETTES[Math.floor(bassStepPhase / 8) % BASS_PALETTES.length]
      : (PALETTES[s.genre] || PALETTES["Road Trip"]);

    const lerpRate = isBassMode ? Math.min(1, dt * (0.5 + smoothBass * 5.0)) : Math.min(1, dt * 1.8);
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 3; j++) {
        curPalette[i][j] += (targetPalette[i][j] - curPalette[i][j]) * lerpRate;
      }
    }

    const hue = isBassMode
      ? (185 + (bassStepPhase * 28)) % 360
      : (s.genre === "Energy" ? 315 : s.genre === "Vibe" ? 258 : 196);
    const hue2 = (hue + 110) % 360;
    document.body.style.setProperty("--beat-hue", String(hue));
    document.body.style.setProperty("--beat-hue2", String(hue2));
    document.body.style.setProperty("--beat-energy", smoothBass.toFixed(3));

    if (gl && program) {
      gl.useProgram(program);
      gl.uniform2f(uniforms.res, canvas.width, canvas.height);
      gl.uniform1f(uniforms.mode, isBassMode ? 1.0 : 0.0);
      gl.uniform1f(uniforms.time, now * 0.001);
      gl.uniform1f(uniforms.flow, reducedMotion.matches ? now * 0.00025 : flowTime);
      gl.uniform1f(uniforms.bass, smoothBass);
      gl.uniform1f(uniforms.mid, smoothMid);
      gl.uniform1f(uniforms.treble, smoothTreble);
      gl.uniform1f(uniforms.beat, beatPulse);
      gl.uniform1f(uniforms.wave, beatWavePhase);
      gl.uniform3fv(uniforms.c0, curPalette[0]);
      gl.uniform3fv(uniforms.c1, curPalette[1]);
      gl.uniform3fv(uniforms.c2, curPalette[2]);
      gl.uniform3fv(uniforms.c3, curPalette[3]);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    rafId = requestAnimationFrame(frame);
  }

  function handleTapBeat() {
    const now = performance.now();
    const state = bridge()?.getState();
    if (!state) return;
    const songTime = Math.max(0, state.position + (now - state.positionAt) / 1000);
    if (tapTimes.length && now - tapTimes[tapTimes.length - 1] > 2200) tapTimes = [];
    tapTimes.push(now);
    if (tapTimes.length > 6) tapTimes.shift();

    manualAnchorPos = songTime;
    if (tapTimes.length >= 2) {
      const diffs = [];
      for (let i = 1; i < tapTimes.length; i++) diffs.push(tapTimes[i] - tapTimes[i - 1]);
      const avgMs = diffs.reduce((a, b) => a + b, 0) / diffs.length;
      const bpm = Math.max(60, Math.min(180, Math.round(60000 / avgMs)));
      manualBpm = bpm;
      if (tapBtn) tapBtn.textContent = `${bpm} BPM`;
    } else if (tapBtn) {
      tapBtn.textContent = "Tap again…";
    }
    beatPulse = 1.0;
    beatWavePhase = 0.0;
    bassStepPhase++;
  }

  function setVisualMode(nextMode) {
    const wasOff = mode === "off";
    mode = nextMode;
    const isOn = mode !== "off";

    document.body.classList.toggle("beat-lights", mode === "aura");
    document.body.classList.toggle("bass-mode", mode === "bass");

    auraBtn.setAttribute("aria-pressed", String(mode === "aura"));
    auraBtn.title = mode === "aura" ? "Exit sonic aura mode" : "Sonic aura mode";
    auraBtn.setAttribute("aria-label", mode === "aura" ? "Exit sonic aura mode" : "Enter sonic aura mode");

    bassBtn.setAttribute("aria-pressed", String(mode === "bass"));
    bassBtn.title = mode === "bass" ? "Exit bass reactor mode" : "Bass reactor mode (vibrant bass-only)";
    bassBtn.setAttribute("aria-label", mode === "bass" ? "Exit bass reactor mode" : "Enter bass reactor mode");

    if (tapBtn && mode !== "bass") tapBtn.hidden = true;

    const b = bridge();
    if (isOn) {
      if (wasOff && b?.film) {
        videoWasPlaying = !b.film.paused;
        if (videoWasPlaying) b.film.pause();
      }
      if (mode === "bass") {
        curPalette = BASS_PALETTES[0].map(c => [...c]);
        smoothBass = 0;
        smoothMid = 0;
        smoothTreble = 0;
      } else {
        const g = b?.getState()?.track?.genre || "Road Trip";
        curPalette = (PALETTES[g] || PALETTES["Road Trip"]).map(c => [...c]);
      }
      canvas.hidden = false;
      initWebGL();
      resize();
      ensureAudioAnalyser();
      prevTime = performance.now();
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(frame);
    } else {
      cancelAnimationFrame(rafId);
      rafId = 0;
      canvas.hidden = true;
      document.body.style.removeProperty("--beat-hue");
      document.body.style.removeProperty("--beat-hue2");
      document.body.style.removeProperty("--beat-energy");
      if (b?.film && videoWasPlaying) {
        b.film.play().catch(() => {});
      }
      videoWasPlaying = false;
    }
  }

  auraBtn.addEventListener("click", () => setVisualMode(mode === "aura" ? "off" : "aura"));
  bassBtn.addEventListener("click", () => setVisualMode(mode === "bass" ? "off" : "bass"));
  if (tapBtn) tapBtn.addEventListener("click", handleTapBeat);
  window.addEventListener("resize", () => { if (mode !== "off") resize(); });
})();
