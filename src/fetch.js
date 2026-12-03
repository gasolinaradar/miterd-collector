const axios = require('axios');
const { normalizeRawStation } = require('./normalize');
const { retry } = require('./retry');

const DEFAULT_MITERD_URL =
  'https://energia.serviciosmin.gob.es/ServiciosRestCarburantes/PreciosCarburantes/EstacionesTerrestres/';
const FALLBACK_MITERD_URLS = [
  'https://sedeaplicaciones.minetur.gob.es/ServiciosRESTCarburantes/PreciosCarburantes/EstacionesTerrestres/',
];
const DEFAULT_TIMEOUT = 15000;
const DEFAULT_RETRIES = 5;
const DEFAULT_MIN_RETRY_MS = 2000;
const DEFAULT_MAX_RETRY_MS = 30000;
const REQUEST_HEADERS = {
  Accept: 'application/json',
  'User-Agent': 'Mozilla/5.0 (compatible; GasolinaRadar/1.0; +https://gasolinaradar.es)',
};

function resolveUrl(urlOption) {
  if (typeof urlOption === 'function') {
    return resolveUrl(urlOption());
  }
  if (typeof urlOption === 'string' && urlOption.trim()) {
    return urlOption.trim();
  }
  return DEFAULT_MITERD_URL;
}

function resolveUrls(options) {
  const primary = resolveUrl(options.url);
  const fallbacks = Array.isArray(options.fallbackUrls) ? options.fallbackUrls : FALLBACK_MITERD_URLS;
  const urls = [primary];
  for (const candidate of fallbacks) {
    const resolved = typeof candidate === 'string' ? candidate.trim() : '';
    if (resolved && !urls.includes(resolved)) urls.push(resolved);
  }
  return urls;
}

function resolveLogger(loggerOption) {
  return loggerOption && typeof loggerOption.info === 'function' ? loggerOption : console;
}

function resolveHttpClient(httpClientOption) {
  return httpClientOption && typeof httpClientOption.get === 'function' ? httpClientOption : axios;
}

async function fetchStations(options = {}, hooks = {}) {
  const logger = resolveLogger(options.logger);
  const httpClient = resolveHttpClient(options.httpClient);
  const urls = resolveUrls(options);
  const timeout = options.timeout ?? DEFAULT_TIMEOUT;
  const retries = options.retries ?? DEFAULT_RETRIES;
  const reportProgress =
    typeof hooks.reportProgress === 'function' ? hooks.reportProgress : () => {};

  reportProgress(5, { stage: 'requesting_dataset' });
  const rawStations = await retry(
    async () => {
      let lastError;
      for (const url of urls) {
        try {
          logger.info('Requesting MITERD station dataset', { url });
          const response = await httpClient.get(url, { timeout, headers: REQUEST_HEADERS });

          if (!response.data || !Array.isArray(response.data?.ListaEESSPrecio)) {
            const error = new Error('Unexpected MITERD response payload');
            error.retryable = false;
            throw error;
          }

          logger.info('Received MITERD station dataset', {
            url,
            status: response.status,
            stationCount: response.data.ListaEESSPrecio?.length ?? 0,
          });

          return response.data.ListaEESSPrecio;
        } catch (error) {
          lastError = error;
          logger.warn(`MITERD request failed for ${url}: ${error.message}`);
        }
      }
      throw lastError;
    },
    {
      retries,
      minTimeoutMs: options.minRetryDelayMs ?? DEFAULT_MIN_RETRY_MS,
      maxTimeoutMs: DEFAULT_MAX_RETRY_MS,
      logger,
    },
  );

  reportProgress(60, { stage: 'normalizing_dataset', stationCount: rawStations.length });
  logger.info(`Fetched ${rawStations.length} stations from MITERD`);
  const normalized = [];
  const skipped = [];
  for (const raw of rawStations) {
    try {
      normalized.push(normalizeRawStation(raw));
    } catch (err) {
      skipped.push({ id: raw.IDEESS, error: err.message });
    }
  }
  if (skipped.length > 0) {
    logger.warn(`Skipped ${skipped.length} MITERD stations with invalid data`, {
      skipped: skipped.slice(0, 5),
    });
  }
  reportProgress(100, { stage: 'completed', stationCount: normalized.length });
  return normalized;
}

module.exports = {
  fetchStations,
  DEFAULT_MITERD_URL,
  FALLBACK_MITERD_URLS,
};
