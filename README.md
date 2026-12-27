# Quran AI Factory Worker + Media Pipeline

Bun-based queue worker and FFmpeg media renderer.

## Worker Railway variables
- ORCHESTRATOR_API_URL: public orchestrator API base URL.
- ORCHESTRATOR_API_KEY: same bearer token as the orchestrator API.
- MEDIA_PIPELINE_URL: media service HTTPS URL ending in /render.
- POLL_INTERVAL_MS: optional polling interval (default 3000).
- WORKER_ID: optional worker label.

## Media pipeline Railway variables
- ORCHESTRATOR_API_KEY: shared bearer token used to authorize render requests.
- PORT: supplied by Railway.

Deploy this same repository as a second Railway service with start command `bun run src/media.ts`, then generate a public domain and set the worker MEDIA_PIPELINE_URL to `https://<media-domain>/render`.

The renderer accepts JSON with `audio_url` (required HTTPS URL), and optional `background_url` (HTTPS URL). It renders an H.264/AAC MP4 with FFmpeg and returns an `artifact_url` served by the media service. Artifacts are held on the container's ephemeral filesystem; add a persistent volume or object storage before relying on long-term retention. The worker reports a job blocked if no pipeline URL is configured; it never falsely reports completion.

Quran integrity: the renderer does not invent recitation or Quran text. It renders only supplied audio and optional background. Human approval of canonical text, reciter rights, audio, and timing remains required before publication.
