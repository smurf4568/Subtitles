if (!globalThis.__liveSubtitlesOverlayInitialized) {
  globalThis.__liveSubtitlesOverlayInitialized = true;

  const MAX_BLOCKS = 3;
  const LINE_TTL_MS = 9000;
  const STATUS_TTL_MS = 5000;
  const root = ensureRoot();
  const linesContainer = ensureChild(root, "div", "live-subtitles-lines");
  const statusNode = ensureChild(root, "div", "live-subtitles-status", linesContainer);
  const transcriptHistory = [];
  let statusTimer = null;
  let playbackDelaySeconds = 2;
  let playbackDelayTimer = null;
  let sessionActive = false;

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === "PING") {
      sendResponse({ ok: true });
      return;
    }

    if (message?.type === "SESSION_STATE") {
      sessionActive = Boolean(message.active);
      root.dataset.active = String(sessionActive);
      applySettings(message.settings);
      syncPlaybackDelay();
      if (!sessionActive) {
        linesContainer.innerHTML = "";
        transcriptHistory.length = 0;
      }
      return;
    }

    if (message?.type === "SETTINGS_UPDATED") {
      applySettings(message.settings);
      return;
    }

    if (message?.type === "SESSION_STATUS") {
      setStatus(message.text, "info");
      return;
    }

    if (message?.type === "SESSION_ERROR") {
      root.dataset.active = "true";
      setStatus(message.error, "error", true);
      return;
    }

    if (message?.type === "TRANSCRIPT" && typeof message.text === "string") {
      clearStatus();
      appendTranscript(message.text, message.translation ?? "");
    }
  });

  chrome.runtime.sendMessage({ type: "GET_SETTINGS" }, (settings) => {
    if (chrome.runtime.lastError || !settings || settings.ok === false) {
      return;
    }

    applySettings(settings);
  });

  function ensureRoot() {
    let existing = document.getElementById("live-subtitles-root");
    if (existing) {
      ensureChild(existing, "div", "live-subtitles-pill").textContent = "Live Subtitles";
      return existing;
    }

    existing = document.createElement("div");
    existing.id = "live-subtitles-root";
    existing.dataset.active = "false";
    ensureChild(existing, "div", "live-subtitles-pill").textContent = "Live Subtitles";
    ensureChild(existing, "div", "live-subtitles-status");
    ensureChild(existing, "div", "live-subtitles-lines");
    document.documentElement.appendChild(existing);
    return existing;
  }

  function ensureChild(rootNode, tagName, className, beforeNode = null) {
    let child = rootNode.querySelector(`.${className}`);
    if (child) {
      return child;
    }

    child = document.createElement(tagName);
    child.className = className;

    if (beforeNode && beforeNode.parentNode === rootNode) {
      rootNode.insertBefore(child, beforeNode);
    } else {
      rootNode.appendChild(child);
    }

    return child;
  }

  function applySettings(settings = {}) {
    root.dataset.position = settings.overlayPosition === "top" ? "top" : "bottom";
    root.style.setProperty("--subtitle-scale", String(clampNumber(settings.captionScale, 0.8, 1.6, 1)));
    playbackDelaySeconds = clampNumber(settings.playbackDelaySeconds, 0, 10, 2);
    syncPlaybackDelay();
  }

  function appendTranscript(text, translation) {
    const trimmed = suppressOverlap(text.trim());
    if (!trimmed) {
      return;
    }

    const block = document.createElement("div");
    block.className = "live-subtitles-block";

    const primary = document.createElement("div");
    primary.className = "live-subtitles-line";
    primary.textContent = trimmed;
    block.appendChild(primary);

    if (translation && translation.trim() && translation.trim() !== trimmed) {
      const secondary = document.createElement("div");
      secondary.className = "live-subtitles-line";
      secondary.dataset.kind = "translation";
      secondary.textContent = translation.trim();
      block.appendChild(secondary);
    }

    linesContainer.appendChild(block);
    transcriptHistory.push(trimmed.toLowerCase());
    if (transcriptHistory.length > 12) {
      transcriptHistory.shift();
    }

    window.setTimeout(() => {
      block.remove();
    }, LINE_TTL_MS);

    while (linesContainer.children.length > MAX_BLOCKS) {
      linesContainer.removeChild(linesContainer.firstElementChild);
    }
  }

  function suppressOverlap(text) {
    const lower = text.toLowerCase();

    for (let index = transcriptHistory.length - 1; index >= 0; index -= 1) {
      const prior = transcriptHistory[index];
      if (lower === prior) {
        return "";
      }

      const overlap = longestSuffixPrefix(prior, lower);
      if (overlap >= 12) {
        return text.slice(overlap).trim();
      }
    }

    return text;
  }

  function longestSuffixPrefix(a, b) {
    const max = Math.min(a.length, b.length);
    for (let size = max; size >= 1; size -= 1) {
      if (a.slice(-size) === b.slice(0, size)) {
        return size;
      }
    }

    return 0;
  }

  function clampNumber(value, min, max, fallback) {
    const number = Number(value);
    if (!Number.isFinite(number)) {
      return fallback;
    }

    return Math.min(max, Math.max(min, number));
  }

  function setStatus(text, variant, sticky = false) {
    statusNode.textContent = text ?? "";
    statusNode.dataset.variant = variant;

    if (statusTimer) {
      window.clearTimeout(statusTimer);
      statusTimer = null;
    }

    if (!sticky && text) {
      statusTimer = window.setTimeout(() => {
        clearStatus();
      }, STATUS_TTL_MS);
    }
  }

  function clearStatus() {
    statusNode.textContent = "";
    delete statusNode.dataset.variant;
    if (statusTimer) {
      window.clearTimeout(statusTimer);
      statusTimer = null;
    }
  }

  function syncPlaybackDelay() {
    if (!sessionActive || playbackDelaySeconds <= 0) {
      if (playbackDelayTimer) {
        window.clearInterval(playbackDelayTimer);
        playbackDelayTimer = null;
      }
      return;
    }

    if (playbackDelayTimer) {
      return;
    }

    playbackDelayTimer = window.setInterval(() => {
      maintainPlaybackDelay();
    }, 1000);

    maintainPlaybackDelay();
  }

  function maintainPlaybackDelay() {
    const video = findPrimaryVideo();
    if (!video || !video.seekable || video.seekable.length === 0) {
      return;
    }

    const liveEdge = video.seekable.end(video.seekable.length - 1);
    const floor = video.seekable.start(video.seekable.length - 1);
    const targetTime = Math.max(floor, liveEdge - playbackDelaySeconds);
    const drift = targetTime - video.currentTime;

    if (Math.abs(drift) > 0.75) {
      try {
        video.currentTime = targetTime;
      } catch (error) {
        // Some players block scripted seeks; ignore and retry on the next tick.
      }
    }
  }

  function findPrimaryVideo() {
    const videos = Array.from(document.querySelectorAll("video"));
    if (videos.length === 0) {
      return null;
    }

    return videos
      .filter((video) => video.readyState > 0)
      .sort((left, right) => (right.clientWidth * right.clientHeight) - (left.clientWidth * left.clientHeight))[0] ?? null;
  }
}
