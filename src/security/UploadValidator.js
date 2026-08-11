'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const INSPECTION_BYTES = 64 * 1024;
const ZIP_TRAILER_BYTES = 66 * 1024;

const TYPE_DEFINITIONS = Object.freeze({
    png: { mime: 'image/png', extension: '.png', extensions: ['.png'] },
    jpeg: { mime: 'image/jpeg', extension: '.jpg', extensions: ['.jpg', '.jpeg'] },
    gif: { mime: 'image/gif', extension: '.gif', extensions: ['.gif'] },
    webp: { mime: 'image/webp', extension: '.webp', extensions: ['.webp'] },
    pdf: { mime: 'application/pdf', extension: '.pdf', extensions: ['.pdf'] },
    zip: { mime: 'application/zip', extension: '.zip', extensions: ['.zip'] },
    windowsExe: {
        mime: 'application/vnd.microsoft.portable-executable',
        extension: '.exe',
        extensions: ['.exe'],
    },
    msi: { mime: 'application/x-msi', extension: '.msi', extensions: ['.msi'] },
    elf: { mime: 'application/x-elf', extension: '.AppImage', extensions: ['.appimage', '.bin'] },
    deb: { mime: 'application/vnd.debian.binary-package', extension: '.deb', extensions: ['.deb'] },
    gzip: { mime: 'application/gzip', extension: '.tar.gz', extensions: ['.tar.gz'] },
    dmg: { mime: 'application/x-apple-diskimage', extension: '.dmg', extensions: ['.dmg'] },
    signature: { mime: 'application/pgp-signature', extension: '.sig', extensions: ['.sig'] },
});

const MIME_ALIASES = Object.freeze({
    'image/jpg': 'image/jpeg',
    'application/x-zip-compressed': 'application/zip',
    'application/x-msdownload': 'application/vnd.microsoft.portable-executable',
    'application/x-gzip': 'application/gzip',
    'application/x-debian-package': 'application/vnd.debian.binary-package',
    'application/vnd.appimage': 'application/x-elf',
    'application/octet-stream': 'application/octet-stream',
});

const ACTIVE_CONTENT_PATTERN = /<(?:script|svg|iframe|object|embed)\b|<\?php\b|javascript\s*:/i;
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const BIDI_CONTROL_PATTERN = /[\u202a-\u202e\u2066-\u2069]/;

function startsWith(buffer, signature, offset = 0) {
    if (buffer.length < offset + signature.length) return false;
    return signature.every((value, index) => buffer[offset + index] === value);
}

function detectFileType(buffer, trailer = buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) return null;
    if (startsWith(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
    if (startsWith(buffer, [0xff, 0xd8, 0xff])) return 'jpeg';
    if (buffer.subarray(0, 6).toString('ascii') === 'GIF87a' || buffer.subarray(0, 6).toString('ascii') === 'GIF89a') return 'gif';
    if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
    if (buffer.subarray(0, 5).toString('ascii') === '%PDF-') return 'pdf';
    if (startsWith(buffer, [0x50, 0x4b, 0x03, 0x04]) || startsWith(buffer, [0x50, 0x4b, 0x05, 0x06]) || startsWith(buffer, [0x50, 0x4b, 0x07, 0x08])) return 'zip';
    if (startsWith(buffer, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) return 'msi';
    if (startsWith(buffer, [0x4d, 0x5a])) return 'windowsExe';
    if (startsWith(buffer, [0x7f, 0x45, 0x4c, 0x46])) return 'elf';
    if (buffer.subarray(0, 8).toString('ascii') === '!<arch>\n' && buffer.includes(Buffer.from('debian-binary/'))) return 'deb';
    if (startsWith(buffer, [0x1f, 0x8b])) return 'gzip';
    if (Buffer.isBuffer(trailer) && trailer.length >= 512
        && trailer.subarray(trailer.length - 512, trailer.length - 508).toString('ascii') === 'koly') return 'dmg';

    const text = buffer.length <= INSPECTION_BYTES ? buffer.toString('utf8').trim() : '';
    const compactText = text.replace(/\s/g, '');
    if (
        text.startsWith('untrusted comment:')
        || text.startsWith('-----BEGIN PGP SIGNATURE-----')
        || /^[A-Za-z0-9+/_=-]{64,16384}$/.test(compactText)
    ) {
        return 'signature';
    }
    return null;
}

function normalizeMime(value) {
    const normalized = String(value || '').trim().toLowerCase().split(';', 1)[0];
    return MIME_ALIASES[normalized] || normalized;
}

function validateOriginalName(value) {
    if (typeof value !== 'string' || !value.trim() || value.length > 255) {
        throw new Error('Upload filename is invalid');
    }

    const normalized = value.normalize('NFKC');
    if (
        normalized !== path.basename(normalized)
        || /[\\/:]/.test(normalized)
        || /[\u0000-\u001f\u007f]/.test(normalized)
        || BIDI_CONTROL_PATTERN.test(normalized)
        || normalized.includes('..')
        || /[. ]$/.test(normalized)
        || WINDOWS_RESERVED_NAME.test(normalized)
    ) {
        throw new Error('Upload filename is invalid');
    }
    return normalized;
}

function isWithinRoot(root, candidate) {
    return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

function resolveStoragePath(storageRoot, generatedName) {
    if (typeof storageRoot !== 'string' || !path.isAbsolute(storageRoot)) {
        throw new Error('Upload storage root must be an absolute path');
    }
    if (!/^[a-f0-9-]+(?:\.[a-z0-9]+){1,2}$/i.test(generatedName)) {
        throw new Error('Generated upload name is invalid');
    }

    const root = path.resolve(storageRoot);
    const destination = path.resolve(root, generatedName);
    if (!isWithinRoot(root, destination) || destination === root) {
        throw new Error('Upload path escaped storage root');
    }
    return destination;
}

function filenameMatchesType(name, definition) {
    const normalized = name.toLowerCase();
    return definition.extensions.some(extension => normalized.endsWith(extension));
}

function validateDetectedUpload({
    type,
    originalName,
    suppliedMime,
    allowedTypes,
    bytes,
    maxBytes,
    inspectionBuffer,
}) {
    if (!Number.isSafeInteger(bytes) || bytes < 1) throw new Error('Upload is empty');
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new TypeError('A positive upload size limit is required');
    if (bytes > maxBytes) throw new Error(`Upload exceeds the ${maxBytes} byte limit`);

    const safeOriginalName = validateOriginalName(originalName);
    if (!type || !TYPE_DEFINITIONS[type]) throw new Error('Upload content type is not supported');

    const allowed = new Set(Array.isArray(allowedTypes) ? allowedTypes : []);
    if (!allowed.has(type)) throw new Error('Upload content type is not allowed here');

    const definition = TYPE_DEFINITIONS[type];
    const normalizedMime = normalizeMime(suppliedMime);
    const genericMime = normalizedMime === 'application/octet-stream';
    if (normalizedMime && !genericMime && normalizedMime !== definition.mime) {
        throw new Error('Upload MIME type does not match its content');
    }
    if (!filenameMatchesType(safeOriginalName, definition)) {
        throw new Error('Upload filename extension does not match its content');
    }

    const inspectionWindow = inspectionBuffer.subarray(0, Math.min(inspectionBuffer.length, INSPECTION_BYTES)).toString('latin1');
    if (ACTIVE_CONTENT_PATTERN.test(inspectionWindow)) {
        throw new Error('Upload contains active web content');
    }

    return { safeOriginalName, definition };
}

function validatePackageStructure(type, header, trailer, bytes) {
    switch (type) {
    case 'windowsExe': {
        if (bytes < 128 || header.length < 128) throw new Error('Upload package is truncated');
        const peOffset = header.readUInt32LE(0x3c);
        if (peOffset < 0x40 || peOffset + 6 > header.length
            || header.subarray(peOffset, peOffset + 4).toString('latin1') !== 'PE\u0000\u0000') {
            throw new Error('Upload package is malformed');
        }
        const machine = header.readUInt16LE(peOffset + 4);
        if (![0x014c, 0x8664, 0xaa64].includes(machine)) throw new Error('Upload package architecture is unsupported');
        return machine === 0x014c ? 'ia32' : machine === 0xaa64 ? 'arm64' : 'x64';
    }
    case 'msi':
        if (bytes < 512 || header.length < 512) throw new Error('Upload package is truncated');
        if (header.readUInt16LE(0x1c) !== 0xfffe || ![9, 12].includes(header.readUInt16LE(0x1e))) {
            throw new Error('Upload package is malformed');
        }
        return null;
    case 'elf': {
        if (bytes < 64 || header.length < 64) throw new Error('Upload package is truncated');
        if (![1, 2].includes(header[4]) || ![1, 2].includes(header[5]) || header[6] !== 1) {
            throw new Error('Upload package is malformed');
        }
        const machine = header[5] === 1 ? header.readUInt16LE(18) : header.readUInt16BE(18);
        if (![3, 62, 183].includes(machine)) throw new Error('Upload package architecture is unsupported');
        return machine === 3 ? 'ia32' : machine === 183 ? 'arm64' : 'x64';
    }
    case 'deb':
        if (bytes < 68 || !header.includes(Buffer.from('debian-binary/'))) throw new Error('Upload package is truncated');
        return null;
    case 'gzip':
        if (bytes < 18 || header.length < 10 || trailer.length < 8) throw new Error('Upload package is truncated');
        if (header[2] !== 8 || (header[3] & 0xe0) !== 0) throw new Error('Upload package is malformed');
        return null;
    case 'zip':
        if (bytes < 22 || trailer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06])) < 0) {
            throw new Error('Upload package is truncated');
        }
        return null;
    case 'dmg':
        if (bytes < 512 || trailer.length < 512
            || trailer.subarray(trailer.length - 512, trailer.length - 508).toString('ascii') !== 'koly') {
            throw new Error('Upload package is truncated');
        }
        return null;
    case 'signature':
        if (bytes > INSPECTION_BYTES || detectFileType(header, trailer) !== 'signature') {
            throw new Error('Upload signature is malformed');
        }
        return null;
    default:
        return null;
    }
}

function validateUpload({
    buffer,
    originalName,
    suppliedMime,
    allowedTypes,
    maxBytes,
    storageRoot,
    randomUUID = crypto.randomUUID,
}) {
    if (!Buffer.isBuffer(buffer)) throw new TypeError('Upload buffer is required');
    if (buffer.length === 0) throw new Error('Upload is empty');

    const type = detectFileType(buffer);
    const { safeOriginalName, definition } = validateDetectedUpload({
        type,
        originalName,
        suppliedMime,
        allowedTypes,
        bytes: buffer.length,
        maxBytes,
        inspectionBuffer: buffer,
    });
    const generatedName = `${randomUUID()}${definition.extension}`;
    return Object.freeze({
        type,
        mime: definition.mime,
        bytes: buffer.length,
        originalName: safeOriginalName,
        generatedName,
        storagePath: resolveStoragePath(storageRoot, generatedName),
    });
}

async function readWindow(handle, length, position) {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, position);
    return buffer.subarray(0, bytesRead);
}

async function hashFile(filePath) {
    const hash = crypto.createHash('sha256');
    await new Promise((resolve, reject) => {
        const stream = fs.createReadStream(filePath);
        stream.on('data', chunk => hash.update(chunk));
        stream.once('error', reject);
        stream.once('end', resolve);
    });
    return hash.digest('hex');
}

function validateExpectedSha256(expectedSha256, actualSha256) {
    if (expectedSha256 == null || expectedSha256 === '') return;
    const expected = String(expectedSha256).trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error('Expected upload hash is invalid');
    if (!crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(actualSha256, 'hex'))) {
        throw new Error('Upload hash verification failed');
    }
}

async function validateStoredUpload({
    filePath,
    originalName,
    suppliedMime,
    allowedTypes,
    maxBytes,
    storageRoot,
    expectedSha256,
    randomUUID = crypto.randomUUID,
}) {
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) throw new Error('Staged upload path is invalid');
    if (typeof storageRoot !== 'string' || !path.isAbsolute(storageRoot)) throw new Error('Upload storage root must be an absolute path');

    const rootRealPath = await fs.promises.realpath(storageRoot);
    const fileStats = await fs.promises.lstat(filePath);
    if (fileStats.isSymbolicLink() || !fileStats.isFile()) throw new Error('Staged upload is not a regular file');
    if (fileStats.size === 0) throw new Error('Upload is empty');
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new TypeError('A positive upload size limit is required');
    if (fileStats.size > maxBytes) throw new Error(`Upload exceeds the ${maxBytes} byte limit`);

    const fileRealPath = await fs.promises.realpath(filePath);
    if (!isWithinRoot(rootRealPath, fileRealPath) || fileRealPath === rootRealPath) {
        throw new Error('Staged upload escaped storage root');
    }

    const noFollowFlag = fs.constants.O_NOFOLLOW || 0;
    const handle = await fs.promises.open(fileRealPath, fs.constants.O_RDONLY | noFollowFlag);
    let header;
    let trailer;
    try {
        header = await readWindow(handle, Math.min(fileStats.size, INSPECTION_BYTES), 0);
        const trailerLength = Math.min(fileStats.size, ZIP_TRAILER_BYTES);
        trailer = await readWindow(handle, trailerLength, fileStats.size - trailerLength);
    } finally {
        await handle.close();
    }

    const type = detectFileType(header, trailer);
    const { safeOriginalName, definition } = validateDetectedUpload({
        type,
        originalName,
        suppliedMime,
        allowedTypes,
        bytes: fileStats.size,
        maxBytes,
        inspectionBuffer: header,
    });
    const architecture = validatePackageStructure(type, header, trailer, fileStats.size);
    const sha256 = await hashFile(fileRealPath);
    validateExpectedSha256(expectedSha256, sha256);

    const generatedName = `${randomUUID()}${definition.extension}`;
    return Object.freeze({
        type,
        mime: definition.mime,
        bytes: fileStats.size,
        originalName: safeOriginalName,
        generatedName,
        storagePath: resolveStoragePath(storageRoot, generatedName),
        sha256,
        architecture,
    });
}

module.exports = {
    TYPE_DEFINITIONS,
    detectFileType,
    resolveStoragePath,
    validateOriginalName,
    validatePackageStructure,
    validateStoredUpload,
    validateUpload,
};
