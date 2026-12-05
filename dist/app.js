(() => {
  "use strict";

  const tracks = window.RIDE_TRACKS;
  const byId = (id) => document.getElementById(id);
  const audio = byId("preview-audio");
  const film = byId("ride-video");
  const slider = byId("seek");
  const volumeSlider = byId("volume");
  const playButton = byId("play");
  const startButton = byId("ride-start");
  const sourcePanel = byId("source-panel");
  const videoFrame = byId("youtube-frame");
  const sourceStatus = byId("source-status");
  const library = byId("track-grid");
  const motionPreference = matchMedia("(prefers-reduced-motion: reduce)");
  const svgNS = "http://www.w3.org/2000/svg";

  let index = 0;
  let source = "idle";
  let preferPreviews = false;
  let player = null;
  let playerReady = false;
  let youtubeRequest = null;
  let loadTimer = 0;
  let wantsPlay = false;
  let isPlaying = false;
  let playQueue = [];
  let history = [];
  let shuffled = false;
  let repeatOne = false;
  let expanded = false;
  let scrubbing = false;
  let duration = tracks[0].duration;
  let lastVolume = 75;
  let selection = 0;
  let lastActiveElement;

  const time = (seconds) => {
    const whole = Math.floor(Math.max(0, Number(seconds) || 0));
    return Math.floor(whole / 60) + ":" + String(whole % 60).padStart(2, "0");
  };
  function icon(name) {
    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("class", "icon");
    svg.setAttribute("aria-hidden", "true");
    const use = document.createElementNS(svgNS, "use");
    use.setAttribute("href", "#i-" + name);
    svg.append(use);
    return svg;
  }
  function useIcon(button, name) {
    button.querySelector("use").setAttribute("href", "#i-" + name);
  }
  function label(button, value) {
    button.setAttribute("aria-label", value);
    button.title = value;
  }
  function updatePlayback(playing) {
    isPlaying = playing;
    const action = playing || wantsPlay ? "Pause" : "Play";
    const loading = wantsPlay && !playing;
    label(playButton, action + " " + tracks[index].title);
    useIcon(playButton, action === "Pause" ? "pause" : "play");
    useIcon(startButton, action === "Pause" ? "pause" : "play");
    startButton.querySelector("span").textContent = loading ? "Loading…" : playing ? "Pause ride" : source === "idle" ? "Start ride" : "Resume ride";
    byId("now-label").textContent = loading ? "Tuning in" : playing ? (source === "preview" ? "Preview playing" : "Now playing") : source === "idle" ? "On deck" : "Paused";
    document.body.classList.toggle("music-playing", playing);
    library.querySelectorAll(".track-card").forEach((card, i) => {
      const selected = i === index;
      card.classList.toggle("active-track", selected);
      card.setAttribute("aria-current", selected ? "true" : "false");
      const pause = selected && (playing || wantsPlay);
      label(card, (pause ? "Pause " : "Play ") + tracks[i].title + " by " + tracks[i].artist);
      card.querySelector(".card-play use").setAttribute("href", pause ? "#i-pause" : "#i-play");
      card.setAttribute("title", tracks[i].title + " · " + tracks[i].artist);
    });
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = playing ? "playing" : "paused";
  }
  function timeline(position = 0, length = duration, canSeek = false) {
    if (Number.isFinite(length) && length > 0) duration = length;
    if (scrubbing) return;
    slider.max = duration;
    slider.value = Math.min(position, duration);
    slider.disabled = !canSeek;
    slider.style.setProperty("--fill", (Number(slider.value) / duration * 100) + "%");
    byId("elapsed").textContent = time(slider.value);
    byId("duration").textContent = time(duration);
    slider.setAttribute("aria-valuetext", time(slider.value) + " of " + time(duration));
  }
  function updateSelection() {
    const track = tracks[index];
    byId("current-title").textContent = track.title;
    byId("current-artist").textContent = track.artist + " · " + track.album;
    byId("current-art").src = track.artwork;
    byId("full-track").href = "https://www.youtube.com/watch?v=" + encodeURIComponent(track.youtubeId);
    byId("apple-link").href = track.url;
    duration = track.duration;
    timeline();
    if ("mediaSession" in navigator && "MediaMetadata" in window) {
      navigator.mediaSession.metadata = new MediaMetadata({title:track.title, artist:track.artist, album:track.album, artwork:[{src:track.artwork, sizes:"400x400", type:"image/jpeg"}]});
    }
  }

  function renderLibrary() {
    library.replaceChildren();
    tracks.slice(0, expanded ? tracks.length : 5).forEach((track, i) => {
      const li = document.createElement("li");
      const card = document.createElement("button");
      card.className = "track-card";
      card.type = "button";
      const sleeve = document.createElement("span");
      sleeve.className = "sleeve";
      const img = new Image();
      img.src = track.artwork;
      img.alt = "";
      img.loading = i < 5 ? "eager" : "lazy";
      const badge = document.createElement("span");
      badge.className = "track-index";
      badge.textContent = String(i + 1).padStart(2, "0");
      const cardPlay = document.createElement("span");
      cardPlay.className = "card-play";
      cardPlay.append(icon("play"));
      sleeve.append(img, badge, cardPlay);
      const details = document.createElement("span");
      details.className = "track-info";
      const title = document.createElement("strong");
      title.textContent = track.title;
      const artist = document.createElement("small");
      artist.textContent = track.artist;
      details.append(title, artist);
      card.append(sleeve, details);
      card.addEventListener("click", () => i === index ? togglePlayback() : selectTrack(i));
      li.append(card);
      library.append(li);
    });
    library.classList.toggle("expanded", expanded);
    updatePlayback(isPlaying);
  }
  byId("all-tracks").addEventListener("click", (event) => {
    expanded = !expanded;
    const button = event.currentTarget;
    button.querySelector("span").textContent = expanded ? "Show fewer" : "View all tracks";
    button.setAttribute("aria-expanded", String(expanded));
    renderLibrary();
  });

  function readVolume() {
    try {
      const saved = localStorage.getItem("himalayas-volume");
      if (saved !== null && Number.isFinite(Number(saved))) return Math.max(0, Math.min(100, Number(saved)));
    } catch { /* Use the default volume when storage is unavailable. */ }
    return 75;
  }
  function setVolume(value) {
    const amount = Number(value);
    volumeSlider.value = amount;
    volumeSlider.style.setProperty("--fill", amount + "%");
    audio.volume = amount / 100;
    if (playerReady) {
      player.setVolume(amount);
      if (amount) player.unMute();
      else player.mute();
    }
    if (amount) lastVolume = amount;
    useIcon(byId("mute"), amount ? "volume" : "muted");
    label(byId("mute"), amount ? "Mute" : "Unmute");
    try { localStorage.setItem("himalayas-volume", String(amount)); } catch { /* Storage is optional. */ }
  }
  volumeSlider.addEventListener("input", () => setVolume(volumeSlider.value));
  byId("mute").addEventListener("click", () => setVolume(Number(volumeSlider.value) ? 0 : lastVolume));

  function setSourcePanel(kind, message) {
    sourcePanel.hidden = false;
    videoFrame.hidden = kind !== "youtube";
    byId("source-label").textContent = kind === "youtube" ? "Official music video" : "Apple Music preview";
    sourceStatus.textContent = message;
    byId("change-source").textContent = kind === "youtube" ? "Play Apple Music preview" : "Try full track";
    byId("apple-link").hidden = kind === "youtube";
    byId("full-audio").hidden = kind === "youtube" || !tracks[index].fullAudioEmbed;
  }
  function clearTimer() {
    window.clearTimeout(loadTimer);
    loadTimer = 0;
  }
  function beginPreview(message) {
    clearTimer();
    source = "preview";
    if (playerReady) player.stopVideo();
    setSourcePanel("preview", message || "Listening to the official Apple Music sample.");
    audio.src = tracks[index].preview;
    duration = tracks[index].duration;
    timeline();
    if (wantsPlay) playPreview();
    else updatePlayback(false);
  }
  function playPreview() {
    const version = selection;
    const promise = audio.play();
    if (promise) promise.catch((error) => {
      if (version !== selection || source !== "preview" || error.name === "AbortError") return;
      wantsPlay = false;
      updatePlayback(false);
      sourceStatus.textContent = error.name === "NotAllowedError" ? "Press play to start the preview." : "This preview could not load. Open the track in Apple Music or YouTube.";
    });
  }
  function prepareYouTube() {
    if (window.YT?.Player) return Promise.resolve();
    if (youtubeRequest) return youtubeRequest;
    youtubeRequest = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "https://www.youtube.com/iframe_api";
      window.onYouTubeIframeAPIReady = resolve;
      script.onerror = () => { youtubeRequest = null; script.remove(); reject(new Error("YouTube unavailable")); };
      document.head.append(script);
    });
    return youtubeRequest;
  }
  function onYouTubeState(event) {
    if (source !== "youtube" || !playerReady) return;
    const currentVideo = player.getVideoData()?.video_id;
    if (currentVideo && currentVideo !== tracks[index].youtubeId) return;
    if (event.data === YT.PlayerState.PLAYING) {
      clearTimer();
      wantsPlay = true;
      updatePlayback(true);
      sourceStatus.textContent = tracks[index].title + " · " + tracks[index].artist;
    } else if (event.data === YT.PlayerState.PAUSED) {
      clearTimer();
      wantsPlay = false;
      updatePlayback(false);
    } else if (event.data === YT.PlayerState.ENDED) {
      nextTrack(true);
    }
  }
  function loadSelectedVideo() {
    if (source !== "youtube") return;
    const id = tracks[index].youtubeId;
    if (wantsPlay) player.loadVideoById(id);
    else player.cueVideoById(id);
  }
  async function beginFullTrack() {
    const version = selection;
    source = "youtube";
    audio.pause();
    setSourcePanel("youtube", "Connecting to YouTube…");
    updatePlayback(false);
    clearTimer();
    loadTimer = window.setTimeout(() => {
      if (version === selection && source === "youtube" && wantsPlay && !isPlaying) {
        beginPreview("The full player is unavailable here. Playing the official preview.");
      }
    }, 12000);
    try {
      await prepareYouTube();
      if (version !== selection || source !== "youtube") return;
      if (playerReady) { loadSelectedVideo(); return; }
      if (player) return;
      player = new YT.Player("youtube-player", {
        width:"360", height:"203", videoId:tracks[index].youtubeId,
        playerVars:{playsinline:1, rel:0, origin:location.origin, autoplay:0},
        events:{
          onReady:() => {
            playerReady = true;
            setVolume(volumeSlider.value);
            loadSelectedVideo();
          },
          onStateChange:onYouTubeState,
          onAutoplayBlocked:() => {
            if (source !== "youtube") return;
            clearTimer();
            wantsPlay = false;
            updatePlayback(false);
            sourceStatus.textContent = "Press play in the YouTube player to start the full track.";
          },
          onError:() => {
            if (source === "youtube") beginPreview("The full track is unavailable in this player. Switching to the official preview.");
          }
        }
      });
    } catch {
      if (version === selection && source === "youtube") beginPreview("YouTube could not connect. Switching to the official preview.");
    }
  }
  function selectTrack(next, remember = true) {
    if (remember && index !== next) history.push(index);
    playQueue = playQueue.filter((n) => n !== next);
    index = next;
    selection++;
    wantsPlay = true;
    scrubbing = false;
    updateSelection();
    updatePlayback(false);
    if (preferPreviews) beginPreview();
    else beginFullTrack();
  }
  function nextTrack(ended = false) {
    if (ended && repeatOne) { selectTrack(index, false); return; }
    if (shuffled) {
      if (!playQueue.length) {
        playQueue = tracks.map((_, i) => i).filter((i) => i !== index);
        for (let i = playQueue.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [playQueue[i], playQueue[j]] = [playQueue[j], playQueue[i]];
        }
      }
      selectTrack(playQueue.pop());
    } else selectTrack((index + 1) % tracks.length);
  }
  function previousTrack() {
    const recent = history.pop();
    selectTrack(recent ?? (index + tracks.length - 1) % tracks.length, false);
  }
  function pause() {
    wantsPlay = false;
    clearTimer();
    if (source === "youtube" && playerReady) player.pauseVideo();
    if (source === "preview") audio.pause();
    updatePlayback(false);
  }
  function play() {
    wantsPlay = true;
    updatePlayback(false);
    if (source === "preview") playPreview();
    else if (source === "youtube" && playerReady && player.getVideoData()?.video_id === tracks[index].youtubeId) player.playVideo();
    else beginFullTrack();
  }
  function togglePlayback() { if (isPlaying || wantsPlay) pause(); else play(); }
  const recording = byId("recording");
  byId("full-audio").addEventListener("click", () => {
    const track = tracks[index];
    if (!track.fullAudioEmbed) return;
    pause();
    byId("recording-title").textContent = track.title + " · " + track.artist;
    const frame = document.createElement("iframe");
    frame.title = track.title + " full recording on Audiomack";
    frame.src = track.fullAudioEmbed;
    frame.allow = "autoplay; encrypted-media";
    byId("recording-player").replaceChildren(frame);
    recording.showModal();
  });
  function closeRecording() {
    byId("recording-player").replaceChildren();
    recording.close();
  }
  byId("close-recording").addEventListener("click", closeRecording);
  recording.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeRecording();
  });
  playButton.addEventListener("click", togglePlayback);
  startButton.addEventListener("click", togglePlayback);
  byId("next").addEventListener("click", () => nextTrack());
  byId("previous").addEventListener("click", previousTrack);
  byId("shuffle").addEventListener("click", (event) => {
    shuffled = !shuffled;
    playQueue = [];
    event.currentTarget.setAttribute("aria-pressed", String(shuffled));
  });
  byId("repeat").addEventListener("click", (event) => {
    repeatOne = !repeatOne;
    event.currentTarget.setAttribute("aria-pressed", String(repeatOne));
  });
  byId("change-source").addEventListener("click", () => {
    selection++;
    wantsPlay = true;
    preferPreviews = source === "youtube";
    if (preferPreviews) beginPreview();
    else beginFullTrack();
  });
  audio.addEventListener("playing", () => {
    if (source === "preview") { wantsPlay = true; updatePlayback(true); }
  });
  audio.addEventListener("pause", () => {
    if (source === "preview" && !audio.ended && !wantsPlay) updatePlayback(false);
  });
  audio.addEventListener("ended", () => { if (source === "preview") nextTrack(true); });
  function previewTime() {
    if (source === "preview" && Number.isFinite(audio.duration)) timeline(audio.currentTime, audio.duration, true);
  }
  audio.addEventListener("timeupdate", previewTime);
  audio.addEventListener("loadedmetadata", previewTime);
  audio.addEventListener("error", () => {
    if (source !== "preview") return;
    wantsPlay = false;
    updatePlayback(false);
    sourceStatus.textContent = "This preview is unavailable. Open the full track below.";
  });
  window.setInterval(() => {
    if (source === "youtube" && playerReady && player.getDuration() > 0) timeline(player.getCurrentTime(), player.getDuration(), true);
  }, 350);
  slider.addEventListener("input", () => {
    scrubbing = true;
    byId("elapsed").textContent = time(slider.value);
    slider.style.setProperty("--fill", (Number(slider.value) / duration * 100) + "%");
  });
  slider.addEventListener("change", () => {
    const target = Number(slider.value);
    if (source === "youtube" && playerReady) player.seekTo(target, true);
    if (source === "preview" && Number.isFinite(audio.duration)) audio.currentTime = target;
    scrubbing = false;
    timeline(target, duration, true);
  });
  slider.addEventListener("pointercancel", () => { scrubbing = false; });
  if ("mediaSession" in navigator) {
    for (const [action, handler] of Object.entries({play, pause, nexttrack:() => nextTrack(), previoustrack:previousTrack})) {
      try { navigator.mediaSession.setActionHandler(action, handler); } catch { /* Unsupported system control. */ }
    }
  }

  function updateMotion() {
    const paused = film.paused;
    byId("cinema").classList.toggle("scenery-paused", paused);
    useIcon(byId("motion"), paused ? "play" : "pause");
    label(byId("motion"), paused ? "Play scenery" : "Pause scenery");
    byId("motion").setAttribute("aria-pressed", String(!paused));
  }
  function startScenery() { film.play().catch(updateMotion); }
  film.addEventListener("play", updateMotion);
  film.addEventListener("pause", updateMotion);
  byId("motion").addEventListener("click", () => film.paused ? startScenery() : film.pause());
  motionPreference.addEventListener("change", (event) => { if (event.matches) film.pause(); else startScenery(); });
  if (!motionPreference.matches) startScenery();
  updateMotion();

  const header = document.querySelector(".site-header");
  function focusMode(on) {
    document.body.classList.toggle("focusing", on);
    header.inert = on;
    byId("soundtrack").inert = on;
    document.querySelector(".skip").inert = on;
    if (on) {
      lastActiveElement = document.activeElement;
      document.querySelector(".focus-exit").focus({preventScroll:true});
    } else lastActiveElement?.focus({preventScroll:true});
  }
  document.querySelector(".focus-open").addEventListener("click", () => focusMode(true));
  document.querySelector(".focus-exit").addEventListener("click", () => focusMode(false));
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !recording.open && document.body.classList.contains("focusing")) focusMode(false);
  });
  const navLinks = [...document.querySelectorAll(".main-nav a")];
  function updateNav() {
    const onList = byId("soundtrack").getBoundingClientRect().top < window.innerHeight * .45 ||
      (window.scrollY > 20 && window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2);
    navLinks.forEach((link, i) => {
      const active = i === (onList ? 1 : 0);
      link.classList.toggle("active", active);
      if (active) link.setAttribute("aria-current", "location");
      else link.removeAttribute("aria-current");
    });
  }
  window.addEventListener("scroll", updateNav, {passive:true});
  const totalMinutes = Math.round(tracks.reduce((sum, track) => sum + track.duration, 0) / 60);
  byId("playlist-length").textContent = Math.floor(totalMinutes / 60) + " hr " + totalMinutes % 60 + " min";
  byId("track-count").textContent = tracks.length + " songs";
  setVolume(readVolume());
  renderLibrary();
  updateSelection();
  updateNav();
})();
