const { test } = require('node:test');
const assert = require('node:assert');
const { createMiterdCollector, fetchStations } = require('../src');

const SAMPLE_PAYLOAD = {
  ListaEESSPrecio: [
    {
      IDEESS: '12345',
      Rótulo: 'Repsol',
      Dirección: 'Calle Mayor 1',
      Municipio: 'Madrid',
      Provincia: 'Madrid',
      Latitud: '40,416775',
      'Longitud (WGS84)': '-3,703790',
      Horario: 'L-D: 08:00-22:00',
      'C.P.': '28013',
      'Tipo Venta': 'P',
      Margen: 'M',
      Remisión: 'R',
      'Precio Gasolina 95': '1,559',
      'Precio Gasóleo A': '1,445',
    },
  ],
};

function createFakeClient(payload) {
  return {
    get: async () => ({ status: 200, data: payload }),
  };
}

test('fetchStations returns normalized stations', async () => {
  const stations = await fetchStations({
    httpClient: createFakeClient(SAMPLE_PAYLOAD),
    logger: null,
  });

  assert.equal(stations.length, 1);
  const [station] = stations;
  assert.equal(station.source, 'miterd');
  assert.equal(station.country, 'ES');
  assert.equal(station.sourceStationId, '12345');
  assert.equal(station.name, 'Repsol');
  assert.equal(station.municipality, 'Madrid');
  assert.deepEqual(station.location, {
    type: 'Point',
    coordinates: [-3.70379, 40.416775],
  });
  assert.equal(station.prices['gasolina95'], 1.559);
  assert.equal(station.prices['gasleoa'], 1.445);
  assert.ok(station.lastUpdated instanceof Date);
});

test('createMiterdCollector exposes the collector contract', async () => {
  const collector = createMiterdCollector({ httpClient: createFakeClient(SAMPLE_PAYLOAD) });

  assert.equal(collector.name, 'miterd');
  assert.equal(collector.country, 'ES');
  assert.equal(typeof collector.fetch, 'function');

  const stations = await collector.fetch({});
  assert.equal(stations.length, 1);
});

test('reports progress through the context hook', async () => {
  const collector = createMiterdCollector({ httpClient: createFakeClient(SAMPLE_PAYLOAD) });
  const steps = [];

  const stations = await collector.fetch({
    reportProgress(percent, metadata = {}) {
      steps.push({ percent, metadata });
    },
  });

  assert.equal(stations.length, 1);
  assert.equal(steps[0].percent, 5);
  assert.equal(steps[0].metadata.stage, 'requesting_dataset');
  assert.equal(steps[1].percent, 60);
  assert.equal(steps[steps.length - 1].percent, 100);
  assert.equal(steps[steps.length - 1].metadata.stage, 'completed');
});

test('throws on unexpected payload', async () => {
  await assert.rejects(
    () => fetchStations({ httpClient: createFakeClient({ foo: 1 }), retries: 0 }),
    /Unexpected MITERD response payload/,
  );
});

test('skips stations with missing coordinates instead of failing the batch', async () => {
  const payload = {
    ListaEESSPrecio: [
      { IDEESS: '1', Rótulo: 'X' },
      {
        IDEESS: '2',
        Rótulo: 'Repsol',
        Latitud: '40,416775',
        'Longitud (WGS84)': '-3,703790',
        'Precio Gasolina 95': '1,559',
      },
    ],
  };
  const stations = await fetchStations({ httpClient: createFakeClient(payload) });

  assert.equal(stations.length, 1);
  assert.equal(stations[0].sourceStationId, '2');
});

function httpError(status, headers = {}) {
  const error = new Error(`Request failed with status code ${status}`);
  error.response = { status, headers };
  return error;
}

test('retries transient 503 responses and then succeeds', async () => {
  let calls = 0;
  const httpClient = {
    get: async () => {
      calls += 1;
      if (calls < 3) throw httpError(503);
      return { status: 200, data: SAMPLE_PAYLOAD };
    },
  };

  const stations = await fetchStations({
    httpClient,
    logger: { info() {}, warn() {} },
    retries: 3,
    minRetryDelayMs: 1,
  });

  assert.equal(calls, 3);
  assert.equal(stations.length, 1);
});

test('does not retry non-transient client errors', async () => {
  let calls = 0;
  const httpClient = {
    get: async () => {
      calls += 1;
      throw httpError(404);
    },
  };

  await assert.rejects(
    () =>
      fetchStations({
        httpClient,
        logger: { info() {}, warn() {} },
        retries: 3,
        minRetryDelayMs: 1,
        fallbackUrls: [],
      }),
    /404/,
  );
  assert.equal(calls, 1);
});

test('does not retry an unexpected payload', async () => {
  let calls = 0;
  const httpClient = {
    get: async () => {
      calls += 1;
      return { status: 200, data: { foo: 1 } };
    },
  };

  await assert.rejects(
    () =>
      fetchStations({
        httpClient,
        logger: { info() {}, warn() {} },
        retries: 3,
        minRetryDelayMs: 1,
        fallbackUrls: [],
      }),
    /Unexpected MITERD response payload/,
  );
  assert.equal(calls, 1);
});

test('honors Retry-After and gives up after the configured retries', async () => {
  let calls = 0;
  const warnings = [];
  const httpClient = {
    get: async () => {
      calls += 1;
      throw httpError(503, { 'retry-after': '0' });
    },
  };

  await assert.rejects(
    () =>
      fetchStations({
        httpClient,
        logger: { info() {}, warn: (m) => warnings.push(m) },
        retries: 2,
        minRetryDelayMs: 1,
        fallbackUrls: [],
      }),
    /503/,
  );
  assert.equal(calls, 3);
  assert.equal(warnings.filter((m) => m.startsWith('Retry attempt')).length, 2);
});

test('falls back to the secondary URL when the primary returns 503', async () => {
  const requested = [];
  const httpClient = {
    get: async (url) => {
      requested.push(url);
      if (url === 'https://primary.test/') throw httpError(503);
      return { status: 200, data: SAMPLE_PAYLOAD };
    },
  };

  const stations = await fetchStations({
    httpClient,
    logger: { info() {}, warn() {} },
    url: 'https://primary.test/',
    fallbackUrls: ['https://secondary.test/'],
    retries: 0,
  });

  assert.deepEqual(requested, ['https://primary.test/', 'https://secondary.test/']);
  assert.equal(stations.length, 1);
});

test('uses the configured URL first and skips duplicate fallbacks', async () => {
  const requested = [];
  const httpClient = {
    get: async (url) => {
      requested.push(url);
      throw httpError(503);
    },
  };

  await assert.rejects(
    () =>
      fetchStations({
        httpClient,
        logger: { info() {}, warn() {} },
        url: 'https://a.test/',
        fallbackUrls: ['https://a.test/', 'https://b.test/'],
        retries: 0,
      }),
    /503/,
  );
  assert.deepEqual(requested, ['https://a.test/', 'https://b.test/']);
});
