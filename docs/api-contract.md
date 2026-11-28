# API contract (Worker)

The frontend (`frontend/js/api.js`) already calls these. Phase 3 implements them.
All bodies are JSON. Errors: `{ "error": { "code": "...", "message": "shown to the user" } }`.
`not_found` (404) means the job was deleted or never existed.

| Method and path | Body | Returns |
|---|---|---|
| `POST /api/uploads` | `{ filename, size, contentType }` | `{ uploadId, uploadUrl }` (expiring, single-use URL; the file is sent to it with `PUT`) |
| `POST /api/jobs` | `{ source, start, end }` (seconds) | job, status 201 |
| `GET /api/jobs/:id` | | job (fresh `downloadUrl` every time when done) |
| `POST /api/jobs/:id/retry` | | job (re-queued) |

`source` is `{ type: "upload", uploadId, filename }` or `{ type: "url", url }`.

```json
{
  "id": "job_...",                      // unguessable
  "status": "queued | processing | done | failed",
  "progress": 0,                        // 0-100 or null
  "stage": "downloading | encoding | uploading",  // or null
  "createdAt": "ISO time",
  "expiresAt": "ISO time",              // files are deleted at this time
  "input": { "label": "match.mp4", "sourceType": "upload", "start": 2515, "end": 2655, "duration": 140 },
  "result": { "downloadUrl": "https://...", "filename": "clip.mp4", "sizeBytes": 0,
              "durationSeconds": 0, "width": 0, "height": 0, "fps": 0 },   // when done, else null
  "error": { "code": "...", "message": "...", "retryable": true }          // when failed, else null
}
```

Limits the Worker must enforce (the frontend only mirrors them): clip up to 600 s, upload up to 2 GB,
per-IP rate limits, https-only public hostnames for `url` sources (block private/loopback/link-local
addresses after DNS resolution and on every redirect). `downloadUrl` must send
`Content-Disposition: attachment` so Android browsers save the file instead of playing it.

## Added in Phase 3 (implementation details the frontend can rely on)

`GET downloadUrl` is `/api/download/:id?exp=..&sig=..` on the Worker's origin. It is valid for 15 minutes, supports
`Range`, and answers `Content-Type: video/mp4` with `Content-Disposition: attachment`. After it expires, read the job again for a new link.

Error codes (HTTP status): `bad_request` 400, `blocked_url` 400, `clip_too_long` 400, `upload_missing` 400, `unsupported_type` 415,
`too_large` 413, `not_found` 404, `upload_used` 409, `not_failed` 409, `not_retryable` 409, `source_gone` 410,
`rate_limited` 429 (with `Retry-After`), `too_many_active` 429, `too_many_attempts` 429, `not_configured` 500, `internal` 500.
Job `error.code` values include `not_video`, `out_of_range`, `source_too_large`, `download_failed`, `blocked_url`, `upload_failed`,
`encode_failed`, `busy`, `processor_unavailable`, `stalled`, `service_misconfigured`; `error.retryable` says whether Retry helps.

`POST /api/jobs/:id/retry` only works on a failed job whose error is retryable (409 otherwise), at most 5 attempts.
Times are rounded to milliseconds. `expiresAt` is 24 h after creation.
