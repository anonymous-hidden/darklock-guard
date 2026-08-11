'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const {
    buildUpdateUploadAuditMetadata,
    cleanupStaleStaging,
    createPrivateUpdateStorage,
    prepareUpdateUploadStaging,
    promoteStagedUpdate,
} = require('../src/security/UpdatePackageService');

function peBuffer() {
    const buffer = Buffer.alloc(256);
    buffer.write('MZ', 0, 'ascii');
    buffer.writeUInt32LE(0x80, 0x3c);
    buffer.write('PE\0\0', 0x80, 'latin1');
    buffer.writeUInt16LE(0x8664, 0x84);
    return buffer;
}

function pgpSignature() {
    return Buffer.from('-----BEGIN PGP SIGNATURE-----\nZm9vYmFyYmF6\n-----END PGP SIGNATURE-----\n');
}

describe('admin update package staging', () => {
    let temporaryRoot;
    let stagingRoot;
    let targetRoot;

    beforeEach(async () => {
        temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'darklock-update-package-'));
        stagingRoot = path.join(temporaryRoot, 'private', 'staging');
        targetRoot = path.join(temporaryRoot, 'published');
        await prepareUpdateUploadStaging(stagingRoot);
    });

    afterEach(() => {
        fs.rmSync(temporaryRoot, { recursive: true, force: true });
    });

    async function stageFile({
        name = 'agent.exe',
        mime = 'application/octet-stream',
        buffer = peBuffer(),
        request = {},
        storage = createPrivateUpdateStorage({ stagingRoot }),
        stream = null,
    } = {}) {
        const source = stream || Readable.from(buffer);
        const stored = await new Promise((resolve, reject) => {
            storage._handleFile(request, { originalname: name, mimetype: mime, stream: source }, (error, value) => {
                if (error) reject(error);
                else resolve(value);
            });
        });
        return { ...stored, originalname: name, mimetype: mime };
    }

    async function expectRejectedAndCleaned(fileOptions, promotionOptions = {}, expectedMessage) {
        const request = {};
        const file = await stageFile({ ...fileOptions, request });
        await expect(promoteStagedUpdate({
            files: [file],
            version: '2.1.0',
            app: 'secure-guard',
            stagingRoot,
            targetRoot,
            ...promotionOptions,
        })).rejects.toThrow(expectedMessage);
        expect(fs.existsSync(file.requestRoot)).toBe(false);
    }

    test('uses private random temporary names and non-executable files', async () => {
        const file = await stageFile({ name: 'customer supplied.exe' });
        expect(path.dirname(file.path)).toBe(file.requestRoot);
        expect(file.filename).toMatch(/^[0-9a-f-]{36}\.upload$/i);
        expect(file.path).not.toContain('customer supplied');
        if (process.platform !== 'win32') {
            expect(fs.statSync(file.path).mode & 0o111).toBe(0);
        }
    });

    test('enforces a bounded combined request size and removes stream failures', async () => {
        const limitedStorage = createPrivateUpdateStorage({ stagingRoot, totalMaxBytes: 32 });
        const oversizedRequest = {};
        await expect(stageFile({ request: oversizedRequest, storage: limitedStorage, buffer: peBuffer() }))
            .rejects.toThrow('combined update upload is too large');
        expect(fs.existsSync(path.join(stagingRoot, oversizedRequest.updateUploadRequestId))).toBe(false);

        const failedRequest = {};
        const failedStream = new Readable({
            read() {
                this.push(Buffer.from('MZ'));
                this.destroy(new Error('stream failed'));
            },
        });
        await expect(stageFile({ request: failedRequest, stream: failedStream })).rejects.toThrow('stream failed');
        expect(fs.existsSync(path.join(stagingRoot, failedRequest.updateUploadRequestId))).toBe(false);
    });

    test.each([
        [{ name: 'agent.exe', buffer: Buffer.from('not an executable') }, {}, 'not supported'],
        [{ name: 'agent.zip', buffer: peBuffer() }, {}, 'extension'],
        [{ name: '../agent.exe', buffer: peBuffer() }, {}, 'filename is invalid'],
        [{ name: 'agent.exe', mime: 'application/zip', buffer: peBuffer() }, {}, 'MIME'],
        [{ name: 'agent.exe', buffer: Buffer.from('MZ') }, {}, 'truncated'],
        [{ name: 'agent.exe', buffer: peBuffer() }, { maxBytes: 32 }, 'exceeds'],
    ])('rejects invalid package metadata or bytes and cleans staging', async (fileOptions, promotionOptions, message) => {
        await expectRejectedAndCleaned(fileOptions, promotionOptions, message);
    });

    test('rejects mismatched hashes and unverifiable detached signatures', async () => {
        await expectRejectedAndCleaned(
            { name: 'agent.exe', buffer: peBuffer() },
            { expectedHashes: { 'agent.exe': '0'.repeat(64) } },
            'hash verification failed',
        );
        await expectRejectedAndCleaned(
            { name: 'agent.sig', buffer: pgpSignature(), mime: 'application/pgp-signature' },
            {},
            'cannot be verified',
        );
        await expectRejectedAndCleaned(
            { name: 'agent.sig', buffer: pgpSignature(), mime: 'application/pgp-signature' },
            { signatureVerifier: async () => false },
            'signature verification failed',
        );
    });

    test('rejects a duplicate target without replacing it and removes staging', async () => {
        const request = {};
        const file = await stageFile({ request });
        const existing = path.join(targetRoot, '2.1.0');
        fs.mkdirSync(existing, { recursive: true });
        fs.writeFileSync(path.join(existing, 'existing.txt'), 'preserve');

        await expect(promoteStagedUpdate({
            files: [file],
            version: '2.1.0',
            app: 'secure-guard',
            stagingRoot,
            targetRoot,
        })).rejects.toMatchObject({ code: 'duplicate_target', status: 409 });
        expect(fs.readFileSync(path.join(existing, 'existing.txt'), 'utf8')).toBe('preserve');
        expect(fs.existsSync(file.requestRoot)).toBe(false);
    });

    test('validates every file before atomically promoting the request directory', async () => {
        const request = {};
        const first = await stageFile({ request, name: 'agent.exe', mime: 'application/x-msdownload' });
        const second = await stageFile({ request, name: 'agent-copy.exe' });
        const expectedHashes = {
            'agent.exe': crypto.createHash('sha256').update(peBuffer()).digest('hex'),
            'agent-copy.exe': crypto.createHash('sha256').update(peBuffer()).digest('hex'),
        };

        const result = await promoteStagedUpdate({
            files: [first, second],
            version: '2.1.0',
            app: 'secure-guard',
            platform: 'windows',
            expectedHashes,
            stagingRoot,
            targetRoot,
        });

        expect(result.files).toHaveLength(2);
        expect(result.files.every(file => file.name.endsWith('.exe'))).toBe(true);
        expect(result.files.every(file => /^[0-9a-f-]{36}\.exe$/i.test(file.name))).toBe(true);
        expect(fs.existsSync(first.requestRoot)).toBe(false);
        expect(fs.readdirSync(path.join(targetRoot, '2.1.0')).sort())
            .toEqual(result.files.map(file => file.name).sort());
    });

    test('cleans only bounded stale request directories', async () => {
        const staleId = crypto.randomUUID();
        const freshId = crypto.randomUUID();
        const stalePath = path.join(stagingRoot, staleId);
        const freshPath = path.join(stagingRoot, freshId);
        fs.mkdirSync(stalePath);
        fs.mkdirSync(freshPath);
        const oldTime = new Date(Date.now() - 8 * 60 * 60 * 1000);
        fs.utimesSync(stalePath, oldTime, oldTime);

        const removed = await cleanupStaleStaging({ stagingRoot, maxEntries: 50 });
        expect(removed).toBe(1);
        expect(fs.existsSync(stalePath)).toBe(false);
        expect(fs.existsSync(freshPath)).toBe(true);
    });

    test('builds bounded audit metadata without filenames, paths, or identities', () => {
        const metadata = buildUpdateUploadAuditMetadata({
            outcome: 'accepted',
            reason: 'validated',
            app: 'secure-guard',
            version: '2.1.0',
            files: [{ name: 'private-name.exe', path: 'C:\\private\\file', size: 256, type: 'windowsExe' }],
            email: 'private@example.test',
        });
        const serialized = JSON.stringify(metadata);
        expect(metadata).toEqual({
            outcome: 'accepted',
            reason: 'validated',
            app: 'secure-guard',
            version: '2.1.0',
            file_count: 1,
            total_bytes: 256,
            package_types: ['windowsExe'],
        });
        expect(serialized).not.toContain('private-name');
        expect(serialized).not.toContain('private@example');
        expect(serialized).not.toContain('C:');
    });
});
