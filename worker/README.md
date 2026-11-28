# Worker (Phase 3, step 2)

Cloudflare Worker: the public API, D1 job state, R2 storage, rate limits, signed downloads, hourly cleanup.
No npm dependencies (plain ES modules). Contract: `../docs/api-contract.md`.

## How a clip flows
1. `POST /api/uploads` -> row in D1 + a presigned R2 `PUT` URL (valid 15 min to start). The phone sends the file straight to R2.
2. `POST /api/jobs` -> checks limits, checks the upload exists (and is <= 2 GB), claims it (single use), saves the job as `queued`,
   starts the runner (a Durable Object, one per job id).
3. The runner calls the Cloud Run processor (`POST /process`, shared secret) with presigned R2 URLs and the times.
   The processor streams JSON lines back on that same request; the runner writes stage/progress into D1.
   Nothing on the Worker has to be reachable by the processor, so there is no callback endpoint to attack.
4. `GET /api/jobs/:id` returns the job. When done it includes a fresh signed link, `/api/download/:id?exp=..&sig=..`,
   valid 15 minutes, answering with `Content-Disposition: attachment` and Range support.
5. Hourly cron deletes everything older than 24 h (jobs, clips, uploads in R2 and D1).

## Security
- Job and upload ids are 192 random bits. Links are HMAC-signed, expire, and are checked in constant time.
- Link sources: https only, port 443, no credentials, no `localhost`/`.internal`/`.local`, no private/loopback/link-local
  IP literals (also in decimal/hex form). The processor repeats this and also checks DNS answers and every redirect.
- Limits: clip <= 600 s, upload <= 2 GB (checked when the job is created; oversized objects are deleted), JSON bodies <= 8 KB.
- Per-IP fixed windows in D1 (per hour: 20 uploads, 20 jobs, 10 retries, 300 downloads; 300 reads/minute) plus at most
  3 active clips per IP. IPs are stored only as an HMAC hash.
- Secrets are Worker secrets, never files: `SIGNING_SECRET`, `PROCESSOR_SECRET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`.
  `wrangler.toml` holds only non-secret settings.
- CORS allows only `ALLOWED_ORIGIN`. API responses are `no-store`. Link query strings are never returned by the API.
- Known limit: the presigned upload URL does not enforce the declared size by itself (R2 would need a signed
  content-length). The size is checked when the job is created, and unused uploads are deleted after 24 h.

## Failure behaviour
Heartbeats from the processor keep long quiet downloads alive. A job that stops reporting for 15 minutes becomes `failed` / `stalled` (retryable) when read or at the next hourly cleanup.
Retry is allowed up to 5 attempts, only for failed jobs whose error is retryable.

- Known edge: if a stalled job is retried while its old processor run is somehow still alive, two runs could write the same
  clip. The result is still a valid clip (same input, same times); it only wastes some compute.

## Tests
`cd worker && node --test` (Node 22+, FFmpeg for the end-to-end test). D1 is replaced by real SQLite (`node:sqlite`) running
`schema.sql`; R2 by an in-memory bucket. Presigning is checked against AWS's official example signature.

## Not tested yet (needs the real services, Phase 4/5)
Real D1/R2/Durable Object behaviour, the Durable Object staying alive for a long processor stream, R2 CORS for browser
uploads, `wrangler.toml` validity, cron, Cloud Run, and the frontend against the live API.
