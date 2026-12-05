# Free deploy, no card

The `free/` folder is a single server (Node + FFmpeg) that does the website, API, upload, clipping and download.
No Cloudflare, no Google Cloud, no database. Tested locally: upload -> clip -> download passes.

First put the repo on GitHub with the `free/` folder inside it (public repo is simplest).

## Option A: Render (free web service, runs 24/7 online)
Render's own page says free Docker web services need no credit card (check at signup).
1. Sign up at https://render.com with GitHub.
2. New + -> **Web Service** -> pick `karlhub67/EasyClip`.
3. Set: **Language: Docker**, **Root Directory: `free`**, Dockerfile path `./Dockerfile`, **Instance type: Free**.
4. Create. Wait for the build, then open the `https://....onrender.com` address it gives you.
5. Test with a short video file, then a direct `.mp4` link.

Limits (from Render's docs and my own reasoning, not yet tested on your account):
- It sleeps after 15 min with no visits (waking takes ~1 min) and restarts erase clips. Download right after it finishes.
- Only 512 MB RAM and a shared CPU: short clips and 720p-1080p sources should work, long/huge ones may fail or be slow. If a job fails with "internal", tell me.
- Render may suspend free services with unusually high outbound traffic. Don't use it for heavy daily use.
- Big (1-2 GB) uploads are untested here; disk space on the free plan is limited and not documented.

## Option B: run it on your own Android phone (Termux), 100% free, no account
1. Install **Termux from F-Droid** (the Play Store version is outdated).
2. In Termux:
```
pkg update -y && pkg install -y nodejs ffmpeg git
git clone https://github.com/karlhub67/EasyClip
cd EasyClip/free
termux-wake-lock
DATA_DIR=$HOME/clipforge-data node src/server.js
```
3. Keep Termux open and open **http://localhost:7860** in Chrome on the same phone.
4. Clips are saved by the browser download. Works for uploaded files and direct links; speed depends on your phone.
Later runs: `cd EasyClip/free && DATA_DIR=$HOME/clipforge-data node src/server.js` (use `git pull` to update).
On a PC it is the same with Node 22 and FFmpeg installed.

## Always true
- YouTube links are preview only. Link sources must be direct https video files.
- Anyone who finds a public URL can use it. Ask me to add a password if you want one.
