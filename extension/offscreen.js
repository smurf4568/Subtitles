let activeSession = null;
const CHUNK_DURATION_MS = 1500;

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  void handleMessage(message, sendResponse);
  return true;
});

async function handleMessage(message, sendResponse) {
  if (message?.type === "START_CAPTURE") {
    await startCapture(message);
    sendResponse({ ok: true });
    return;
  }

  if (message?.type === "STOP_CAPTURE") {
    await stopCapture(message.tabId);
    sendResponse({ ok: true });
    return;
  }

  sendResponse({ ok: false });
}

async function startCapture({ tabId, streamId, serverUrl, options }) {
  if (activeSession) {
    await stopCapture(activeSession.tabId);
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: "tab",
          chromeMediaSourceId: streamId
        }
      },
      video: false
    });

    const monitor = createAudioMonitor(stream);
    const socket = await connectSocket(serverUrl);
    attachSocketListeners(socket, tabId);
    const recorder = buildRecorder(stream, socket, tabId);

    socket.send(JSON.stringify({
      type: "START",
      tabId,
      mimeType: recorder.mimeType || "audio/webm",
      options: {
        sourceLanguage: options?.sourceLanguage ?? "en",
        targetLanguage: options?.targetLanguage ?? ""
      }
    }));

    activeSession = {
      tabId,
      stream,
      socket,
      recorder,
      monitor,
      segmentTimerId: null,
      stopping: false
    };
    startSegmentLoop(activeSession);
  } catch (error) {
    await chrome.runtime.sendMessage({
      type: "SESSION_ERROR",
      tabId,
      error: error?.message ?? "Unable to start tab audio capture"
    });
    throw error;
  }
}

async function stopCapture(tabId) {
  if (!activeSession || activeSession.tabId !== tabId) {
    return;
  }

  activeSession.stopping = true;
  if (activeSession.segmentTimerId) {
    window.clearTimeout(activeSession.segmentTimerId);
  }

  if (activeSession.recorder.state !== "inactive") {
    activeSession.recorder.stop();
  }

  for (const track of activeSession.stream.getTracks()) {
    track.stop();
  }

  if (activeSession.monitor) {
    activeSession.monitor.disconnect();
  }

  if (activeSession.socket.readyState === WebSocket.OPEN) {
    activeSession.socket.send(JSON.stringify({
      type: "STOP",
      tabId
    }));
  }

  activeSession.socket.close();
  activeSession = null;

  await chrome.runtime.sendMessage({
    type: "CAPTURE_STOPPED",
    tabId
  });
}

function buildRecorder(stream, socket, tabId) {
  const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
    ? "audio/webm;codecs=opus"
    : "audio/webm";

  const recorder = new MediaRecorder(stream, {
    mimeType,
    audioBitsPerSecond: 128000
  });

  recorder.addEventListener("dataavailable", async (event) => {
    if (!event.data || event.data.size === 0 || socket.readyState !== WebSocket.OPEN) {
      return;
    }

    const buffer = await event.data.arrayBuffer();
    socket.send(buffer);
  });

  recorder.addEventListener("stop", () => {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: "RECORDER_STOPPED" }));
    }
  });

  recorder.addEventListener("error", async (event) => {
    await chrome.runtime.sendMessage({
      type: "SESSION_ERROR",
      tabId,
      error: event.error?.message ?? "MediaRecorder error"
    });
  });

  return recorder;
}

function startSegmentLoop(session) {
  const { recorder } = session;

  recorder.addEventListener("stop", () => {
    if (!activeSession || activeSession !== session || session.stopping) {
      return;
    }

    scheduleSegmentStop(session);
    recorder.start();
  });

  recorder.start();
  scheduleSegmentStop(session);
}

function scheduleSegmentStop(session) {
  if (!activeSession || activeSession !== session || session.stopping) {
    return;
  }

  if (session.segmentTimerId) {
    window.clearTimeout(session.segmentTimerId);
  }

  session.segmentTimerId = window.setTimeout(() => {
    if (!activeSession || activeSession !== session || session.stopping) {
      return;
    }

    if (session.recorder.state === "recording") {
      session.recorder.stop();
    }
  }, CHUNK_DURATION_MS);
}

function connectSocket(serverUrl) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(serverUrl);
    socket.binaryType = "arraybuffer";

    socket.addEventListener("open", () => resolve(socket), { once: true });
    socket.addEventListener("error", () => reject(new Error("Unable to connect to subtitle server")), {
      once: true
    });
    socket.addEventListener("close", async () => {
      if (!activeSession) {
        return;
      }

      const tabId = activeSession.tabId;
      activeSession = null;
      await chrome.runtime.sendMessage({
        type: "CAPTURE_STOPPED",
        tabId
      });
    });
  });
}

function attachSocketListeners(socket, tabId) {
  socket.addEventListener("message", async (event) => {
    try {
      const payload = JSON.parse(event.data);
      if (payload.type === "TRANSCRIPT" && payload.text) {
        await chrome.runtime.sendMessage({
          type: "TRANSCRIPT",
          tabId,
          text: payload.text,
          translation: payload.translation ?? ""
        });
        return;
      }

      if (payload.type === "ERROR") {
        await chrome.runtime.sendMessage({
          type: "SESSION_ERROR",
          tabId,
          error: payload.error ?? "Subtitle server error"
        });
        return;
      }

      if (payload.type === "STATUS") {
        await chrome.runtime.sendMessage({
          type: "SESSION_STATUS",
          tabId,
          text: payload.text ?? ""
        });
      }
    } catch (error) {
      console.error("Invalid transcript payload", error);
    }
  });
}

function createAudioMonitor(stream) {
  const audioContext = new AudioContext();
  const source = audioContext.createMediaStreamSource(stream);
  const gain = audioContext.createGain();
  gain.gain.value = 1;
  source.connect(gain);
  gain.connect(audioContext.destination);

  return {
    disconnect() {
      source.disconnect();
      gain.disconnect();
      void audioContext.close();
    }
  };
}
