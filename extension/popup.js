const form = document.getElementById("settings-form");
const status = document.getElementById("status");
const toggleButton = document.getElementById("toggle-session");
const DEFAULT_SETTINGS = {
  serverUrl: "ws://127.0.0.1:8765",
  sourceLanguage: "en",
  targetLanguage: "",
  overlayPosition: "bottom",
  captionScale: 1,
  playbackDelaySeconds: 2
};

refreshToggleState();

loadSettings();

form.addEventListener("submit", (event) => {
  event.preventDefault();

  void saveSettings();
});

toggleButton.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "TOGGLE_ACTIVE_TAB" }, (response) => {
    if (chrome.runtime.lastError || !response?.ok) {
      status.textContent = response?.error ?? chrome.runtime.lastError?.message ?? "Toggle failed";
      return;
    }

    updateToggleButton(response.active);
  });
});

function refreshToggleState() {
  chrome.runtime.sendMessage({ type: "GET_ACTIVE_TAB_STATE" }, (response) => {
    if (chrome.runtime.lastError || !response) {
      return;
    }

    updateToggleButton(Boolean(response.active));
  });
}

function updateToggleButton(active) {
  toggleButton.textContent = active ? "Stop Live Subtitles" : "Start Live Subtitles";
}

function field(name) {
  return form.elements.namedItem(name);
}

async function loadSettings() {
  try {
    const settings = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
    const merged = { ...DEFAULT_SETTINGS, ...settings };
    field("serverUrl").value = merged.serverUrl ?? "";
    field("sourceLanguage").value = merged.sourceLanguage ?? "en";
    field("targetLanguage").value = merged.targetLanguage ?? "";
    field("overlayPosition").value = merged.overlayPosition ?? "bottom";
    field("captionScale").value = String(merged.captionScale ?? 1);
    field("playbackDelaySeconds").value = String(merged.playbackDelaySeconds ?? 2);
  } catch (error) {
    status.textContent = error?.message ?? "Unable to load settings";
  }
}

async function saveSettings() {
  const settings = {
    serverUrl: field("serverUrl").value.trim() || DEFAULT_SETTINGS.serverUrl,
    sourceLanguage: field("sourceLanguage").value.trim().toLowerCase() || DEFAULT_SETTINGS.sourceLanguage,
    targetLanguage: field("targetLanguage").value.trim().toLowerCase(),
    overlayPosition: field("overlayPosition").value === "top" ? "top" : "bottom",
    captionScale: Number(field("captionScale").value),
    playbackDelaySeconds: Number(field("playbackDelaySeconds").value)
  };

  try {
    await chrome.storage.local.set(settings);
  } catch (error) {
    status.textContent = error?.message ?? "Save failed";
    return;
  }

  chrome.runtime.sendMessage({ type: "SETTINGS_CHANGED" }, (response) => {
    if (chrome.runtime.lastError || !response?.ok) {
      status.textContent = response?.error ?? chrome.runtime.lastError?.message ?? "Saved locally but failed to broadcast";
      return;
    }

    status.textContent = "Saved";
    window.setTimeout(() => {
      status.textContent = "";
    }, 1200);
  });
}
