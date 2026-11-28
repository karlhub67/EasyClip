# EasyClip (ClipForge)

Mobile-first web app for cutting an exact clip out of a long video, processed in the cloud so your
phone and PC only need a browser.

**Status: Phase 2 of 5 done (frontend). Clips can't be created yet because the backend isn't built.**

| Phase | What | State |
|---|---|---|
| 1 | Architecture | Done |
| 2 | Frontend | Done |
| 3 | Worker API, R2, Cloud Run + FFmpeg | In progress: processor and Worker built and tested locally (steps 1-2); not yet deployed |
| 4 | Deployment (Cloudflare + Google Cloud) | |
| 5 | Verification on the live site | |

## Architecture

```
Phone -> Cloudflare Pages (frontend/)
      -> Cloudflare Worker (worker/)  -> D1 (job state), R2 (uploads, finished clips)
                                      -> Google Cloud Run (processor/): FFmpeg trim + encode
```

- **YouTube** is preview only (official embedded player, ads included). YouTube videos aren't
  downloaded or clipped. Clips come from a file you upload or a direct video link you're authorized to use.
- Output: MP4, H.264 + AAC, up to 1080p and 30 fps, never upscaled. Files are deleted after 24 hours.
- Limits: clips up to 10 minutes, uploads up to 2 GB (`frontend/js/config.js`, mirrored in the Worker later).

## Repo layout

```
frontend/   static site (no build step): index.html, css/, js/, _headers
worker/     Cloudflare Worker API (see worker/README.md)
processor/  Cloud Run FFmpeg service (see processor/README.md)
docs/       api-contract.md
tests/      frontend unit tests (processor/ and worker/ have their own tests)
```

## Frontend

Plain HTML, CSS and ES modules. No framework, no build, no dependencies.

- `js/time.js`: parse, format and validate `MM:SS` / `H:MM:SS`; number-pad entry (type `4155`, get `41:55`).
- `js/source.js`: YouTube link recognition (watch, Shorts, live, embed, youtu.be), direct-link and file checks.
- `js/player.js`: YouTube IFrame player and `<video>` behind one small interface.
- `js/api.js`: the only code that talks to the Worker. `js/jobs.js`: job history in `localStorage` plus polling.
- `js/views/`: the New clip, Clips and single-clip screens. Job ids are kept in the browser, so you can
  refresh or come back later and the clip is still there.
- `js/config.js`: `API_BASE` is `null` until the backend exists. While `null`, the app works up to
  **Create clip**, which stays disabled and says why.

Run locally: `cd frontend && python3 -m http.server 8000`, then open http://localhost:8000.
Unit tests: `npm test` (Node 20+).

Notes:
- The YouTube player and ads need internet access to YouTube. Set start/end uses the player's current
  time, rounded down to the second.
- Android can't preview some formats (for example MKV). You can still type the times and upload.

## Deploy the frontend (Cloudflare Pages)

Pages, Connect to Git, pick this repo. Framework preset: None. Build command: empty.
Build output directory: `frontend`. After Phase 3, set `API_BASE` in `frontend/js/config.js` and add the
Worker address to `connect-src` in `frontend/_headers`.

## Troubleshooting

- "Server not connected yet": expected until Phase 3/4 sets `API_BASE`.
- YouTube won't load: content blockers or a network that blocks `youtube.com`; some videos disable embedding.
- Never commit secrets. `.gitignore` already excludes `.env*`, `.dev.vars` and key files.

## Run all tests
`npm test` from the repo root runs the frontend, processor and Worker tests (Node 22+, FFmpeg installed). 84 tests.
