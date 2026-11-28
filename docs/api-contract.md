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
