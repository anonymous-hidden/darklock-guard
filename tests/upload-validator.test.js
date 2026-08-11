'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const {
    detectFileType,
    resolveStoragePath,
    validateOriginalName,
    validateStoredUpload,
    validateUpload,
} = require('../src/security/UploadValidator');

const ROOT = path.resolve('private-upload-test-root');
const UUID = '123e4567-e89b-12d3-a456-426614174000';

function pngBuffer(extra = Buffer.alloc(0)) {
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), extra]);
}

function peBuffer() {
    const buffer = Buffer.alloc(256);
    buffer.write('MZ', 0, 'ascii');
    buffer.writeUInt32LE(0x80, 0x3c);
    buffer.write('PE\0\0', 0x80, 'latin1');
    buffer.writeUInt16LE(0x8664, 0x84);
    return buffer;
}

function msiBuffer() {
    const buffer = Buffer.alloc(512);
    Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(buffer);
    buffer.writeUInt16LE(0xfffe, 0x1c);
    buffer.writeUInt16LE(9, 0x1e);
    return buffer;
}

function elfBuffer() {
    const buffer = Buffer.alloc(64);
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]).copy(buffer);
    buffer.writeUInt16LE(62, 18);
    return buffer;
}

function debBuffer() {
    const buffer = Buffer.alloc(96, 0x20);
    buffer.write('!<arch>\n', 0, 'ascii');
    buffer.write('debian-binary/', 8, 'ascii');
    return buffer;
}

function zipBuffer() {
    const buffer = Buffer.alloc(22);
    Buffer.from([0x50, 0x4b, 0x05, 0x06]).copy(buffer);
    return buffer;
}

function dmgBuffer() {
    const buffer = Buffer.alloc(1024);
    buffer.write('koly', buffer.length - 512, 'ascii');
    return buffer;
}

describe('UploadValidator', () => {
    test('detects supported content from bytes', () => {
        expect(detectFileType(pngBuffer())).toBe('png');
        expect(detectFileType(Buffer.from('GIF89a', 'ascii'))).toBe('gif');
        expect(detectFileType(Buffer.from('%PDF-1.7', 'ascii'))).toBe('pdf');
        expect(detectFileType(Buffer.from([0x4d, 0x5a, 0, 0]))).toBe('windowsExe');
        expect(detectFileType(msiBuffer())).toBe('msi');
        expect(detectFileType(elfBuffer())).toBe('elf');
        expect(detectFileType(debBuffer())).toBe('deb');
        expect(detectFileType(zlib.gzipSync('release'))).toBe('gzip');
        expect(detectFileType(dmgBuffer())).toBe('dmg');
        expect(detectFileType(Buffer.from('-----BEGIN PGP SIGNATURE-----\nZm9v\n-----END PGP SIGNATURE-----'))).toBe('signature');
        expect(detectFileType(Buffer.from('plain text'))).toBeNull();
    });

    test('accepts an allowed image and generates its storage name', () => {
        const result = validateUpload({
            buffer: pngBuffer(Buffer.alloc(32)),
            originalName: 'banner.png',
            suppliedMime: 'image/png',
            allowedTypes: ['png', 'jpeg', 'gif', 'webp'],
            maxBytes: 1024,
            storageRoot: ROOT,
            randomUUID: () => UUID,
        });

        expect(result.type).toBe('png');
        expect(result.generatedName).toBe(`${UUID}.png`);
        expect(result.storagePath).toBe(path.join(ROOT, `${UUID}.png`));
    });

    test('rejects oversize, mismatched, and disallowed uploads', () => {
        const base = {
            buffer: pngBuffer(Buffer.alloc(32)),
            originalName: 'banner.png',
            suppliedMime: 'image/png',
            allowedTypes: ['png'],
            maxBytes: 1024,
            storageRoot: ROOT,
        };
        expect(() => validateUpload({ ...base, maxBytes: 4 })).toThrow('exceeds');
        expect(() => validateUpload({ ...base, suppliedMime: 'image/gif' })).toThrow('MIME');
        expect(() => validateUpload({ ...base, originalName: 'banner.gif' })).toThrow('extension');
        expect(() => validateUpload({ ...base, allowedTypes: ['jpeg'] })).toThrow('not allowed');
    });

    test('rejects traversal filenames and generated paths', () => {
        expect(() => validateOriginalName('../payload.png')).toThrow('invalid');
        expect(() => validateOriginalName('folder/payload.png')).toThrow('invalid');
        expect(() => validateOriginalName('CON.png')).toThrow('invalid');
        expect(() => validateOriginalName('safe\u202epng.exe')).toThrow('invalid');
        expect(() => validateOriginalName('folder\uff0fpayload.png')).toThrow('invalid');
        expect(() => resolveStoragePath(ROOT, '../payload.png')).toThrow('invalid');
        expect(() => resolveStoragePath('relative', `${UUID}.png`)).toThrow('absolute');
    });

    test('rejects active web content hidden in a supported file', () => {
        const buffer = pngBuffer(Buffer.from('<script>alert(1)</script>', 'ascii'));
        expect(() => validateUpload({
            buffer,
            originalName: 'banner.png',
            suppliedMime: 'image/png',
            allowedTypes: ['png'],
            maxBytes: 1024,
            storageRoot: ROOT,
        })).toThrow('active web content');
    });

    describe('staged package validation', () => {
        let temporaryRoot;

        beforeEach(() => {
            temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'darklock-upload-validator-'));
        });

        afterEach(() => {
            fs.rmSync(temporaryRoot, { recursive: true, force: true });
        });

        async function validateFile(name, buffer, overrides = {}) {
            const filePath = path.join(temporaryRoot, 'staged.upload');
            fs.writeFileSync(filePath, buffer, { mode: 0o600 });
            return validateStoredUpload({
                filePath,
                originalName: name,
                suppliedMime: 'application/octet-stream',
                allowedTypes: ['windowsExe', 'msi', 'elf', 'deb', 'gzip', 'dmg', 'zip', 'signature'],
                maxBytes: 1024 * 1024,
                storageRoot: temporaryRoot,
                randomUUID: () => UUID,
                ...overrides,
            });
        }

        test.each([
            ['agent.exe', peBuffer(), 'windowsExe', 'x64'],
            ['agent.msi', msiBuffer(), 'msi', null],
            ['agent.AppImage', elfBuffer(), 'elf', 'x64'],
            ['agent.deb', debBuffer(), 'deb', null],
            ['agent.tar.gz', zlib.gzipSync('release'), 'gzip', null],
            ['agent.dmg', dmgBuffer(), 'dmg', null],
            ['agent.zip', zipBuffer(), 'zip', null],
        ])('validates structured %s packages', async (name, buffer, type, architecture) => {
            const result = await validateFile(name, buffer);
            expect(result).toMatchObject({ type, architecture });
            expect(result.sha256).toBe(crypto.createHash('sha256').update(buffer).digest('hex'));
        });

        test('rejects truncated executables and mismatched expected hashes', async () => {
            await expect(validateFile('agent.exe', Buffer.from('MZ'))).rejects.toThrow('truncated');
            await expect(validateFile('agent.exe', peBuffer(), { expectedSha256: '0'.repeat(64) }))
                .rejects.toThrow('hash verification failed');
        });

        test('rejects symlinked staged files when supported by the host', async () => {
            const targetPath = path.join(temporaryRoot, 'target.upload');
            const linkPath = path.join(temporaryRoot, 'linked.upload');
            fs.writeFileSync(targetPath, peBuffer());
            try {
                fs.symlinkSync(targetPath, linkPath, 'file');
            } catch {
                return;
            }
            await expect(validateStoredUpload({
                filePath: linkPath,
                originalName: 'agent.exe',
                suppliedMime: 'application/octet-stream',
                allowedTypes: ['windowsExe'],
                maxBytes: 1024,
                storageRoot: temporaryRoot,
            })).rejects.toThrow('regular file');
        });
    });
});
