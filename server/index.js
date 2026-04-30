import { WebSocket, WebSocketServer } from "ws";

const config = {
  apiKey: process.env.STT_API_KEY ?? "",
  baseUrl: process.env.STT_BASE_URL ?? "https://api.openai.com/v1",
  model: process.env.STT_MODEL ?? "",
  translateModel: process.env.TRANSLATE_MODEL ?? "",
  language: process.env.STT_LANGUAGE ?? "",
  port: Number(process.env.STT_SERVER_PORT ?? 8765)
};

const wss = new WebSocketServer({ host: "127.0.0.1", port: config.port });

wss.on("connection", (socket) => {
  console.log("Client connected");
  const client = {
    queue: [],
    processing: false,
    mimeType: "audio/webm",
    sourceLanguage: config.language,
    targetLanguage: "",
    transcriptContext: "",
    missingConfigNotified: false,
    chunkCount: 0
  };

  socket.on("message", async (data, isBinary) => {
    if (!isBinary) {
      handleControlFrame(socket, client, String(data));
      return;
    }

    client.queue.push(Buffer.from(data));
    client.chunkCount += 1;
    if (client.chunkCount === 1) {
      console.log(`First audio chunk received (${client.queue[0]?.length ?? 0} bytes)`);
      socket.send(JSON.stringify({
        type: "STATUS",
        text: "Audio detected, transcribing..."
      }));
    }
    void processQueue(socket, client);
  });

  socket.on("close", () => {
    console.log("Client disconnected");
  });
});

wss.on("listening", () => {
  console.log(`Subtitle server listening on ws://127.0.0.1:${config.port}`);
});

function handleControlFrame(socket, client, raw) {
  try {
    const message = JSON.parse(raw);
    if (message.type === "START" && typeof message.mimeType === "string") {
      console.log("START received", {
        mimeType: message.mimeType,
        sourceLanguage: message.options?.sourceLanguage ?? "",
        targetLanguage: message.options?.targetLanguage ?? ""
      });
      client.mimeType = message.mimeType;
      client.sourceLanguage = normalizeLanguage(message.options?.sourceLanguage, config.language);
      client.targetLanguage = normalizeLanguage(message.options?.targetLanguage, "");
      emitStartupStatus(socket, client);
    }
  } catch (error) {
    socket.send(JSON.stringify({
      type: "ERROR",
      error: "Invalid control message"
    }));
  }
}

async function processQueue(socket, client) {
  if (client.processing) {
    return;
  }

  client.processing = true;

  try {
    while (client.queue.length > 0 && socket.readyState === WebSocket.OPEN) {
      const chunk = client.queue.shift();
      const text = await transcribeChunk(client, chunk, client.mimeType);
      if (!text) {
        continue;
      }

      const translation = await maybeTranslate(text, client.targetLanguage);
      socket.send(JSON.stringify({
        type: "TRANSCRIPT",
        text,
        translation
      }));
    }
  } catch (error) {
    console.error("Subtitle processing error", error);
    socket.send(JSON.stringify({
      type: "ERROR",
      error: error?.message ?? "Subtitle server error"
    }));
  } finally {
    client.processing = false;
  }
}

async function transcribeChunk(client, chunk, mimeType) {
  if (!config.apiKey || !config.model) {
    if (!client.missingConfigNotified) {
      client.missingConfigNotified = true;
      throw new Error("Server is running, but STT_API_KEY or STT_MODEL is missing");
    }
    return "";
  }

  const form = new FormData();
  form.set("file", new Blob([chunk], { type: mimeType }), `chunk.${extensionForMimeType(mimeType)}`);
  form.set("model", config.model);

  if (client.sourceLanguage) {
    form.set("language", client.sourceLanguage);
  }

  if (client.transcriptContext) {
    form.set("prompt", trailingContext(client.transcriptContext));
  }

  let response;
  try {
    response = await fetch(`${config.baseUrl.replace(/\/$/, "")}/audio/transcriptions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`
      },
      body: form
    });
  } catch (error) {
    throw new Error(`Transcription request failed: ${error?.message ?? "network error"}`);
  }

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Transcription request failed with ${response.status}: ${compactError(errorText)}`);
  }

  const payload = await response.json();
  const text = typeof payload.text === "string" ? payload.text.trim() : "";
  if (!text) {
    return "";
  }

  const deduped = dedupeAgainstContext(client.transcriptContext, text);
  if (!deduped) {
    return "";
  }

  client.transcriptContext = appendContext(client.transcriptContext, deduped);
  return deduped;
}

function extensionForMimeType(mimeType) {
  if (mimeType.includes("webm")) {
    return "webm";
  }

  if (mimeType.includes("ogg")) {
    return "ogg";
  }

  return "bin";
}

async function maybeTranslate(text, targetLanguage) {
  if (!targetLanguage || !config.translateModel || !config.apiKey) {
    return "";
  }

  let response;
  try {
    response = await fetch(`${config.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: config.translateModel,
        temperature: 0.2,
        messages: [
          {
            role: "system",
            content: `Translate subtitle lines into ${targetLanguage}. Return only the translated subtitle text.`
          },
          {
            role: "user",
            content: text
          }
        ]
      })
    });
  } catch (error) {
    console.error("Translation request failed", error);
    return "";
  }

  if (!response.ok) {
    const errorText = await response.text();
    console.error("Translation request failed", response.status, errorText);
    return "";
  }

  const payload = await response.json();
  return payload.choices?.[0]?.message?.content?.trim?.() ?? "";
}

function dedupeAgainstContext(context, incoming) {
  const prior = context.toLowerCase();
  const next = incoming.toLowerCase();

  if (prior.endsWith(next)) {
    return "";
  }

  const overlap = longestSuffixPrefix(prior, next);
  if (overlap >= 12) {
    return incoming.slice(overlap).trim();
  }

  return incoming;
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

function appendContext(context, text) {
  const joined = context ? `${context} ${text}` : text;
  return trailingContext(joined, 400);
}

function trailingContext(text, maxLength = 220) {
  return text.length > maxLength ? text.slice(-maxLength) : text;
}

function normalizeLanguage(value, fallback) {
  if (typeof value !== "string") {
    return fallback;
  }

  return value.trim().toLowerCase();
}

function emitStartupStatus(socket, client) {
  if (!config.apiKey || !config.model) {
    socket.send(JSON.stringify({
      type: "ERROR",
      error: "Server is running, but STT_API_KEY or STT_MODEL is missing"
    }));
    return;
  }

  const details = [`source=${client.sourceLanguage || "auto"}`];
  if (client.targetLanguage) {
    details.push(`translate=${client.targetLanguage}`);
  }

  socket.send(JSON.stringify({
    type: "STATUS",
    text: `Listening for speech (${details.join(", ")})`
  }));
}

function compactError(text) {
  const singleLine = String(text ?? "").replace(/\s+/g, " ").trim();
  return singleLine.length > 180 ? `${singleLine.slice(0, 177)}...` : singleLine;
}
