(() => {
  "use strict";

  const canvas = document.getElementById("beat-canvas");
  const auraBtn = document.getElementById("beat-open");
  const bassBtn = document.getElementById("bass-open");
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

  // WebGL state (created lazily on first mode toggle so normal mode uses 0 GPU/CPU)
  let gl = null;
  let program = null;
  let uniforms = null;
  let glFailed = false;

  // Web Audio API (connected lazily on toggle for local tracks)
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

  // Luxury palettes (RGB 0..1)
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

  // Vibrant electric palettes for Bass Prism Mode
  const BASS_PALETTES = [
    [[0.01, 0.01, 0.03], [0.00, 0.94, 1.00], [1.00, 0.08, 0.58], [1.00, 0.78, 0.04]],
    [[0.01, 0.01, 0.03], [0.54, 0.12, 1.00], [0.00, 1.00, 0.64], [1.00, 0.20, 0.48]],
    [[0.01, 0.01, 0.03], [1.00, 0.14, 0.44], [0.10, 0.86, 1.00], [0.76, 1.00, 0.12]]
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

    vec3 renderBassPrism(vec2 p) {
      // Strictly bass-driven movement & luminance (u_flow only advances on bass)
      float b = u_bass;
      float k = u_beat;
      float t = u_flow * 0.35;

      // Warp UV space strictly on bass energy
      vec2 q = vec2(
        fbm(p * 1.3 + vec2(t * 0.6, -t * 0.4)),
        fbm(p * 1.3 + vec2(-t * 0.5, t * 0.55) + vec2(2.4, 4.1))
      );
      vec2 wp = p + q * (0.14 + b * 0.42 + k * 0.18);

      // Vibrant multi-polar plasma lobes blooming on bass hits
      vec2 c1 = vec2(cos(t * 1.1) * 0.44, sin(t * 0.8) * 0.26);
      vec2 c2 = vec2(sin(t * 0.9 + 2.0) * 0.48, cos(t * 1.05 + 1.4) * 0.26);
      vec2 c3 = vec2(cos(t * 0.75 + 4.0) * 0.36, sin(t * 1.2 + 3.1) * 0.22);

      float d1 = exp(-length(wp - c1) * (2.4 - b * 1.15));
      float d2 = exp(-length(wp - c2) * (2.5 - b * 1.10));
      float d3 = exp(-length(wp - c3) * (2.6 - k * 1.05));

      float bassGlow = 0.08 + pow(b, 1.15) * 1.05 + k * 0.38;
      vec3 col = u_c0;
      col += u_c1 * d1 * bassGlow * 0.95;
      col += u_c2 * d2 * bassGlow * 0.95;
      col += u_c3 * d3 * bassGlow * 0.85;

      // Sharp electric liquid folds lit exclusively by bass
      float f = fbm(wp * 1.55);
      float ridge = pow(clamp(1.0 - abs(f * 2.0), 0.0, 1.0), 5.0);
      col += mix(u_c1, u_c2, 0.5 + 0.5 * sin(t)) * ridge * (0.04 + b * 0.62 + k * 0.35);

      // Sub-bass horizon seismic waves (flat when bass is 0, erupting strictly on bass)
      for (int i = 0; i < 4; i++) {
        float fi = float(i);
        float amp = (0.008 + b * 0.16 + k * 0.07) * (1.0 - fi * 0.16);
        float n = snoise(vec2(p.x * (1.6 + fi * 0.55) + t * 0.9, fi * 3.1));
        float wave = sin(p.x * (3.2 + fi * 1.4) - t * (1.5 + fi * 0.3)) * amp + n * amp * 0.55;
        float env = exp(-p.x * p.x * 0.48);
        float yPos = wave * env;
        float dist = abs(p.y - yPos);
        float beam = (0.0012 + b * 0.0042) / (dist + 0.0015);
        vec3 lineCol = i == 0 ? u_c1 : (i == 1 ? u_c2 : (i == 2 ? u_c3 : mix(u_c1, u_c3, 0.5)));
        col += lineCol * beam * env * (0.16 + b * 0.92 + k * 0.40);
      }

      // Prismatic RGB chromatic shockwave on bass kick
      float distCenter = length(p * vec2(0.82, 1.12));
      float rRadius = u_wave * 1.35;
      float disp = 0.018 * (0.3 + k);
      float ringR = exp(-abs(distCenter - (rRadius + disp)) * 24.0);
      float ringG = exp(-abs(distCenter - rRadius) * 24.0);
      float ringB = exp(-abs(distCenter - (rRadius - disp)) * 24.0);
      float ringFade = (1.0 - smoothstep(0.30, 1.0, u_wave)) * (0.12 + k * 0.85 + b * 0.35);
      col += (u_c2 * ringR + u_c3 * ringG + u_c1 * ringB) * ringFade * 0.72;

      // Central subwoofer core pulse
      float coreHalo = exp(-distCenter * (4.2 - b * 1.8)) * (0.06 + b * 0.65 + k * 0.45);
      col += mix(u_c1, u_c2, 0.5) * coreHalo;

      return col;
    }

    void main() {
      vec2 uv = v_uv;
      float aspect = u_res.x / max(1.0, u_res.y);
      vec2 p = (uv - 0.5) * vec2(aspect, 1.0);

      vec3 col = (u_mode > 0.5) ? renderBassPrism(p) : renderAura(p);

      float vignette = smoothstep(1.28, 0.20, length(p * vec2(0.75, 1.0)));
      col *= 0.38 + 0.72 * vignette;

      // Filmic tone-mapping & micro-grain
      col = col / (1.0 + col * 0.36);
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
        analyser.fftSize = 512;
        analyser.smoothingTimeConstant = 0.78;
        source.connect(analyser);
        analyser.connect(audioCtx.destination);
        freqData = new Uint8Array(analyser.frequencyBinCount);
        mediaSourceConnected = true;
      }
    } catch {}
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

  function sampleAudio(now) {
    const state = bridge()?.getState() || { playing: false, source: "idle", track: null, position: 0, positionAt: now };
    const isBassMode = mode === "bass";

    if (state.source === "local" && analyser && freqData && state.playing) {
      if (audioCtx?.state === "suspended") audioCtx.resume().catch(() => {});
      analyser.getByteFrequencyData(freqData);
      // In Bass Prism mode, isolate sub-bass & kick (bins 1..6 ~30-130Hz) strictly
      const rawBass = bandAverage(freqData, 1, isBassMode ? 6 : 8);
      const mid = isBassMode ? 0 : bandAverage(freqData, 8, 42);
      const treble = isBassMode ? 0 : bandAverage(freqData, 42, 140);
      if (rawBass + mid + treble > 0.012) {
        const bass = isBassMode
          ? Math.min(1, Math.pow(Math.max(0, rawBass * 1.45 - 0.10), 1.45))
          : Math.min(1, rawBass * 1.4);
        return {
          bass,
          mid: Math.min(1, mid * 1.5),
          treble: Math.min(1, treble * 1.7),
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
    const seed = hashTrack(state.track?.title || "Himalayas");
    const bpm = genre === "Energy" ? 124 + (seed % 10) : genre === "Vibe" ? 84 + (seed % 10) : 108 + (seed % 10);
    const beatPos = (songTime * bpm) / 60;
    const beatFrac = beatPos % 1;
    const barFrac = (beatPos / 4) % 1;

    if (isBassMode) {
      // Pure punchy bass kick envelope only — zero mid/treble oscillation
      const kick = Math.pow(Math.max(0, 1 - beatFrac * 4.2), 2.6);
      const subHold = Math.pow(Math.max(0, 1 - beatFrac * 1.7), 2.0) * 0.25;
      const phrase = 0.70 + 0.30 * Math.sin(songTime * 0.32 + (seed % 7));
      const gain = genre === "Energy" ? 1.15 : genre === "Road Trip" ? 1.0 : 0.85;
      return {
        bass: Math.min(1, (kick * 0.92 + subHold) * phrase * gain),
        mid: 0,
        treble: 0,
        genre,
        playing: true
      };
    }

    const kick = Math.pow(Math.max(0, 1 - beatFrac * 2.9), 2.2);
    const snare = Math.pow(Math.max(0, 1 - ((beatFrac + 0.5) % 1) * 3.5), 2.4) * 0.55;
    const phrase = 0.62 + 0.38 * Math.sin(songTime * 0.32 + (seed % 7));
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
      // Snappy attack, crisp decay for Bass-only mode
      smoothBass += (s.bass - smoothBass) * (s.bass > smoothBass ? 0.55 : 0.18);
      smoothMid = 0;
      smoothTreble = 0;
    } else {
      smoothBass += (s.bass - smoothBass) * 0.24;
      smoothMid += (s.mid - smoothMid) * 0.14;
      smoothTreble += (s.treble - smoothTreble) * 0.2;
    }
    avgBass += (smoothBass - avgBass) * 0.04;

    if (!reducedMotion.matches && s.playing && smoothBass > avgBass * 1.15 + 0.11 && now - lastBeatAt > 220) {
      lastBeatAt = now;
      beatPulse = 1.0;
      beatWavePhase = 0.0;
      if (isBassMode) bassStepPhase++;
    } else {
      beatPulse *= Math.pow(isBassMode ? 0.03 : 0.06, dt);
    }
    beatWavePhase = Math.min(1.0, beatWavePhase + dt * (isBassMode ? 1.15 + smoothBass * 0.8 : 0.85 + smoothBass * 0.55));

    // In Bass Prism mode, flow advances ONLY from bass energy
    flowTime += isBassMode
      ? dt * (smoothBass * 3.4 + beatPulse * 1.8)
      : dt * (0.65 + smoothMid * 1.45 + smoothBass * 0.85);

    const targetPalette = isBassMode
      ? BASS_PALETTES[Math.floor(bassStepPhase / 8) % BASS_PALETTES.length]
      : (PALETTES[s.genre] || PALETTES["Road Trip"]);

    const lerpRate = isBassMode ? Math.min(1, dt * (0.4 + smoothBass * 4.5)) : Math.min(1, dt * 1.8);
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
    bassBtn.title = mode === "bass" ? "Exit bass prism mode" : "Bass prism mode (vibrant bass-only)";
    bassBtn.setAttribute("aria-label", mode === "bass" ? "Exit bass prism mode" : "Enter bass prism mode");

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
  window.addEventListener("resize", () => { if (mode !== "off") resize(); });
})();
