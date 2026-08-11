'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream');
const {
    validateOriginalName,
    validateStoredUpload,
} = require('./UploadValidator');

const UPDATE_FILE_MAX_BYTES = 500 * 1024 * 1024;
const UPDATE_REQUEST_MAX_BYTES = 1024 * 1024 * 1024;
const UPDATE_MAX_FILES = 10;
const STALE_UPLOAD_AGE_MS = 6 * 60 * 60 * 1000;
const UPDATE_PACKAGE_TYPES = Object.freeze([
    'windowsExe',
    'msi',
    'elf',
    'deb',
    'gzip',
    'dmg',
    'zip',
    'signature',
]);
const VALID_APPS = new Set(['secure-guard', 'secure-channel', 'secure-notes']);
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const REQUEST_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

class UpdatePackageError extends Error {
    constructor(code, message, status = 400, cause) {
        super(message, cause ? { cause } : undefined);
        this.name = 'UpdatePackageError';
        this.code = code;
        this.status = status;
    }
}

function fail(code, message, status, cause) {
    return new UpdatePackageError(code, message, status, cause);
}

function isWithinRoot(root, candidate) {
    return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

function requireAbsoluteRoot(value, label) {
    if (typeof value !== 'string' || !path.isAbsolute(value)) {
        throw fail('invalid_storage_root', `${label} must be an absolute path`, 500);
    }
    return path.resolve(value);
}

function resolveChild(root, child) {
    const normalizedRoot = path.resolve(root);
    const candidate = path.resolve(normalizedRoot, child);
    if (!isWithinRoot(normalizedRoot, candidate) || candidate === normalizedRoot) {
        throw fail('path_escape', 'Upload path escaped its storage root');
    }
    return candidate;
}

async function ensureDirectory(directory, mode) {
    await fs.promises.mkdir(directory, { recursive: true, mode });
    await fs.promises.chmod(directory, mode).catch(() => {});
}

function normalizeVersion(value) {
    const version = typeof value === 'string' ? value.trim() : '';
    if (!VERSION_PATTERN.test(version)) {
        throw fail('invalid_version', 'Version must be semantic (for example, 2.1.0)');
    }
    return version;
}

function normalizeApp(value) {
    const app = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (app === 'ridgeline') {
        throw fail('signed_pipeline_required', 'Ridgeline artifacts must be published by the signed release pipeline', 403);
    }
    if (!VALID_APPS.has(app)) throw fail('invalid_app', 'The update app is not supported');
    return app;
}

function normalizePlatform(value) {
    const platform = String(value || '').trim().toLowerCase();
    if (!platform || platform === 'all' || platform === 'any') return null;
    if (platform === 'windows' || platform === 'win32') return 'win32';
    if (platform === 'macos' || platform === 'darwin') return 'darwin';
    if (platform === 'linux') return 'linux';
    throw fail('invalid_platform', 'The update platform is not supported');
}

function platformForType(type) {
    if (type === 'windowsExe' || type === 'msi') return 'win32';
    if (type === 'elf' || type === 'deb' || type === 'gzip') return 'linux';
    if (type === 'dmg') return 'darwin';
    return null;
}

function parseExpectedHashes(value) {
    if (value == null || value === '') return new Map();
    let parsed = value;
    if (typeof value === 'string') {
        try {
            parsed = JSON.parse(value);
        } catch (error) {
            throw fail('invalid_hash_manifest', 'Upload hash metadata is invalid', 400, error);
        }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw fail('invalid_hash_manifest', 'Upload hash metadata is invalid');
    }

    const entries = Object.entries(parsed);
    if (entries.length > UPDATE_MAX_FILES) throw fail('invalid_hash_manifest', 'Upload hash metadata has too many entries');
    const hashes = new Map();
    for (const [name, hash] of entries) {
        const safeName = validateOriginalName(name);
        const normalizedHash = String(hash || '').trim().toLowerCase();
        if (!/^[a-f0-9]{64}$/.test(normalizedHash)) {
            throw fail('invalid_hash_manifest', 'Upload hash metadata is invalid');
        }
        if (hashes.has(safeName)) throw fail('invalid_hash_manifest', 'Upload hash metadata contains duplicate entries');
        hashes.set(safeName, normalizedHash);
    }
    return hashes;
}

async function cleanupStagedRequest(stagingRoot, requestRoot) {
    const root = requireAbsoluteRoot(stagingRoot, 'Upload staging root');
    if (typeof requestRoot !== 'string' || !path.isAbsolute(requestRoot)) return false;
    const candidate = path.resolve(requestRoot);
    if (!isWithinRoot(root, candidate) || candidate === root || !REQUEST_ID_PATTERN.test(path.basename(candidate))) return false;

    let stats;
    try {
        stats = await fs.promises.lstat(candidate);
    } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw error;
    }
    if (stats.isSymbolicLink()) {
        await fs.promises.unlink(candidate);
        return true;
    }
    if (!stats.isDirectory()) return false;
    await fs.promises.rm(candidate, { recursive: true, force: true });
    return true;
}

async function cleanupStaleStaging({
    stagingRoot,
    maxAgeMs = STALE_UPLOAD_AGE_MS,
    maxEntries = 50,
    now = Date.now(),
}) {
    const root = requireAbsoluteRoot(stagingRoot, 'Upload staging root');
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 500) {
        throw fail('invalid_cleanup_limit', 'Staging cleanup limit is invalid', 500);
    }
    await ensureDirectory(root, 0o700);
    const entries = (await fs.promises.readdir(root, { withFileTypes: true })).slice(0, maxEntries);
    let removed = 0;
    for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink() || !REQUEST_ID_PATTERN.test(entry.name)) continue;
        const candidate = resolveChild(root, entry.name);
        const stats = await fs.promises.lstat(candidate);
        if (now - stats.mtimeMs < maxAgeMs) continue;
        if (await cleanupStagedRequest(root, candidate)) removed += 1;
    }
    return removed;
}

async function prepareUpdateUploadStaging(stagingRoot) {
    const root = requireAbsoluteRoot(stagingRoot, 'Upload staging root');
    await ensureDirectory(root, 0o700);
    await ensureDirectory(resolveChild(root, '.locks'), 0o700);
    await cleanupStaleStaging({ stagingRoot: root });
    return root;
}

function createPrivateUpdateStorage({
    stagingRoot,
    totalMaxBytes = UPDATE_REQUEST_MAX_BYTES,
    randomUUID = crypto.randomUUID,
}) {
    const root = requireAbsoluteRoot(stagingRoot, 'Upload staging root');
    if (!Number.isSafeInteger(totalMaxBytes) || totalMaxBytes < 1) {
        throw fail('invalid_request_limit', 'Upload request limit is invalid', 500);
    }

    return {
        _handleFile(req, file, callback) {
            (async () => {
                await ensureDirectory(root, 0o700);
                const requestId = req.updateUploadRequestId || randomUUID();
                if (!REQUEST_ID_PATTERN.test(requestId)) throw fail('invalid_request_id', 'Upload request identifier is invalid', 500);
                req.updateUploadRequestId = requestId;

                const requestRoot = resolveChild(root, requestId);
                await ensureDirectory(requestRoot, 0o700);
                const temporaryName = `${randomUUID()}.upload`;
                if (!/^[0-9a-f-]{36}\.upload$/i.test(temporaryName)) {
                    throw fail('invalid_temporary_name', 'Upload temporary filename is invalid', 500);
                }
                const temporaryPath = resolveChild(requestRoot, temporaryName);
                const output = fs.createWriteStream(temporaryPath, { flags: 'wx', mode: 0o600 });
                let fileBytes = 0;
                let limitError = null;

                const countBytes = chunk => {
                    fileBytes += chunk.length;
                    req.updateUploadBytes = Number(req.updateUploadBytes || 0) + chunk.length;
                    if (!limitError && req.updateUploadBytes > totalMaxBytes) {
                        limitError = fail('request_too_large', 'The combined update upload is too large', 413);
                        file.stream.destroy(limitError);
                    }
                };
                file.stream.on('data', countBytes);

                pipeline(file.stream, output, async error => {
                    file.stream.off('data', countBytes);
                    const finalError = limitError || error;
                    if (finalError) {
                        await fs.promises.unlink(temporaryPath).catch(() => {});
                        await cleanupStagedRequest(root, requestRoot).catch(() => {});
                        callback(finalError);
                        return;
                    }
                    await fs.promises.chmod(temporaryPath, 0o600).catch(() => {});
                    callback(null, {
                        destination: requestRoot,
                        filename: temporaryName,
                        path: temporaryPath,
                        size: fileBytes,
                        requestRoot,
                    });
                });
            })().catch(async error => {
                if (req.updateUploadRequestId && REQUEST_ID_PATTERN.test(req.updateUploadRequestId)) {
                    const requestRoot = resolveChild(root, req.updateUploadRequestId);
                    await cleanupStagedRequest(root, requestRoot).catch(() => {});
                }
                callback(error);
            });
        },

        _removeFile(req, file, callback) {
            const filePath = file?.path;
            delete file.destination;
            delete file.filename;
            delete file.path;
            delete file.requestRoot;
            if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
                callback(null);
                return;
            }
            fs.promises.unlink(filePath)
                .catch(error => {
                    if (error.code !== 'ENOENT') throw error;
                })
                .then(async () => {
                    const requestRoot = path.dirname(filePath);
                    await fs.promises.rmdir(requestRoot).catch(() => {});
                })
                .then(() => callback(null), callback);
        },
    };
}

async function pathExists(candidate) {
    try {
        await fs.promises.lstat(candidate);
        return true;
    } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw error;
    }
}

function getStagedRequestRoot(files, stagingRoot) {
    const root = requireAbsoluteRoot(stagingRoot, 'Upload staging root');
    const requestRoots = new Set(files.map(file => path.resolve(file.requestRoot || path.dirname(file.path || ''))));
    if (requestRoots.size !== 1) throw fail('mixed_staging_requests', 'Uploaded files do not share one staging request');
    const requestRoot = [...requestRoots][0];
    if (!isWithinRoot(root, requestRoot) || requestRoot === root || !REQUEST_ID_PATTERN.test(path.basename(requestRoot))) {
        throw fail('invalid_staging_request', 'Upload staging request is invalid');
    }
    return requestRoot;
}

async function promoteStagedUpdate({
    files,
    version,
    app,
    platform,
    expectedHashes,
    stagingRoot,
    targetRoot,
    maxBytes = UPDATE_FILE_MAX_BYTES,
    allowedTypes = UPDATE_PACKAGE_TYPES,
    randomUUID = crypto.randomUUID,
    signatureVerifier,
}) {
    if (!Array.isArray(files) || files.length < 1 || files.length > UPDATE_MAX_FILES) {
        throw fail('invalid_file_count', 'Select between 1 and 10 update files');
    }
    const safeVersion = normalizeVersion(version);
    const safeApp = normalizeApp(app);
    const safePlatform = normalizePlatform(platform);
    const hashes = expectedHashes instanceof Map ? expectedHashes : parseExpectedHashes(expectedHashes);
    const stageRoot = requireAbsoluteRoot(stagingRoot, 'Upload staging root');
    const publishRoot = requireAbsoluteRoot(targetRoot, 'Update target root');
    await ensureDirectory(stageRoot, 0o700);
    await ensureDirectory(publishRoot, 0o750);

    const requestRoot = getStagedRequestRoot(files, stageRoot);
    const targetPath = resolveChild(publishRoot, safeVersion);
    const lockRoot = resolveChild(stageRoot, '.locks');
    await ensureDirectory(lockRoot, 0o700);
    const lockName = `${crypto.createHash('sha256').update(safeVersion).digest('hex')}.lock`;
    const lockPath = resolveChild(lockRoot, lockName);
    let lockHandle;
    let ownsLock = false;
    let promoted = false;

    try {
        try {
            lockHandle = await fs.promises.open(lockPath, 'wx', 0o600);
            ownsLock = true;
        } catch (error) {
            if (error.code === 'EEXIST') throw fail('duplicate_target', 'Files already exist for this update version', 409);
            throw error;
        }
        if (await pathExists(targetPath)) throw fail('duplicate_target', 'Files already exist for this update version', 409);

        const seenNames = new Set();
        const validated = [];
        for (const file of files) {
            const originalName = validateOriginalName(file.originalname);
            if (seenNames.has(originalName)) throw fail('duplicate_filename', 'The upload contains duplicate filenames');
            seenNames.add(originalName);

            const filePath = path.resolve(file.path || '');
            if (!isWithinRoot(requestRoot, filePath) || filePath === requestRoot) {
                throw fail('invalid_staged_file', 'A staged update file is outside its request directory');
            }
            let result;
            try {
                result = await validateStoredUpload({
                    filePath,
                    originalName,
                    suppliedMime: file.mimetype,
                    allowedTypes,
                    maxBytes,
                    storageRoot: requestRoot,
                    expectedSha256: hashes.get(originalName),
                    randomUUID,
                });
            } catch (error) {
                throw fail('package_validation_failed', error.message, 400, error);
            }

            const actualPlatform = platformForType(result.type);
            if (safePlatform && actualPlatform && safePlatform !== actualPlatform) {
                throw fail('platform_mismatch', 'Update package type does not match its platform metadata');
            }
            validated.push({ ...result, temporaryPath: filePath, platform: actualPlatform });
        }

        if ([...hashes.keys()].some(name => !seenNames.has(name))) {
            throw fail('hash_manifest_mismatch', 'Upload hash metadata references a missing file');
        }

        const signatureFiles = validated.filter(file => file.type === 'signature');
        if (signatureFiles.length > 0) {
            if (typeof signatureVerifier !== 'function') {
                throw fail('signature_verification_unavailable', 'Detached update signatures cannot be verified for this app');
            }
            const verified = await signatureVerifier({ app: safeApp, version: safeVersion, files: validated });
            if (verified !== true) throw fail('signature_verification_failed', 'Update signature verification failed');
        }

        for (const file of validated) {
            await fs.promises.rename(file.temporaryPath, file.storagePath);
            await fs.promises.chmod(file.storagePath, 0o600).catch(() => {});
        }
        await fs.promises.rename(requestRoot, targetPath);
        promoted = true;

        return Object.freeze({
            app: safeApp,
            version: safeVersion,
            targetPath,
            files: Object.freeze(validated.map(file => Object.freeze({
                name: file.generatedName,
                size: file.bytes,
                type: file.type,
                mime: file.mime,
                sha256: file.sha256,
                architecture: file.architecture,
                platform: file.platform,
            }))),
        });
    } finally {
        if (!promoted) await cleanupStagedRequest(stageRoot, requestRoot).catch(() => {});
        if (lockHandle) await lockHandle.close().catch(() => {});
        if (ownsLock) await fs.promises.unlink(lockPath).catch(() => {});
    }
}

async function removePromotedUpdate(targetRoot, version) {
    const root = requireAbsoluteRoot(targetRoot, 'Update target root');
    const safeVersion = normalizeVersion(version);
    const targetPath = resolveChild(root, safeVersion);
    await fs.promises.rm(targetPath, { recursive: true, force: true });
}

function buildUpdateUploadAuditMetadata({ outcome, reason, app, version, files }) {
    const safeOutcome = outcome === 'accepted' ? 'accepted' : 'rejected';
    const safeReason = /^[a-z0-9_]{1,64}$/i.test(String(reason || '')) ? String(reason).toLowerCase() : null;
    const safeVersion = VERSION_PATTERN.test(String(version || '')) ? String(version) : null;
    const safeApp = VALID_APPS.has(String(app || '')) ? String(app) : null;
    const safeFiles = Array.isArray(files) ? files : [];
    return Object.freeze({
        outcome: safeOutcome,
        reason: safeReason,
        app: safeApp,
        version: safeVersion,
        file_count: Math.min(safeFiles.length, UPDATE_MAX_FILES),
        total_bytes: safeFiles.reduce((sum, file) => sum + (Number.isSafeInteger(file?.size) ? file.size : 0), 0),
        package_types: [...new Set(safeFiles.map(file => file?.type).filter(type => UPDATE_PACKAGE_TYPES.includes(type)))],
    });
}

function publicUploadError(error) {
    const known = error instanceof UpdatePackageError;
    return {
        status: known && Number.isInteger(error.status) ? error.status : 400,
        code: known && /^[a-z0-9_]{1,64}$/.test(error.code) ? error.code : 'upload_rejected',
        message: known ? error.message : 'Update upload was rejected',
    };
}

module.exports = {
    STALE_UPLOAD_AGE_MS,
    UPDATE_FILE_MAX_BYTES,
    UPDATE_MAX_FILES,
    UPDATE_PACKAGE_TYPES,
    UPDATE_REQUEST_MAX_BYTES,
    UpdatePackageError,
    buildUpdateUploadAuditMetadata,
    cleanupStagedRequest,
    cleanupStaleStaging,
    createPrivateUpdateStorage,
    normalizeApp,
    normalizePlatform,
    normalizeVersion,
    parseExpectedHashes,
    prepareUpdateUploadStaging,
    promoteStagedUpdate,
    publicUploadError,
    removePromotedUpdate,
};
