# Quran AI Factory Worker

Bun-based queue worker for the Quran AI Factory orchestrator.

## Required Railway variables

- `ORCHESTRATOR_API_URL`: public base URL of quran-orchestrator-api (no trailing slash).
- `ORCHESTRATOR_API_KEY`: same bearer token configured on the orchestrator API.
- `MEDIA_PIPELINE_URL`: HTTP endpoint for the actual audio/video rendering pipeline.
- `POLL_INTERVAL_MS`: optional polling interval (default 3000).
- `WORKER_ID`: optional worker label.

The worker claims jobs from `POST /v1/worker/claim`, forwards them to the configured media pipeline, and reports completion, retry, or blocked status to the orchestrator.

**Important:** This worker is queue orchestration, not an audio/video renderer. If `MEDIA_PIPELINE_URL` is unset, jobs are marked blocked with an explicit reason rather than being falsely reported as completed. Connect a pipeline that returns a JSON result before enabling production rendering.
