# Live Subtitles Overlay

Don't you just hate it when that video doesn't have subtitles?  Well, now you can create subtitles in real time over a video feed in Chrome using this handly plugin.

It uses a Chromium extension to:

- capture the active tab's audio
- send 1.5-second audio chunks to a local transcription service
- render returned transcript lines as an overlay on the page
- optionally render a translated second line

## Why this shape

For DRM-backed streaming sites, direct access to the decoded video stream is limited. A browser extension that captures tab audio and paints an overlay in-page is the least fragile path.

## Architecture

1. `extension/background.js`
   Handles toolbar clicks, starts/stops tab capture, and forwards transcript events to the page.
2. `extension/offscreen.js`
   Consumes the tab audio stream in an offscreen document and streams audio chunks to the local server.
3. `extension/content.js`
   Renders the subtitle overlay over the page.
4. `extension/popup.js`
   Stores provider, language, and overlay settings.
5. `server/index.js`
   Accepts audio chunks over WebSocket and forwards them to a configurable speech-to-text API.

## Current limitations

- The server now carries a short rolling transcript prompt to improve continuity, but this is still chunk-based transcription rather than true streaming ASR.
- It targets Chromium extension APIs. Safari and Firefox need different capture plumbing.
- Some DRM playback combinations can still be temperamental depending on browser version and platform.

## Quick start

1. Install dependencies:

```bash
npm install
```

2. Copy the environment file and configure your transcription provider:

```bash
cp .env.example .env
```

3. Start the local server:

```bash
npm run dev
```

4. Open `chrome://extensions`, enable Developer Mode, choose `Load unpacked`, and select the `extension/` folder.

5. Open the extension popup and set your server URL, source language, and optional target language.

6. Open a streaming page, start playback, open the extension popup, then use `Start Live Subtitles`.

## Environment

The local server accepts any OpenAI-compatible transcription endpoint that implements `POST /audio/transcriptions`.

- `STT_API_KEY`
- `STT_BASE_URL`
- `STT_MODEL`
- `STT_LANGUAGE`
- `TRANSLATE_MODEL`
- `STT_SERVER_PORT`

If `STT_API_KEY` or `STT_MODEL` are missing, the server stays up but returns no transcript text.

If `TRANSLATE_MODEL` is set and the popup has a target language, the overlay shows a translated second line.

## Next improvements

- switch from chunk upload transcription to a true low-latency realtime speech stream
- add smarter subtitle segmentation instead of one chunk-to-one caption block
- add provider presets and connection health in the popup
- add per-site positioning rules for players with fixed controls
