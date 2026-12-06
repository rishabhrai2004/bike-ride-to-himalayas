(() => {
  "use strict";

  const tracks = window.RIDE_TRACKS;
  const id = name => document.getElementById(name);
  const audio = id("song-audio");
  const film = id("ride-video");
  const mediaStage = id("media-stage");
  const youtubePool = id("youtube-pool");
  const genreBar = id("genre-bar");
  const upNextEl = id("up-next");
  const seek = id("seek");
  const volume = id("volume");
  const GENRES = ["All", "Road Trip", "Vibe", "Energy"];
  const genreKey = "himalayas-radio-genre-v1";
  const rotationKey = "himalayas-radio-rotation-v1";
  let activeGenre = "All";
  try {
    const savedGenre = localStorage.getItem(genreKey);
    if (savedGenre && GENRES.includes(savedGenre)) activeGenre = savedGenre;
  } catch {}

  let index = -1;
  let source = "idle";
  let playing = false;
  let pending = false;
  let generation = 0;
  let knownDuration = 0;
  let scrubbing = false;
  const allSongs = tracks.map((_, i) => i);
  const songIds = tracks.map(track => track.savedAudioId || track.youtubeId);
  let rotation = {heard: [], last: null};
  let counted = false;
  let autoSkipStreak = 0;
  const triedSources = new Set();
  const blockedUntil = new Map();
  let queue = [];
  const preloadedBlobs = new Map();
  const preloadingBlobs = new Set();
  const preloadedArt = new Set();
  const preloadedYT = new Map();
  let activeYTSlot = null;
  let localURL;
  let lastVolume = 75;
  let youtubeAPI;
  let player;
  let ready = false;
  let loadTimer;
  let startPosition = null;
  let lastReportedPos = 0;
  let lastReportedAt = performance.now();
  let soundCloudAPI;
  let widget;
  let widgetReady = false;

  const time = value => {
    const seconds = Math.floor(Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0);
    return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
  };

  function setIcon(button, icon) { button.querySelector("use").setAttribute("href", "#i-" + icon); }
  function nameButton(button, text) {
    button.title = text;
    button.setAttribute("aria-label", text);
  }
  function matchesGenre(trackIndex, genre = activeGenre) {
    return genre === "All" || tracks[trackIndex]?.genre === genre;
  }
  function genreIndices(genre = activeGenre) {
    return allSongs.filter(i => matchesGenre(i, genre));
  }

  // Keep recordings that were attached in older versions available to the same browser.
  const savedFiles = new Map();
  let restoring = true;
  const restored = new Promise(resolve => {
    function finish() {
      clearTimeout(deadline);
      restoring = false;
      resolve();
    }
    const deadline = setTimeout(finish, 600);
    try {
      if (!window.indexedDB) { finish(); return; }
      const request = indexedDB.open("himalayas-soundtrack", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("tracks", {keyPath:"id"});
      request.onblocked = request.onerror = finish;
      request.onsuccess = () => {
        const db = request.result;
        try {
          if (!db.objectStoreNames.contains("tracks")) { db.close(); finish(); return; }
          const tx = db.transaction("tracks");
          const read = tx.objectStore("tracks").getAll();
          read.onsuccess = () => {
            for (const row of read.result) if (row?.file instanceof Blob) savedFiles.set(row.id, row.file);
          };
          tx.oncomplete = tx.onabort = tx.onerror = () => { db.close(); finish(); };
        } catch { db.close(); finish(); }
      };
    } catch { finish(); }
  });

  function refreshStatus(message) {
    if (index < 0) return;
    const action = pending ? "Cancel loading" : playing ? "Pause" : "Play";
    id("now-label").textContent = message || (pending ? "Loading…" : tracks[index].genre || "");
    id("play").classList.toggle("loading", pending);
    setIcon(id("play"), playing ? "pause" : "play");
    nameButton(id("play"), action + " " + tracks[index].title);
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = playing ? "playing" : "paused";
  }

  function readRotation() {
    try {
      const saved = JSON.parse(localStorage.getItem(rotationKey));
      if (Array.isArray(saved?.heard)) {
        rotation = {heard: [...new Set(saved.heard.filter(key => songIds.includes(key)))], last: saved.last};
      }
    } catch { /* Storage can be unavailable in private browsing. */ }
    return rotation;
  }

  function countCurrentSong() {
    if (counted || index < 0) return;
    const round = readRotation();
    if (round.heard.length === tracks.length) round.heard = [];
    const key = songIds[index];
    if (!round.heard.includes(key)) round.heard.push(key);
    round.last = key;
    counted = true;
    try { localStorage.setItem(rotationKey, JSON.stringify(round)); } catch {}
  }

  function cancelStartup() {
    clearTimeout(loadTimer);
    startPosition = null;
  }

  function watchStartup(timeout = 9500) {
    cancelStartup();
    const token = generation;
    startPosition = Number(seek.value);
    loadTimer = setTimeout(() => {
      if (token !== generation || startPosition === null) return;
      const backend = source === "idle" ? null : source;
      unavailable(counted ? "Playback stalled" : "Audio didn't start", backend === "local" ? null : backend);
    }, timeout);
  }

  function onBuffering() {
    if (!playing) return;
    playing = false;
    pending = true;
    if (startPosition === null) watchStartup(18000);
    refreshStatus("Buffering…");
  }

  function onPlaying(position) {
    if (playing) return;
    if (startPosition === null) watchStartup();
    if (Number.isFinite(position)) startPosition = position;
    playing = true;
    pending = true;
    refreshStatus();
  }

  function reportPosition(position, duration) {
    if (Number.isFinite(position)) {
      lastReportedPos = position;
      lastReportedAt = performance.now();
    }
    if (playing && startPosition !== null && position > startPosition + 0.05) {
      cancelStartup();
      pending = false;
      autoSkipStreak = 0;
      countCurrentSong();
      blockedUntil.delete(source);
      id("audio-recovery").hidden = true;
      refreshStatus();
    }
    timeline(position, duration, true);
  }

  function remainingSources() {
    const track = tracks[index];
    const sources = [];
    if (track.localAudio || savedFiles.has(songIds[index])) sources.push("local");
    const audioFirst = track.soundCloudTrack || (window.self !== window.top && track.backupSoundCloudTrack);
    if (audioFirst) sources.push("soundcloud");
    sources.push("youtube");
    if (!audioFirst && track.backupSoundCloudTrack) sources.push("soundcloud");
    const untried = sources.filter(name => !triedSources.has(name));
    return [...untried.filter(name => !(blockedUntil.get(name) > Date.now())),
      ...untried.filter(name => blockedUntil.get(name) > Date.now())];
  }

  function timeline(position = 0, duration = knownDuration, enabled = false) {
    if (Number.isFinite(duration) && duration > 0) knownDuration = duration;
    if (scrubbing) return;
    seek.max = knownDuration;
    seek.value = Math.min(knownDuration, position || 0);
    seek.disabled = !enabled;
    seek.style.setProperty("--fill", Number(seek.value) / knownDuration * 100 + "%");
    seek.setAttribute("aria-valuetext", time(seek.value) + " of " + time(knownDuration));
    id("elapsed").textContent = time(seek.value);
    id("duration").textContent = time(knownDuration);
  }
  function showTrack() {
    const track = tracks[index];
    const art = id("current-art");
    delete art.dataset.fallback;
    id("current-title").textContent = track.title;
    id("current-artist").textContent = track.artist;
    art.src = track.artwork;
    knownDuration = track.duration;
    timeline();
    if ("mediaSession" in navigator && "MediaMetadata" in window) {
      navigator.mediaSession.metadata = new MediaMetadata({title:track.title,artist:track.artist,album:track.album,artwork:[{src:track.artwork,sizes:"400x400",type:"image/jpeg"}]});
    }
    refreshStatus();
  }
  function displayMedia(kind) {
    mediaStage.hidden = kind !== "soundcloud";
    id("youtube-frame").hidden = true;
    const recording = id("recording-player");
    recording.hidden = kind !== "soundcloud";
    if (activeYTSlot) activeYTSlot.el.classList.toggle("is-active", kind === "youtube");
  }
  function destroyYTSlot(slot) {
    if (!slot) return;
    slot.el.classList.remove("is-active");
    try { slot.player?.destroy(); } catch {}
    slot.el.remove();
  }
  function stop() {
    generation++;
    cancelStartup();
    source = "idle";
    playing = pending = false;
    scrubbing = false;
    audio.pause();
    if (audio.hasAttribute("src")) { audio.removeAttribute("src"); audio.load(); }
    if (localURL) { URL.revokeObjectURL(localURL); localURL = null; }
    if (activeYTSlot || player) {
      const discardedSlot = activeYTSlot;
      const discardedPlayer = player;
      activeYTSlot = null;
      player = null;
      ready = false;
      if (discardedSlot) destroyYTSlot(discardedSlot);
      else if (discardedPlayer) { try { discardedPlayer.destroy(); } catch {} }
    }
    if (widget) {
      for (const event of Object.values(SC.Widget.Events)) widget.unbind(event);
      widget = null;
    }
    widgetReady = false;
    id("recording-player").replaceChildren();
    displayMedia();
  }
  function unavailable(message = "Track unavailable", backend = null) {
    const advance = playing || pending;
    if (backend) blockedUntil.set(backend, Date.now() + 45000);
    stop();
    if (advance && remainingSources().length) { play(); return; }
    if (advance && autoSkipStreak < 5) {
      autoSkipStreak++;
      countCurrentSong();
      if (nextTrack()) return;
    }
    timeline();
    showRecovery(message + ". Press Play to retry or skip this song.");
  }

  function showRecovery(message) {
    refreshStatus(message);
    id("audio-recovery").hidden = window.top === window.self;
  }

  function pickNextIndex(exclude = new Set()) {
    const pool = genreIndices();
    if (!pool.length) return -1;
    const round = readRotation();
    const unheard = pool.filter(i => !round.heard.includes(songIds[i]) && !exclude.has(i));
    let choices = unheard;
    if (!choices.length) {
      choices = pool.filter(i => !exclude.has(i));
      if (unheard.length === 0 && pool.every(i => round.heard.includes(songIds[i]))) {
        const poolIds = new Set(pool.map(i => songIds[i]));
        round.heard = round.heard.filter(k => !poolIds.has(k));
        try { localStorage.setItem(rotationKey, JSON.stringify(round)); } catch {}
      }
    }
    if (!choices.length) choices = pool;
    const last = index < 0 ? round.last : songIds[index];
    if (choices.length > 1) choices = choices.filter(i => songIds[i] !== last);
    return choices[Math.floor(Math.random() * choices.length)];
  }

  function renderQueue() {
    if (!upNextEl) return;
    if (!queue.length || index < 0) { upNextEl.textContent = ""; return; }
    upNextEl.textContent = "Up next: " + queue.map(i => tracks[i].title).join(" · ");
  }

  async function preloadYouTubeSlot(trackIdx) {
    const track = tracks[trackIdx];
    if (!track?.youtubeId || preloadedYT.has(trackIdx) || !youtubePool) return;
    const placeholder = { el: null, player: null, ready: false, failed: false, loading: true };
    preloadedYT.set(trackIdx, placeholder);
    try {
      await loadAPI();
      const current = preloadedYT.get(trackIdx);
      if (current !== placeholder || (!queue.includes(trackIdx) && index !== trackIdx)) return;
      const slot = createYTSlot(trackIdx, false);
      if (preloadedYT.get(trackIdx) !== placeholder || (!queue.includes(trackIdx) && index !== trackIdx)) {
        destroyYTSlot(slot);
        return;
      }
      preloadedYT.set(trackIdx, slot);
    } catch {
      if (preloadedYT.get(trackIdx) === placeholder) preloadedYT.delete(trackIdx);
    }
  }

  function preloadQueue() {
    const keep = new Set(queue);
    if (index >= 0) keep.add(index);
    for (const key of preloadedBlobs.keys()) if (!keep.has(key)) preloadedBlobs.delete(key);
    for (const [key, slot] of preloadedYT.entries()) {
      if (!keep.has(key) && slot !== activeYTSlot) {
        destroyYTSlot(slot);
        preloadedYT.delete(key);
      }
    }
    for (const qIdx of queue.slice(0, 2)) {
      const track = tracks[qIdx];
      if (!track) continue;
      if (track.artwork && !preloadedArt.has(track.artwork)) {
        preloadedArt.add(track.artwork);
        const img = new Image();
        img.src = track.artwork;
      }
      if (track.localAudio && window.origin !== "null" && location.protocol !== "file:" && !preloadedBlobs.has(qIdx) && !preloadingBlobs.has(qIdx)) {
        preloadingBlobs.add(qIdx);
        fetch(track.localAudio)
          .then(res => res.ok ? res.blob() : null)
          .then(blob => { if (blob && (queue.includes(qIdx) || index === qIdx)) preloadedBlobs.set(qIdx, blob); })
          .catch(() => {})
          .finally(() => preloadingBlobs.delete(qIdx));
      } else if (track.youtubeId) {
        preloadYouTubeSlot(qIdx);
      }
    }
  }

  function fillQueue() {
    const pool = genreIndices();
    const target = Math.min(2, Math.max(0, pool.length - (index >= 0 && matchesGenre(index) ? 1 : 0)));
    queue = queue.filter((i, pos) => i !== index && matchesGenre(i) && queue.indexOf(i) === pos).slice(0, target);
    const exclude = new Set(queue);
    if (index >= 0) exclude.add(index);
    while (queue.length < target) {
      const candidate = pickNextIndex(exclude);
      if (candidate < 0 || exclude.has(candidate)) break;
      queue.push(candidate);
      exclude.add(candidate);
    }
    renderQueue();
    preloadQueue();
  }

  function renderGenres() {
    if (!genreBar) return;
    genreBar.replaceChildren(...GENRES.map(genre => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "genre-pill";
      btn.textContent = genre;
      btn.setAttribute("aria-pressed", String(genre === activeGenre));
      btn.addEventListener("click", () => setGenre(genre));
      return btn;
    }));
  }

  function setGenre(genre) {
    if (!GENRES.includes(genre) || genre === activeGenre) return;
    activeGenre = genre;
    try { localStorage.setItem(genreKey, genre); } catch {}
    renderGenres();
    queue = [];
    fillQueue();
    if (index >= 0) nextTrack();
  }

  function select(next) {
    if (index < 0) {
      document.body.classList.add("tuned-in");
      for (const node of document.querySelectorAll(".track-now,.progress,.volume-controls,#next")) node.hidden = false;
    }
    stop();
    index = next;
    counted = false;
    triedSources.clear();
    id("audio-recovery").hidden = true;
    showTrack();
    play();
    fillQueue();
  }

  function nextTrack() {
    const pool = genreIndices();
    if (!pool.length) return false;
    const validQueued = queue.findIndex(i => matchesGenre(i) && i !== index);
    const next = validQueued >= 0 ? queue.splice(validQueued, 1)[0] : pickNextIndex(index >= 0 ? new Set([index]) : new Set());
    if (next < 0) return false;
    select(next);
    return true;
  }

  function skipSong() {
    // A deliberate skip passes on this song even if it is still buffering.
    autoSkipStreak = 0;
    countCurrentSong();
    nextTrack();
  }

  function setVolume(value) {
    const amount = Math.max(0, Math.min(100, Number(value)));
    volume.value = amount;
    volume.style.setProperty("--fill", amount + "%");
    audio.volume = amount / 100;
    if (widgetReady) widget.setVolume(amount);
    if (ready && player) {
      player.setVolume(amount);
      if (amount) player.unMute(); else player.mute();
    }
    if (amount) lastVolume = amount;
    id("mute").setAttribute("aria-pressed", String(amount === 0));
    nameButton(id("mute"), amount ? "Mute" : "Unmute");
    setIcon(id("mute"), amount ? "volume" : "muted");
    try { localStorage.setItem("himalayas-volume", String(amount)); } catch {}
  }

  function loadAPI() {
    if (window.YT?.Player) return Promise.resolve();
    if (!youtubeAPI) {
      youtubeAPI = new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = "https://www.youtube.com/iframe_api";
        const timeout = setTimeout(fail, 8000);
        function fail() {
          clearTimeout(timeout);
          script.remove(); youtubeAPI = null; reject(new Error("Connection failed"));
        }
        window.onYouTubeIframeAPIReady = () => { clearTimeout(timeout); resolve(); };
        script.onerror = fail;
        document.head.append(script);
      });
    }
    return youtubeAPI;
  }
  function relevantVideo() {
    const actual = ready && player?.getVideoData()?.video_id;
    return source === "youtube" && index >= 0 && (!actual || actual === tracks[index].youtubeId);
  }

  function createYTSlot(trackIdx, active) {
    const el = document.createElement("div");
    el.className = active ? "yt-slot is-active" : "yt-slot";
    const mount = document.createElement("div");
    el.append(mount);
    youtubePool.append(el);
    const slot = { el, player: null, ready: false, failed: false, trackIdx };
    slot.player = new YT.Player(mount, {
      width: "360", height: "203", videoId: tracks[trackIdx].youtubeId,
      playerVars: { playsinline: 1, rel: 0, origin: location.origin, autoplay: 0 },
      events: {
        onReady: event => {
          slot.ready = true;
          if (event.target !== player) return;
          ready = true;
          setVolume(volume.value);
          if (pending) player.playVideo();
        },
        onStateChange: event => {
          if (event.target !== player || !relevantVideo()) return;
          if (event.data === YT.PlayerState.PLAYING) {
            onPlaying(player.getCurrentTime());
          } else if (event.data === YT.PlayerState.BUFFERING) {
            onBuffering();
          } else if (event.data === YT.PlayerState.PAUSED && (playing || (pending && counted))) {
            cancelStartup(); pending = playing = false; refreshStatus();
          } else if (event.data === YT.PlayerState.ENDED && counted) nextTrack();
        },
        onAutoplayBlocked: event => {
          if (event.target !== player || !relevantVideo() || !pending) return;
          gestureBlocked("Press Play to allow audio in this browser");
        },
        onError: event => {
          slot.failed = true;
          if (preloadedYT.get(trackIdx) === slot) {
            preloadedYT.delete(trackIdx);
            destroyYTSlot(slot);
          }
          if (event.target === player && relevantVideo()) unavailable("Video unavailable", event.data === 153 ? "youtube" : null);
        }
      }
    });
    return slot;
  }

  function mountYouTube(token) {
    if (generation !== token || source !== "youtube" || player) return;
    const cached = preloadedYT.get(index);
    if (cached && !cached.failed && !cached.loading && cached.player) {
      preloadedYT.delete(index);
      activeYTSlot = cached;
      player = cached.player;
      ready = cached.ready;
      displayMedia("youtube");
      if (ready) {
        setVolume(volume.value);
        if (pending) player.playVideo();
      }
      return;
    }
    if (cached) {
      preloadedYT.delete(index);
      if (cached.el) destroyYTSlot(cached);
    }
    activeYTSlot = createYTSlot(index, true);
    player = activeYTSlot.player;
    ready = false;
    displayMedia("youtube");
  }

  function youtube(token) {
    source = "youtube";
    if (window.YT?.Player) {
      mountYouTube(token);
      return;
    }
    loadAPI()
      .then(() => mountYouTube(token))
      .catch(() => { if (generation === token && source === "youtube") unavailable("YouTube couldn't connect", "youtube"); });
  }

  function gestureBlocked(message) {
    if (remainingSources().length) { unavailable(message, source); return; }
    cancelStartup(); pending = playing = false;
    showRecovery(message);
    if (!mediaStage.hidden) mediaStage.scrollIntoView({block:"nearest"});
  }

  function loadSoundCloudAPI() {
    if (window.SC?.Widget) return Promise.resolve();
    if (!soundCloudAPI) {
      soundCloudAPI = new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = "https://w.soundcloud.com/player/api.js";
        const timeout = setTimeout(fail, 8000);
        function fail() {
          clearTimeout(timeout);
          script.remove(); soundCloudAPI = null; reject(new Error("SoundCloud unavailable"));
        }
        script.onload = () => { clearTimeout(timeout); resolve(); };
        script.onerror = fail;
        document.head.append(script);
      });
    }
    return soundCloudAPI;
  }

  async function openSoundCloud(token) {
    const track = tracks[index];
    source = "soundcloud";
    displayMedia(source);
    const frame = document.createElement("iframe");
    frame.title = track.title + " on SoundCloud";
    frame.allow = "autoplay; encrypted-media";
    frame.src = "https://w.soundcloud.com/player/?" + new URLSearchParams({
      url: track.soundCloudTrack || track.backupSoundCloudTrack, auto_play: "false", show_comments: "false", color: "#a44429"
    });
    id("recording-player").replaceChildren(frame);
    const current = () => token === generation && source === "soundcloud";
    function fallback() {
      if (!current()) return;
      unavailable("SoundCloud couldn't play the song", "soundcloud");
    }
    try {
      await loadSoundCloudAPI();
      if (!current()) return;
      widget = SC.Widget(frame);
      const events = SC.Widget.Events;
      widget.bind(events.ERROR, fallback);
      widget.bind(events.READY, () => {
        if (!current()) return;
        widgetReady = true;
        widget.setVolume(Number(volume.value));
        widget.getDuration(ms => { if (current() && ms > 0) timeline(Number(seek.value), ms / 1000, true); });
        if (pending) widget.play();
      });
      widget.bind(events.PLAY, () => {
        if (!current()) return;
        onPlaying();
      });
      widget.bind(events.PAUSE, () => {
        if (!current() || (!playing && pending)) return;
        cancelStartup();
        pending = playing = false; refreshStatus("Paused");
      });
      widget.bind(events.PLAY_PROGRESS, event => {
        if (current()) reportPosition(event.currentPosition / 1000, knownDuration);
      });
      widget.bind(events.FINISH, () => { if (current() && counted) nextTrack(); });
    } catch { fallback(); }
  }

  async function play() {
    if (index < 0) {
      nextTrack();
      return;
    }
    const token = generation;
    pending = true;
    watchStartup();
    refreshStatus();
    const track = tracks[index];
    if (restoring && !track.localAudio && !track.youtubeId) await restored;
    if (token !== generation || !pending) return;
    if (source === "idle") {
      const nextSource = remainingSources()[0];
      if (!nextSource) { unavailable("Audio couldn't connect"); return; }
      triedSources.add(nextSource);
      if (nextSource === "local") {
        let file = track.localAudio ? (preloadedBlobs.get(index) || null) : savedFiles.get(songIds[index]);
        if (!file && track.localAudio && window.origin !== "null" && location.protocol !== "file:") {
          // A blob stays seekable even on a local server without byte-range support.
          try {
            const response = await fetch(track.localAudio);
            if (!response.ok) throw new Error("Recording unavailable");
            file = await response.blob();
            preloadedBlobs.set(index, file);
          } catch {
            file = savedFiles.get(songIds[index]);
          }
        }
        if (token !== generation || !pending || source !== "idle") return;
        source = "local";
        localURL = file ? URL.createObjectURL(file) : null;
        audio.src = localURL || track.localAudio;
      } else if (nextSource === "soundcloud") { await openSoundCloud(token); return; }
      else {
        youtube(token);
        return;
      }
    }
    if (source === "local") {
      try { await audio.play(); }
      catch (error) {
        if (token !== generation || error.name === "AbortError") return;
        if (error.name === "NotAllowedError") {
          cancelStartup(); pending = playing = false;
          showRecovery("Press Play to allow audio in this browser");
        } else unavailable("Playback unavailable");
      }
    } else if (source === "youtube" && ready) {
      player.playVideo();
    } else if (source === "soundcloud" && widgetReady) widget.play();
  }
  function pause() {
    if (index < 0) return;
    if (pending && !playing) {
      stop();
      refreshStatus("Paused");
      return;
    }
    pending = playing = false;
    cancelStartup();
    if (source === "local") audio.pause();
    if (source === "youtube" && ready) player.pauseVideo();
    if (source === "soundcloud") {
      if (widgetReady) widget.pause(); else stop();
    }
    refreshStatus("Paused");
  }
  function toggle() {
    if (pending || playing) { pause(); return; }
    if (source === "idle") triedSources.clear();
    autoSkipStreak = 0;
    id("audio-recovery").hidden = true;
    blockedUntil.clear();
    play();
  }

  id("play").addEventListener("click", toggle);
  id("next").addEventListener("click", skipSong);
  id("mute").addEventListener("click", () => setVolume(Number(volume.value) ? 0 : lastVolume));
  id("current-art").addEventListener("error", () => {
    const img = id("current-art");
    if (!img.dataset.fallback) { img.dataset.fallback = "1"; img.src = "assets/mark.svg?v=2"; }
  });
  volume.addEventListener("input", () => setVolume(volume.value));
  audio.addEventListener("playing", () => {
    if (source === "local") onPlaying(audio.currentTime);
  });
  audio.addEventListener("waiting", () => {
    if (source === "local") onBuffering();
  });
  audio.addEventListener("pause", () => {
    if (source === "local" && !audio.ended && (playing || (pending && counted))) { cancelStartup(); playing = pending = false; refreshStatus(); }
  });
  audio.addEventListener("ended", () => { if (source === "local" && counted) nextTrack(); });
  audio.addEventListener("error", () => { if (source === "local") unavailable(); });
  function audioTime() {
    if (source === "local" && Number.isFinite(audio.duration)) reportPosition(audio.currentTime, audio.duration);
  }
  audio.addEventListener("loadedmetadata", audioTime);
  audio.addEventListener("timeupdate", audioTime);
  setInterval(() => {
    if (source === "youtube" && relevantVideo() && ready && player.getDuration() > 0) reportPosition(player.getCurrentTime(), player.getDuration());
  }, 350);
  seek.addEventListener("input", () => {
    scrubbing = true;
    id("elapsed").textContent = time(seek.value);
    seek.style.setProperty("--fill", (Number(seek.value) / knownDuration * 100) + "%");
  });
  seek.addEventListener("change", () => {
    const dest = Number(seek.value);
    if (startPosition !== null) startPosition = dest;
    if (source === "local") audio.currentTime = dest;
    else if (source === "soundcloud" && widgetReady) widget.seekTo(dest * 1000);
    else if (source === "youtube" && ready) player.seekTo(dest, true);
    scrubbing = false;
    timeline(dest, knownDuration, true);
  });
  seek.addEventListener("pointercancel", () => { scrubbing = false; });

  if ("mediaSession" in navigator) {
    for (const [action, handler] of Object.entries({play:() => { if (!playing && !pending) toggle(); },pause,nexttrack:skipSong})) {
      try { navigator.mediaSession.setActionHandler(action, handler); } catch {}
    }
  }

  function showFilm() {
    id("motion").hidden = false;
    setIcon(id("motion"), film.paused ? "play" : "pause");
    nameButton(id("motion"), film.paused ? "Play scenery" : "Pause scenery");
  }
  film.addEventListener("loadedmetadata", showFilm);
  film.addEventListener("play", () => { if (film.readyState >= 1) showFilm(); });
  film.addEventListener("pause", () => { if (film.readyState >= 1) showFilm(); });
  film.addEventListener("error", () => {
    id("motion").hidden = true;
    id("video-message").textContent = "The ride video couldn't load.";
  });
  id("motion").addEventListener("click", () => film.paused ? film.play().catch(() => {}) : film.pause());
  if (film.readyState >= 1) showFilm();

  function focusMode(on) {
    document.body.classList.toggle("focusing", on);
    document.querySelector(".deck").inert = on;
    const button = id("focus-open");
    button.setAttribute("aria-pressed", String(on));
    nameButton(button, on ? "Exit focus mode" : "Enter focus mode");
    setIcon(button, on ? "close" : "expand");
  }
  id("focus-open").addEventListener("click", () => focusMode(!document.body.classList.contains("focusing")));
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && document.body.classList.contains("focusing")) focusMode(false);
  });

  let initialVolume = 75;
  try {
    const saved = localStorage.getItem("himalayas-volume");
    if (saved !== null && Number.isFinite(Number(saved))) initialVolume = Number(saved);
  } catch {}
  setVolume(initialVolume);
  renderGenres();
  fillQueue();

  window.RIDE_BRIDGE = {
    audio,
    film,
    getState: () => ({
      index,
      track: index >= 0 ? tracks[index] : null,
      source,
      playing,
      pending,
      position: lastReportedPos,
      positionAt: lastReportedAt
    })
  };
})();
