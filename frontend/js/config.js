// Runtime settings. Edit this file when the backend is deployed (Phase 4).
export const CONFIG = {
  // null  = backend not connected: the app works up to "Create clip", which stays disabled.
  // ""    = Worker is routed on the same domain as the site (calls go to /api/...).
  // "https://clipforge-api.<you>.workers.dev" = Worker on its own address (no trailing slash).
  API_BASE: null,

  MAX_CLIP_SECONDS: 600,            // 10 minutes. Must match the Worker's limit.
  MAX_UPLOAD_BYTES: 2 * 1024 ** 3,  // 2 GB. Must match the Worker's limit.
  POLL_MS: 2500,                    // how often an open job screen checks progress
  MAX_SAVED_JOBS: 30,
};
