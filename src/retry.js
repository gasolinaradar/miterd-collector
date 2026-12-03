const RETRYABLE_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
const MAX_RETRY_AFTER_MS = 120000;

function getStatus(error) {
  return error?.response?.status ?? null;
}

function isRetryable(error) {
  if (error?.retryable === false) return false;
  const status = getStatus(error);
  if (status === null) return true;
  return RETRYABLE_STATUSES.has(status);
}

function parseRetryAfterMs(error) {
  const header = error?.response?.headers?.['retry-after'];
  if (header === undefined || header === null) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
  }
  const date = Date.parse(header);
  if (Number.isNaN(date)) return null;
  return Math.min(Math.max(date - Date.now(), 0), MAX_RETRY_AFTER_MS);
}

async function retry(fn, options = {}) {
  const {
    retries = 3,
    factor = 2,
    minTimeoutMs = 500,
    maxTimeoutMs = 30000,
    logger = console,
  } = options;

  let delay = minTimeoutMs;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      if (attempt === retries || !isRetryable(error)) {
        throw error;
      }

      const nextAttempt = attempt + 1;
      const message = error instanceof Error ? error.message : String(error);
      const wait = Math.max(delay, parseRetryAfterMs(error) ?? 0);
      logger.warn(`Retry attempt ${nextAttempt} in ${wait}ms after failure: ${message}`);
      await new Promise((resolve) => setTimeout(resolve, wait));
      delay = Math.min(delay * factor, maxTimeoutMs);
    }
  }
}

module.exports = {
  retry,
};
