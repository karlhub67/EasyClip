// Limits. The frontend mirrors the clip and upload limits in frontend/js/config.js.
export const LIMITS = {
  maxClipSeconds: 600,
  maxUploadBytes: 2 * 1024 ** 3,
  jobTtlMs: 24 * 3600 * 1000,
  uploadUrlTtlS: 900,          // time to START the upload
  downloadUrlTtlS: 900,
  sourceUrlTtlS: 3600,         // presigned GET handed to the processor
  outputUrlTtlS: 3600,         // presigned PUT handed to the processor
  staleProcessingMs: 15 * 60 * 1000,
  maxAttempts: 5,
  maxUrlLength: 2048,
  maxFilename: 200,
  maxBodyBytes: 8192,
  processorTimeoutMs: 60 * 60 * 1000,
};

// Per-IP fixed windows.
export const RATE = {
  upload:   { limit: 20,  windowS: 3600 },
  createJob:{ limit: 20,  windowS: 3600 },
  retry:    { limit: 10,  windowS: 3600 },
  read:     { limit: 300, windowS: 60 },
  download: { limit: 300, windowS: 3600 },
};
