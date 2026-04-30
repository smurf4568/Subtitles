const OFFSCREEN_URL = "offscreen.html";
const DEFAULT_SERVER_URL = "ws://127.0.0.1:8765";
const sessions = new Map();
const DEFAULT_SETTINGS = {
  serverUrl: DEFAULT_SERVER_URL,
  sourceLanguage: "en",
  targetLanguage: "",
  overlayPosition: "bottom",
  captionScale: 1,
  playbackDelaySeconds: 2
};

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab.id) {
    return;
  }

  if (sessions.has(tab.id)) {
    await stopSession(tab.id);
    return;
  }

  await startSession(tab.id);
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  void handleRuntimeMessage(message, sender, sendResponse);
  return true;
});

async function handleRuntimeMessage(message, sender, sendResponse) {
  if (message?.type === "TOGGLE_ACTIVE_TAB") {
    sendResponse(await toggleActiveTabSession());
    return;
  }

  if (message?.type === "GET_ACTIVE_TAB_STATE") {
    sendResponse(await getActiveTabState());
    return;
  }

  if (message?.type === "GET_SETTINGS") {
    try {
      sendResponse(await loadSettings());
    } catch (error) {
      sendResponse({ ok: false, error: error?.message ?? "Unable to load settings" });
    }
    return;
  }

  if (message?.type === "SAVE_SETTINGS" && message.settings) {
    try {
      const nextSettings = sanitizeSettings(message.settings);
      await chrome.storage.local.set(nextSettings);
      await broadcastSettings();
      sendResponse({ ok: true, settings: nextSettings });
    } catch (error) {
      sendResponse({ ok: false, error: error?.message ?? "Unable to save settings" });
    }
    return;
  }

  if (message?.type === "SETTINGS_CHANGED") {
    await broadcastSettings();
    sendResponse({ ok: true });
    return;
  }

  if (message?.type === "TRANSCRIPT" && Number.isInteger(message.tabId)) {
    await chrome.tabs.sendMessage(message.tabId, {
      type: "TRANSCRIPT",
      text: message.text,
      translation: message.translation ?? ""
    });
    sendResponse({ ok: true });
    return;
  }

  if (message?.type === "SESSION_ERROR" && Number.isInteger(message.tabId)) {
    sessions.delete(message.tabId);
    await chrome.tabs.sendMessage(message.tabId, {
      type: "SESSION_ERROR",
      error: message.error ?? "Unknown subtitle error"
    });
    sendResponse({ ok: true });
    return;
  }

  if (message?.type === "SESSION_STATUS" && Number.isInteger(message.tabId)) {
    await chrome.tabs.sendMessage(message.tabId, {
      type: "SESSION_STATUS",
      text: message.text ?? ""
    });
    sendResponse({ ok: true });
    return;
  }

  if (message?.type === "CAPTURE_STOPPED" && Number.isInteger(message.tabId)) {
    sessions.delete(message.tabId);
    await chrome.tabs.sendMessage(message.tabId, {
      type: "SESSION_STATE",
      active: false
    });
    sendResponse({ ok: true });
    return;
  }

  sendResponse({ ok: false });
}

async function startSession(tabId) {
  await ensureOffscreenDocument();
  await ensureContentScript(tabId);

  const settings = await loadSettings();
  const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });

  try {
    await chrome.runtime.sendMessage({
      type: "START_CAPTURE",
      tabId,
      streamId,
      serverUrl: settings.serverUrl,
      options: {
        sourceLanguage: settings.sourceLanguage,
        targetLanguage: settings.targetLanguage
      }
    });

    sessions.set(tabId, { settings });
    await chrome.tabs.sendMessage(tabId, {
      type: "SESSION_STATE",
      active: true,
      settings
    });
    await chrome.tabs.sendMessage(tabId, {
      type: "SESSION_STATUS",
      text: "Connecting to subtitle server..."
    });
  } catch (error) {
    sessions.delete(tabId);
    await chrome.tabs.sendMessage(tabId, {
      type: "SESSION_ERROR",
      error: error?.message ?? "Unable to start live subtitles"
    });
    throw error;
  }
}

async function stopSession(tabId) {
  sessions.delete(tabId);
  await chrome.runtime.sendMessage({
    type: "STOP_CAPTURE",
    tabId
  });
  await chrome.tabs.sendMessage(tabId, {
    type: "SESSION_STATE",
    active: false
  });
}

async function ensureOffscreenDocument() {
  const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_URL);
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [offscreenUrl]
  });

  if (contexts.length > 0) {
    return;
  }

  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ["USER_MEDIA"],
    justification: "Capture tab audio in an offscreen document and forward it to a local speech service."
  });
}

async function toggleActiveTabSession() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) {
    return { ok: false, error: "No active tab" };
  }

  try {
    if (sessions.has(tab.id)) {
      await stopSession(tab.id);
      return { ok: true, active: false };
    }

    await startSession(tab.id);
    return { ok: true, active: true };
  } catch (error) {
    return {
      ok: false,
      error: error?.message ?? "Unable to toggle live subtitles"
    };
  }
}

async function getActiveTabState() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return {
    active: Boolean(tab?.id && sessions.has(tab.id))
  };
}

async function loadSettings() {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
  return sanitizeSettings({ ...DEFAULT_SETTINGS, ...stored });
}

function sanitizeSettings(input) {
  return {
    serverUrl: typeof input.serverUrl === "string" && input.serverUrl.trim()
      ? input.serverUrl.trim()
      : DEFAULT_SERVER_URL,
    sourceLanguage: normalizeLanguage(input.sourceLanguage, "en"),
    targetLanguage: normalizeLanguage(input.targetLanguage, ""),
    overlayPosition: input.overlayPosition === "top" ? "top" : "bottom",
    captionScale: clampNumber(input.captionScale, 0.8, 1.6, 1),
    playbackDelaySeconds: clampNumber(input.playbackDelaySeconds, 0, 10, 2)
  };
}

function normalizeLanguage(value, fallback) {
  if (typeof value !== "string") {
    return fallback;
  }

  return value.trim().toLowerCase();
}

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return fallback;
  }

  return Math.min(max, Math.max(min, number));
}

async function broadcastSettings() {
  try {
    const settings = await loadSettings();
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    await Promise.allSettled(
      tabs
        .filter((tab) => Number.isInteger(tab.id))
        .map((tab) =>
          chrome.tabs.sendMessage(tab.id, {
            type: "SETTINGS_UPDATED",
            settings
          })
        )
    );
  } catch (error) {
    console.warn("Unable to broadcast settings", error);
  }
}

async function ensureContentScript(tabId) {
  try {
    const response = await chrome.tabs.sendMessage(tabId, { type: "PING" });
    if (response?.ok) {
      return;
    }
  } catch (error) {
    // Inject below.
  }

  await chrome.scripting.insertCSS({
    target: { tabId },
    files: ["content.css"]
  });

  await chrome.scripting.executeScript({
    target: { tabId },
    files: ["content.js"]
  });
}
