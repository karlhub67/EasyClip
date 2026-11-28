# Processor (Phase 3, step 1)

Cloud Run container: downloads the source, cuts it with FFmpeg, uploads the clip. No npm dependencies.

## What it does
`POST /process` with `Authorization: Bearer <PROCESSOR_SECRET>` and JSON
`{ sourceUrl, outputUrl, start, end }` (seconds). `sourceUrl` is an authorized direct https link or a
presigned R2 GET URL. `outputUrl` is a presigned R2 PUT URL. The reply is a stream of JSON lines:

```
{"type":"stage","stage":"downloading","progress":0}
{"type":"progress","stage":"encoding","progress":57}      progress is overall, 0-100, never goes backwards
{"type":"result","result":{"sizeBytes":..,"durationSeconds":..,"width":..,"height":..,"fps":..}}
{"type":"error","error":{"code":"..","message":"..","retryable":true}}
{"type":"ping"}                                            heartbeat every 10 s so quiet downloads aren't mistaken for dead jobs
```
Stages: downloading 0-30, encoding 30-90, uploading 90-100. If the caller disconnects, FFmpeg is stopped
and the temp files are deleted. `GET /healthz` returns 200.

## Output
MP4, H.264 (high, yuv420p) + AAC 128k stereo, `+faststart`. Fits inside 1920x1080 (portrait: 1080x1920),
never upscaled, aspect kept, even sizes, fps capped at 30 (lower fps kept). Exact start/end: re-encoded,
not a keyframe copy. No watermark. Clips are max 600 s, source files max 2 GB.

## Security
- `src/ssrf.js` is the only outbound client. https only, port 443 only, no credentials in the URL,
  no `localhost`/`.internal`/`.local` names. Every address the name resolves to must be public (one private
  answer blocks it). The connection is pinned to the checked address. Every redirect is re-checked (max 5).
- Blocked ranges include 10/8, 172.16/12, 192.168/16, 127/8, 169.254/16 (cloud metadata), 100.64/10,
  multicast/reserved, IPv6 loopback/ULA/link-local and IPv4 hidden inside IPv6 (mapped, NAT64, 6to4).
- The endpoint needs the shared secret (constant-time compare). The server refuses to start without
  `PROCESSOR_SECRET` (32+ characters). The secret is only ever an environment variable.
- FFmpeg is started without a shell, may only open plain video containers (mp4, mov, mkv, webm, avi, ts, flv, mpeg, ogg, mxf)
  and only local files, so playlist/script/network formats (HLS, concat, SDP) are refused. Pictures over 8192 px are refused.

## Run the tests
`cd processor && node --test` (Node 20+, FFmpeg and ffprobe installed). 34 tests, real FFmpeg.

## Deploy later (Phase 4)
Cloud Run: concurrency 1, memory 4 GiB (the temp disk is RAM; a 2 GB source plus the clip must fit),
CPU 2, request timeout 3600 s, min instances 0, require authentication OFF (the shared secret protects it).
Environment: `PROCESSOR_SECRET`.
