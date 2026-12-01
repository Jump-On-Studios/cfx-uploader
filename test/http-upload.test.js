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

const testSession = () => createCfxHttpSessionFromCookies([{ name: 'session', value: 'test' }]);

test('uploads a new version through presigned S3 parts and finalizes with their ETags', async () => {
  const fs = require('node:fs/promises');
  const os = require('node:os');
  const path = require('node:path');
  const zipPath = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'cfx-upload-')), 'test.zip');
  await fs.writeFile(zipPath, Buffer.from('0123456789'));

  const originalFetch = global.fetch;
  const originalLog = console.log;
  const calls = [];
  let detailsCalls = 0;
  try {
    console.log = () => {};
    global.fetch = async (url, init = {}) => {
      const method = init.method || 'GET';
      const target = String(url);
      calls.push({ method, target, body: init.body });
      if (target.startsWith('https://s3.test/')) {
        return new Response('', { status: 200, headers: { ETag: `"etag-${target.slice(-1)}"` } });
      }
      if (target.endsWith('/re-upload')) {
        return new Response(JSON.stringify({ asset_id: 7, version_id: 70 }), { status: 200 });
      }
      if (target.endsWith('/versions/70/upload')) {
        return new Response(JSON.stringify({ parts: [
          { part_number: 1, url: 'https://s3.test/p1', byte_range_start: 0, byte_range_end: 6 },
          { part_number: 2, url: 'https://s3.test/p2', byte_range_start: 6, byte_range_end: 10 },
        ] }), { status: 200 });
      }
      if (target.endsWith('/upload/finalize')) {
        return new Response('{}', { status: 200 });
      }
      detailsCalls += 1;
      const versions = detailsCalls > 1 ? [{ id: 70, version: '2.0.0', state: 'active' }] : [];
      return new Response(JSON.stringify({ id: 7, name: 'jo_test', state: 'active', versions }), { status: 200 });
    };

    await uploadZipVersionHttp(testSession(), {
      asset: { id: 7, name: 'jo_test' },
      assetDetails: null,
      metadata: { version: '2.0.0', fileName: 'test.zip' },
      zipPath,
    });

    const reUpload = JSON.parse(calls.find((call) => call.target.endsWith('/re-upload')).body);
    assert.equal(reUpload.chunk_count, undefined);
    assert.equal(JSON.parse(calls.find((call) => call.target.endsWith('/versions/70/upload')).body).size, 10);
    const puts = calls.filter((call) => call.method === 'PUT');
    assert.deepEqual(puts.map((call) => Buffer.from(call.body).toString()), ['012345', '6789']);
    assert.deepEqual(JSON.parse(calls.find((call) => call.target.endsWith('/upload/finalize')).body), {
      uploaded_parts: [{ part_number: 1, etag: '"etag-1"' }, { part_number: 2, etag: '"etag-2"' }],
    });
  } finally {
    global.fetch = originalFetch;
    console.log = originalLog;
  }
});

test('retries a part after a transient 503', async () => {
  const { uploadPart } = require('../src/cfx/http-upload');
  const originalFetch = global.fetch;
  const originalWarn = console.warn;
  let calls = 0;
  try {
    console.warn = () => {};
    global.fetch = async () => {
      calls += 1;
      return calls < 3 ? new Response('busy', { status: 503 }) : new Response('', { status: 200, headers: { ETag: '"ok"' } });
    };

    const result = await uploadPart({ part_number: 1, url: 'https://s3.test/p1' }, Buffer.from('x'), { retryDelaysMs: [0, 0, 0] });
    assert.deepEqual(result, { part_number: 1, etag: '"ok"' });
    assert.equal(calls, 3);
  } finally {
    global.fetch = originalFetch;
    console.warn = originalWarn;
  }
});

test('does not retry a part rejected with a client error', async () => {
  const { uploadPart } = require('../src/cfx/http-upload');
  const originalFetch = global.fetch;
  let calls = 0;
  try {
    global.fetch = async () => {
      calls += 1;
      return new Response('SignatureDoesNotMatch', { status: 403 });
    };

    await assert.rejects(uploadPart({ part_number: 1, url: 'https://s3.test/p1' }, Buffer.from('x'), { retryDelaysMs: [0, 0] }), /\(403\)/);
    assert.equal(calls, 1);
  } finally {
    global.fetch = originalFetch;
  }
});
