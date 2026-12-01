const assert = require('node:assert/strict');
const test = require('node:test');

const { createCfxHttpSessionFromCookies } = require('../src/cfx/http-session');
const { VERSION_EXISTS_ERROR_CODE, uploadZipVersionHttp } = require('../src/cfx/http-upload');

test('refuses to upload a version that already exists, without sending anything', async () => {
  const originalFetch = global.fetch;
  const requests = [];
  try {
    global.fetch = async (url, init = {}) => {
      requests.push(init.method || 'GET');
      return new Response(JSON.stringify({
        id: 944842,
        name: 'jo_chest',
        state: 'created',
        versions: [{ id: 1436406, version: '1.1.2', state: 'created' }],
      }), { status: 200 });
    };

    await assert.rejects(
      uploadZipVersionHttp(createCfxHttpSessionFromCookies([{ name: 'session', value: 'test' }]), {
        asset: { id: 944842, name: 'jo_chest' },
        assetDetails: null,
        metadata: { version: '1.1.2' },
        zipPath: 'missing.zip',
      }),
      (error) => {
        assert.equal(error.code, VERSION_EXISTS_ERROR_CODE);
        assert.equal(error.assetId, 944842);
        assert.equal(error.versionId, 1436406);
        assert.equal(error.version, '1.1.2');
        assert.equal(error.versionState, 'created');
        assert.match(error.message, /Version already exists on asset "jo_chest" \(944842\): 1\.1\.2/);
        return true;
      },
    );
    assert.deepEqual(requests, ['GET']);
  } finally {
    global.fetch = originalFetch;
  }
});

test('retries a chunk after a transient 503 and rebuilds the body', async () => {
  const { uploadChunk } = require('../src/cfx/http-upload');
  const originalFetch = global.fetch;
  const originalWarn = console.warn;
  const bodies = [];
  try {
    console.warn = () => {};
    global.fetch = async (url, init = {}) => {
      bodies.push(await new Response(init.body).text());
      if (bodies.length < 3) {
        return new Response('<H1>Internal Server Error - Write</H1>', { status: 503 });
      }
      return new Response('{"ok":true}', { status: 200 });
    };

    const result = await uploadChunk(createCfxHttpSessionFromCookies([{ name: 'session', value: 'test' }]), 1, 2, 0, Buffer.from('chunk-data'), () => {}, { retryDelaysMs: [0, 0, 0] });

    assert.deepEqual(result, { ok: true });
    assert.equal(bodies.length, 3);
    for (const body of bodies) {
      assert.match(body, /chunk-data/);
    }
  } finally {
    global.fetch = originalFetch;
    console.warn = originalWarn;
  }
});

test('does not retry a chunk rejected with a client error', async () => {
  const { uploadChunk } = require('../src/cfx/http-upload');
  const originalFetch = global.fetch;
  let calls = 0;
  try {
    global.fetch = async () => {
      calls += 1;
      return new Response('bad chunk', { status: 400 });
    };

    await assert.rejects(uploadChunk(createCfxHttpSessionFromCookies([{ name: 'session', value: 'test' }]), 1, 2, 0, Buffer.from('x'), null, { retryDelaysMs: [0, 0] }), /\(400\)/);
    assert.equal(calls, 1);
  } finally {
    global.fetch = originalFetch;
  }
});

test('gives up after the last retry', async () => {
  const { uploadChunk } = require('../src/cfx/http-upload');
  const originalFetch = global.fetch;
  const originalWarn = console.warn;
  let calls = 0;
  try {
    console.warn = () => {};
    global.fetch = async () => {
      calls += 1;
      return new Response('down', { status: 503 });
    };

    await assert.rejects(uploadChunk(createCfxHttpSessionFromCookies([{ name: 'session', value: 'test' }]), 1, 2, 0, Buffer.from('x'), null, { retryDelaysMs: [0, 0] }), /\(503\)/);
    assert.equal(calls, 3);
  } finally {
    global.fetch = originalFetch;
    console.warn = originalWarn;
  }
});
