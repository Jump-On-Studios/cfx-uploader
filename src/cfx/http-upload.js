const fs = require('fs/promises');
const { cfxJson, cfxFetch, isTimeoutError, readResponseBody } = require('./http-session');
const { getAssetDetails } = require('./http-assets');

const DEFAULT_CHANGELOG = 'Automated upload from cfx-uploader.';
const DEFAULT_POLL_TIMEOUT_MS = 120000;
const DEFAULT_POLL_INTERVAL_MS = 3000;
const POLL_REQUEST_TIMEOUT_MS = 15000;
const PART_UPLOAD_TIMEOUT_MS = 5 * 60 * 1000;
const PART_UPLOAD_RETRY_DELAYS_MS = [2000, 5000, 10000, 20000];
const MAX_VERSIONS_ERROR_CODE = 'MAX_VERSIONS_REACHED';
const MAX_VERSIONS_MESSAGE = 'CFX asset has reached the maximum of 5 versions. Enable deleteOldestVersionWhenCapped to delete the oldest version automatically.';
const VERSION_EXISTS_ERROR_CODE = 'CFX_VERSION_EXISTS';
const POLL_TIMEOUT_ERROR_CODE = 'CFX_POLL_TIMEOUT';

function findVersionByValue(assetDetails, version) {
  return (assetDetails.versions || []).find((candidate) => candidate && candidate.version === version);
}

function findVersionById(assetDetails, versionId) {
  return (assetDetails.versions || []).find((candidate) => candidate && candidate.id === versionId);
}

function assertVersionDoesNotExist(assetDetails, version) {
  const existingVersion = findVersionByValue(assetDetails, version);
  if (existingVersion) {
    const error = new Error(`Version already exists on asset "${assetDetails.name}" (${assetDetails.id}): ${version}`);
    // CFX never accepts the same version twice: callers can stop instead of treating this as a failure.
    error.code = VERSION_EXISTS_ERROR_CODE;
    error.assetId = assetDetails.id;
    error.versionId = existingVersion.id;
    error.version = version;
    error.versionState = existingVersion.state;
    throw error;
  }
}

async function createReUpload(session, assetId, metadata, changelog = DEFAULT_CHANGELOG, releaseCandidate = false) {
  const path = `/v1/assets/${assetId}/re-upload`;
  const response = await cfxFetch(session, path, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      name: metadata.portalName,
      original_file_name: metadata.fileName,
      release_candidate: Boolean(releaseCandidate),
      version: metadata.version,
      changelog,
    }),
  });
  const body = await readResponseBody(response);

  if (!response.ok) {
    const error = new Error(`POST ${session.apiOrigin}${path} failed (${response.status}): ${body}`);
    error.status = response.status;
    error.body = body;

    try {
      error.payload = body ? JSON.parse(body) : {};
    } catch {
      error.payload = null;
    }

    throw error;
  }

  let payload;
  try {
    payload = body ? JSON.parse(body) : {};
  } catch {
    throw new Error(`Invalid JSON response from ${session.apiOrigin}${path}: ${body}`);
  }

  if (payload.errors) {
    throw new Error(`CFX re-upload rejected: ${JSON.stringify(payload.errors)}`);
  }

  if (!payload.version_id) {
    throw new Error(`CFX re-upload response missing version_id: ${JSON.stringify(payload)}`);
  }

  return payload;
}

function isMaxVersionsReachedError(error) {
  return (
    error &&
    error.status === 409 &&
    error.payload &&
    error.payload.error_code === MAX_VERSIONS_ERROR_CODE
  );
}

function sortVersionsByCreatedAt(versions) {
  return [...versions].sort((a, b) => {
    const aTime = Date.parse(a.created_at || '');
    const bTime = Date.parse(b.created_at || '');

    if (Number.isNaN(aTime) && Number.isNaN(bTime)) {
      return 0;
    }

    if (Number.isNaN(aTime)) {
      return 1;
    }

    if (Number.isNaN(bTime)) {
      return -1;
    }

    return aTime - bTime;
  });
}

function findOldestVersion(versions) {
  return sortVersionsByCreatedAt(versions)[0] || null;
}

function normalizeDeletedVersion(version) {
  if (!version) {
    return null;
  }

  return {
    id: version.id,
    version: version.version,
    created_at: version.created_at,
    releaseCandidate: Boolean(version.is_release_candidate),
    reason: 'asset-version-cap',
  };
}

function resolveVersionToDeleteForCap(assetDetails, options = {}) {
  const { releaseCandidate = false, maxPrereleaseVersionsToKeep = null } = options;
  const versions = (assetDetails.versions || []).filter((version) => version && version.id);

  if (versions.length === 0) {
    return null;
  }

  if (maxPrereleaseVersionsToKeep === null || maxPrereleaseVersionsToKeep === undefined) {
    return findOldestVersion(versions);
  }

  const prereleaseVersions = versions.filter((version) => Boolean(version.is_release_candidate));
  const stableVersions = versions.filter((version) => !Boolean(version.is_release_candidate));

  if (releaseCandidate) {
    if (prereleaseVersions.length >= maxPrereleaseVersionsToKeep && prereleaseVersions.length > 0) {
      return findOldestVersion(prereleaseVersions);
    }

    return findOldestVersion(stableVersions) || findOldestVersion(prereleaseVersions) || findOldestVersion(versions);
  }

  return findOldestVersion(stableVersions) || findOldestVersion(prereleaseVersions) || findOldestVersion(versions);
}

async function deleteAssetVersion(session, assetId, version) {
  const response = await cfxFetch(session, `/v1/assets/${assetId}/versions/${version.id}`, {
    method: 'DELETE',
  });
  const body = await readResponseBody(response);

  if (!response.ok) {
    throw new Error(`DELETE ${session.apiOrigin}/v1/assets/${assetId}/versions/${version.id} failed (${response.status}): ${body}`);
  }

  return body ? JSON.parse(body) : {};
}

async function waitForDeletedVersion(session, assetId, deletedVersionId, options = {}) {
  const timeoutMs = options.timeoutMs || 30000;
  const intervalMs = options.intervalMs || 1500;
  const startedAt = Date.now();
  let lastAssetDetails = null;

  while (Date.now() - startedAt < timeoutMs) {
    lastAssetDetails = await getAssetDetails(session, assetId);
    const versions = lastAssetDetails.versions || [];
    const deletedStillExists = versions.some((version) => version && version.id === deletedVersionId);

    if (!deletedStillExists || versions.length < 5) {
      return lastAssetDetails;
    }

    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }

  throw new Error(`Timed out waiting for CFX version deletion: ${JSON.stringify(summarizeAssetState(lastAssetDetails || {}, deletedVersionId))}`);
}

async function deleteVersionForCap(session, assetId, options = {}) {
  const cappedAssetDetails = await getAssetDetails(session, assetId);
  const versionToDelete = resolveVersionToDeleteForCap(cappedAssetDetails, options);

  if (!versionToDelete) {
    throw new Error(`CFX asset ${assetId} is capped but no deletable version was found.`);
  }

  const deletedVersion = normalizeDeletedVersion(versionToDelete);
  await deleteAssetVersion(session, assetId, versionToDelete);
  await waitForDeletedVersion(session, assetId, versionToDelete.id);
  console.log(
    `Deleted CFX version before retry: version=${deletedVersion.version}, release_candidate=${deletedVersion.releaseCandidate}, reason=${deletedVersion.reason}`
  );

  return deletedVersion;
}

async function createReUploadWithCapHandling(session, options) {
  const {
    assetId,
    metadata,
    changelog,
    releaseCandidate,
    deleteOldestVersionWhenCapped,
    maxPrereleaseVersionsToKeep,
  } = options;

  try {
    return {
      createPayload: await createReUpload(session, assetId, metadata, changelog, releaseCandidate),
      deletedVersion: null,
    };
  } catch (error) {
    if (!isMaxVersionsReachedError(error)) {
      throw error;
    }

    if (!deleteOldestVersionWhenCapped) {
      throw new Error(MAX_VERSIONS_MESSAGE);
    }

    const deletedVersion = await deleteVersionForCap(session, assetId, {
      releaseCandidate,
      maxPrereleaseVersionsToKeep,
    });

    return {
      createPayload: await createReUpload(session, assetId, metadata, changelog, releaseCandidate),
      deletedVersion,
    };
  }
}

async function cfxPostJson(session, path, payload) {
  const response = await cfxFetch(session, path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await readResponseBody(response);

  if (!response.ok) {
    const error = new Error(`POST ${session.apiOrigin}${path} failed (${response.status}): ${body}`);
    error.status = response.status;
    throw error;
  }

  return body ? JSON.parse(body) : {};
}

/**
 * Ask CFX for presigned S3 multipart URLs covering the whole file.
 * @returns {Promise<{ parts: { part_number: number, url: string, byte_range_start: number, byte_range_end: number }[] }>}
 */
async function beginUpload(session, assetId, versionId, size) {
  const payload = await cfxPostJson(session, `/v1/assets/${assetId}/versions/${versionId}/upload`, { size });

  if (!Array.isArray(payload.parts) || payload.parts.length === 0) {
    throw new Error(`CFX upload response missing parts: ${JSON.stringify(payload)}`);
  }

  return payload;
}

async function finalizeUpload(session, assetId, versionId, uploadedParts) {
  return cfxPostJson(session, `/v1/assets/${assetId}/versions/${versionId}/upload/finalize`, { uploaded_parts: uploadedParts });
}

/**
 * PUT one part to its presigned S3 URL and return the ETag CFX needs to finalize. The URL carries its own auth, so no CFX cookies are sent.
 */
async function uploadPartOnce(part, data) {
  let response;
  try {
    response = await fetch(part.url, {
      method: 'PUT',
      body: data,
      signal: AbortSignal.timeout(PART_UPLOAD_TIMEOUT_MS),
    });
  } catch (error) {
    if (isTimeoutError(error)) {
      const timeoutError = new Error(`Part upload timed out for part_number=${part.part_number}`);
      timeoutError.code = 'ETIMEDOUT';
      timeoutError.name = 'TimeoutError';
      throw timeoutError;
    }
    throw error;
  }

  const body = await readResponseBody(response);

  if (!response.ok) {
    const error = new Error(`Part upload failed for part_number=${part.part_number} (${response.status}): ${body}`);
    error.status = response.status;
    throw error;
  }

  const etag = response.headers.get('etag');
  if (!etag) {
    throw new Error(`Part upload for part_number=${part.part_number} returned no ETag`);
  }

  return { part_number: part.part_number, etag };
}

/**
 * Whether a failed part upload is worth sending again: server errors, rate limits, timeouts and network errors.
 * @param {Error & { status?: number }} error
 */
function isRetryableUploadError(error) {
  if (!error) {
    return false;
  }
  if (typeof error.status === 'number') {
    return error.status >= 500 || error.status === 408 || error.status === 429;
  }
  // fetch() rejects with a TypeError on network failures (reset, DNS, TLS).
  return isTimeoutError(error) || error.name === 'TimeoutError' || error.name === 'TypeError';
}

/**
 * Upload one part, sending it again after transient failures.
 * @param {{ retryDelaysMs?: number[] }} [options]
 */
async function uploadPart(part, data, options = {}) {
  const retryDelaysMs = options.retryDelaysMs || PART_UPLOAD_RETRY_DELAYS_MS;

  for (let attempt = 0; ; attempt += 1) {
    try {
      return await uploadPartOnce(part, data);
    } catch (error) {
      if (attempt >= retryDelaysMs.length || !isRetryableUploadError(error)) {
        throw error;
      }
      const delayMs = retryDelaysMs[attempt];
      const reason = error.status ? `HTTP ${error.status}` : (error.code || error.name || 'error');
      console.warn(`Part upload failed for part_number=${part.part_number} (${reason}), retrying in ${delayMs}ms (attempt ${attempt + 2}/${retryDelaysMs.length + 1})`);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

function summarizeAssetState(assetDetails, versionId) {
  const version = findVersionById(assetDetails, versionId)
    || (assetDetails.versions || [])[0]
    || null;

  return {
    state: assetDetails.state,
    chunk_status: assetDetails.chunk_status,
    latestVersion: version
      ? {
        id: version.id,
        version: version.version,
        state: version.state,
      }
      : null,
  };
}

function isVersionActive(assetDetails, versionId) {
  const version = findVersionById(assetDetails, versionId);
  return assetDetails.state === 'active' && (!version || version.state === 'active');
}

/**
 * Read the current CFX state of one asset version, without waiting.
 * @returns {Promise<{ found: boolean, active: boolean, assetState: string | null, versionState: string | null, version: string | null }>}
 */
async function getVersionStatus(session, assetId, versionId) {
  const assetDetails = await getAssetDetails(session, assetId);
  const version = findVersionById(assetDetails, versionId);

  return {
    found: Boolean(version),
    active: Boolean(version) && isVersionActive(assetDetails, versionId),
    assetState: assetDetails.state || null,
    versionState: version?.state || null,
    version: version?.version || null,
  };
}

async function pollUntilActive(session, assetId, versionId, options = {}) {
  const timeoutMs = options.timeoutMs || DEFAULT_POLL_TIMEOUT_MS;
  const intervalMs = options.intervalMs || DEFAULT_POLL_INTERVAL_MS;
  const startedAt = Date.now();
  let lastAssetDetails = null;

  while (Date.now() - startedAt < timeoutMs) {
    const remainingMs = timeoutMs - (Date.now() - startedAt);
    let requestTimedOut = false;

    try {
      lastAssetDetails = await getAssetDetails(session, assetId, {
        timeoutMs: Math.max(1000, Math.min(POLL_REQUEST_TIMEOUT_MS, remainingMs)),
      });
    } catch (error) {
      // A stalled status request must not hang the upload; retry until the poll deadline.
      if (!isTimeoutError(error)) {
        throw error;
      }
      requestTimedOut = true;
    }

    if (!requestTimedOut && isVersionActive(lastAssetDetails, versionId)) {
      return lastAssetDetails;
    }

    if (typeof options.onPoll === 'function') {
      await options.onPoll({
        ...summarizeAssetState(lastAssetDetails || {}, versionId),
        requestTimedOut,
        elapsedMs: Date.now() - startedAt,
        timeoutMs,
      });
    }

    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }

  const assetState = summarizeAssetState(lastAssetDetails || {}, versionId);
  const error = new Error(`CFX poll timeout waiting for ACTIVE: ${JSON.stringify(assetState)}`);
  // The version is fully uploaded at this point: callers can check it again later with getVersionStatus.
  error.code = POLL_TIMEOUT_ERROR_CODE;
  error.assetId = assetId;
  error.versionId = versionId;
  error.version = assetState.latestVersion?.id === versionId ? assetState.latestVersion.version : null;
  error.assetState = assetState;
  throw error;
}

async function uploadZipVersionHttp(session, options) {
  const {
    asset,
    assetDetails,
    metadata,
    zipPath,
    changelog = DEFAULT_CHANGELOG,
    releaseCandidate = false,
    deleteOldestVersionWhenCapped = false,
    maxPrereleaseVersionsToKeep = null,
    onUploadProgress = null,
    onFinalizeStart = null,
    onFinalizePoll = null,
  } = options;

  const preparedMetadata = {
    ...metadata,
    portalName: asset.name,
  };

  const latestAssetDetails = await getAssetDetails(session, asset.id);
  assertVersionDoesNotExist(latestAssetDetails || assetDetails, preparedMetadata.version);

  const zipBuffer = await fs.readFile(zipPath);

  console.log(`Creating HTTP upload: version=${preparedMetadata.version}, size=${zipBuffer.length}, release_candidate=${Boolean(releaseCandidate)}`);
  const { createPayload, deletedVersion } = await createReUploadWithCapHandling(session, {
    assetId: asset.id,
    metadata: preparedMetadata,
    changelog,
    releaseCandidate,
    deleteOldestVersionWhenCapped,
    maxPrereleaseVersionsToKeep,
  });
  const versionId = createPayload.version_id;

  const totalBytes = zipBuffer.length;
  const { parts } = await beginUpload(session, asset.id, versionId, totalBytes);
  const reportUploadProgress = (partIndex, uploadedBytes) => {
    if (typeof onUploadProgress !== 'function') {
      return;
    }

    Promise.resolve(onUploadProgress({
      chunkIndex: partIndex + 1,
      chunkCount: parts.length,
      uploadedBytes,
      totalBytes,
      percent: totalBytes > 0 ? Math.floor((uploadedBytes / totalBytes) * 100) : 100,
    })).catch(() => {});
  };

  const uploadedParts = [];
  let completedBytes = 0;
  for (const [partIndex, part] of parts.entries()) {
    // byte_range_end is exclusive, as in the portal's File.slice() call.
    const data = zipBuffer.subarray(part.byte_range_start, part.byte_range_end);
    console.log(`Uploading part ${partIndex + 1}/${parts.length} (${data.length} bytes)`);
    uploadedParts.push(await uploadPart(part, data));
    completedBytes += data.length;
    reportUploadProgress(partIndex, completedBytes);
  }

  if (typeof onFinalizeStart === 'function') {
    await onFinalizeStart({ versionId });
  }

  console.log('Finalizing HTTP upload');
  await finalizeUpload(session, asset.id, versionId, uploadedParts);

  console.log('Polling CFX asset until ACTIVE');
  let finalAsset;
  try {
    finalAsset = await pollUntilActive(session, asset.id, versionId, { onPoll: onFinalizePoll });
  } catch (error) {
    if (error.code === POLL_TIMEOUT_ERROR_CODE) {
      error.version = preparedMetadata.version;
    }
    throw error;
  }

  return {
    assetId: asset.id,
    versionId,
    version: preparedMetadata.version,
    releaseCandidate: Boolean(releaseCandidate),
    deletedVersion,
    deletedOldestVersion: deletedVersion,
    finalAsset,
  };
}

module.exports = {
  DEFAULT_CHANGELOG,
  MAX_VERSIONS_ERROR_CODE,
  MAX_VERSIONS_MESSAGE,
  VERSION_EXISTS_ERROR_CODE,
  POLL_TIMEOUT_ERROR_CODE,
  getVersionStatus,
  isRetryableUploadError,
  uploadPart,
  resolveVersionToDeleteForCap,
  uploadZipVersionHttp,
};
