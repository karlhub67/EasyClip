// Both players expose the same small interface so the clip screen doesn't care which one is active:
//   getTime() seconds, getDuration() seconds or null, seek(s), play(), pause()

let ytApi;
function loadYouTubeApi() {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (!ytApi) {
    ytApi = new Promise((resolve, reject) => {
      const previous = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => { previous?.(); resolve(window.YT); };
      const s = document.createElement("script");
      s.src = "https://www.youtube.com/iframe_api";
      s.async = true;
      s.onerror = () => {
        ytApi = null;
        reject(new Error("Couldn't load the YouTube player. Check your connection or turn off content blockers for this site."));
      };
      document.head.appendChild(s);
    });
  }
  return ytApi;
}

function youTubeErrorMessage(code) {
  switch (code) {
    case 2: return "YouTube says this link isn't valid. Check it and try again.";
    case 5: return "YouTube couldn't play this video in your browser. Try again in a moment.";
    case 100: return "This video was removed or is private.";
    case 101:
    case 150: return "The owner doesn't allow this video to be played here. Open it in the YouTube app to find your times.";
    default: return "YouTube couldn't load this video.";
  }
}

/** Loads the official YouTube player into hostEl. Resolves once it is ready to use. */
export async function createYouTubePlayer(hostEl, videoId, startSeconds, { onError }) {
  const YT = await loadYouTubeApi();
  hostEl.replaceChildren();
  const mount = document.createElement("div");
  hostEl.appendChild(mount);

  return new Promise((resolve, reject) => {
    let ready = false;
    const playerVars = { playsinline: 1, rel: 0 };
    if (startSeconds) playerVars.start = Math.floor(startSeconds);
    if (location.protocol.startsWith("http")) playerVars.origin = location.origin;

    const player = new YT.Player(mount, {
      videoId, width: "100%", height: "100%", playerVars,
      events: {
        onReady: () => { ready = true; resolve(adapter); },
        onError: (e) => {
          const message = youTubeErrorMessage(e.data);
          if (ready) onError?.(message); else reject(new Error(message));
        },
      },
    });
    const adapter = {
      type: "youtube",
      getTime: () => player.getCurrentTime?.() ?? 0,
      getDuration: () => { const d = player.getDuration?.(); return d > 0 ? d : null; },
      seek: (s) => player.seekTo(s, true),
      play: () => player.playVideo(),
      pause: () => player.pauseVideo(),
      destroy: () => { try { player.destroy(); } catch { /* already gone */ } },
    };
  });
}

/** Wraps a normal <video> element (used for uploaded files and direct links). */
export function htmlVideoAdapter(video) {
  return {
    type: "html",
    getTime: () => video.currentTime || 0,
    getDuration: () => (Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null),
    seek: (s) => { video.currentTime = s; },
    play: () => video.play().catch(() => {}),
    pause: () => video.pause(),
  };
}
