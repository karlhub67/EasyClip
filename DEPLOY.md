> No card? Use FREE-DEPLOY.md instead of this file.

# Deploy EasyClip (Phase 4)

Why "backend not working" right now: `frontend/js/config.js` has `API_BASE: null`, so the site is
intentionally disconnected. Nothing is deployed behind it yet. Do the steps below in order.

Easiest way from a phone or PC: **Google Cloud Shell** (a terminal in your browser, https://shell.cloud.google.com).
Clone your repo there: `git clone https://github.com/karlhub67/EasyClip && cd EasyClip`
(push this merged version first so `worker/` and `processor/` are in the repo).

You need: a Google Cloud project with billing on (Cloud Run has a free tier), and a Cloudflare account.
Make 2 random secrets (32+ chars each), keep them in a note:
`openssl rand -hex 32`  -> SIGNING_SECRET
`openssl rand -hex 32`  -> PROCESSOR_SECRET

## 1. Processor on Cloud Run (FFmpeg)
```
cd processor
gcloud run deploy clipforge-processor --source . --region us-central1 \
  --memory 4Gi --cpu 2 --concurrency 1 --timeout 3600 --min-instances 0 \
  --allow-unauthenticated --set-env-vars PROCESSOR_SECRET=<PROCESSOR_SECRET>
```
Say yes to enabling APIs. Copy the printed **Service URL** (https://clipforge-processor-xxxx.run.app).
Check: open `<URL>/healthz` -> should say OK.

## 2. Cloudflare: R2 bucket, D1 database
In the Cloudflare dashboard:
1. **R2 -> Create bucket** named `clipforge-files`.
2. **R2 -> Manage API tokens -> Create token**, permission *Object Read & Write*, only that bucket.
   Save **Access Key ID** and **Secret Access Key**. Note your **Account ID** (R2 overview page).
3. Create an **API token** for deploying (My Profile -> API Tokens -> template "Edit Cloudflare Workers", add D1 + R2 edit).

In Cloud Shell:
```
export CLOUDFLARE_API_TOKEN=<deploy token>
export CLOUDFLARE_ACCOUNT_ID=<account id>
cd worker
npx wrangler d1 create clipforge          # copy the database_id it prints
```

## 3. Fill `worker/wrangler.toml`
- `database_id = "<id from above>"`
- `R2_ACCOUNT_ID = "<account id>"`
- `PROCESSOR_URL = "<Cloud Run Service URL>"`
- `ALLOWED_ORIGIN = "https://<your-site>.pages.dev"` (no trailing slash; you get this in step 5, you can redeploy after)

## 4. Create tables, set secrets, deploy the Worker
```
npx wrangler d1 execute clipforge --remote --file=schema.sql
npx wrangler secret put SIGNING_SECRET
npx wrangler secret put PROCESSOR_SECRET        # same value as Cloud Run
npx wrangler secret put R2_ACCESS_KEY_ID
npx wrangler secret put R2_SECRET_ACCESS_KEY
npx wrangler deploy
```
It prints `https://clipforge-api.<you>.workers.dev`. Test: open `<that>/api/health` -> `{"ok":true}`.

## 5. R2 CORS (needed for file uploads from the browser)
Edit `deploy/r2-cors.json`: put your Pages address in AllowedOrigins. Then in the dashboard:
R2 -> clipforge-files -> Settings -> CORS policy -> paste the JSON.

## 6. Connect the frontend
- `frontend/js/config.js`: `API_BASE: "https://clipforge-api.<you>.workers.dev"`
- Commit and push; Cloudflare Pages redeploys (output dir `frontend`, no build command).
- `_headers` already allows `*.workers.dev` and `*.r2.cloudflarestorage.com`.
- Make sure `ALLOWED_ORIGIN` in wrangler.toml matches the Pages address exactly, then `npx wrangler deploy` again.

## 7. Test
1. Upload a short video file, set start/end, Create clip.
2. Then try a direct link (a URL that ends in .mp4 and opens the video file itself).

## About "I can't download the link video"
- **YouTube links**: by design these are preview only. The app can't clip them. Use a file you own, or a direct file link you're allowed to use.
- **Direct links**: must be `https`, port 443, public, and point to the actual video file (not a web page).
  Pages like Facebook, Drive "view" pages, or streaming sites return HTML, and FFmpeg refuses them.
- Before deploy, every attempt fails with "server not connected" / "not_configured". That is expected.

## If something fails
- `not_configured` from the API: a Worker secret or var is missing (`npx wrangler tail` shows which).
- CORS error in browser: `ALLOWED_ORIGIN` doesn't match the site address exactly.
- Upload fails with 403: R2 CORS not set, or wrong R2 keys / Account ID.
- Job stuck at "downloading": link isn't a direct video file, or the host blocks cloud servers.
- Job fails fast: check Cloud Run logs (`gcloud run services logs read clipforge-processor --region us-central1`).
- Untested on real services (see worker/README): a Durable Object holding a 1-hour stream. If long clips die, tell me the error.
