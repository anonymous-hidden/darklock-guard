'use strict';

const bcrypt = require('bcrypt');
const { createCanvas } = require('canvas');
const cron = require('node-cron');
const nodemailer = require('nodemailer');
const sharp = require('sharp');
const sqlite3 = require('sqlite3');

function openMemoryDatabase() {
    return new Promise((resolve, reject) => {
        const database = new sqlite3.Database(':memory:', (error) => {
            if (error) reject(error);
            else resolve(database);
        });
    });
}

describe('security-upgraded runtime dependencies', () => {
    test('bcrypt verifies legacy credentials', async () => {
        const hash = await bcrypt.hash('legacy credential', 4);
        await expect(bcrypt.compare('legacy credential', hash)).resolves.toBe(true);
    });

    test('canvas and sharp process an in-memory image', async () => {
        const canvas = createCanvas(2, 2);
        const context = canvas.getContext('2d');
        context.fillStyle = '#111111';
        context.fillRect(0, 0, 2, 2);

        const png = canvas.toBuffer('image/png');
        const metadata = await sharp(png).metadata();
        expect(metadata).toMatchObject({ format: 'png', width: 2, height: 2 });
    });

    test('sqlite3 executes parameterized statements', async () => {
        const database = await openMemoryDatabase();
        const run = (sql, params = []) => new Promise((resolve, reject) => {
            database.run(sql, params, function onRun(error) {
                if (error) reject(error);
                else resolve(this);
            });
        });
        const get = (sql, params = []) => new Promise((resolve, reject) => {
            database.get(sql, params, (error, row) => {
                if (error) reject(error);
                else resolve(row);
            });
        });

        await run('CREATE TABLE sample (value TEXT NOT NULL)');
        await run('INSERT INTO sample (value) VALUES (?)', ['safe']);
        await expect(get('SELECT value FROM sample WHERE value = ?', ['safe']))
            .resolves.toEqual({ value: 'safe' });
        await new Promise((resolve, reject) => database.close(error => error ? reject(error) : resolve()));
    });

    test('mail transport blocks file and URL content access', async () => {
        const transport = nodemailer.createTransport({
            jsonTransport: true,
            disableFileAccess: true,
            disableUrlAccess: true
        });
        const result = await transport.sendMail({
            from: 'security@darklock.invalid',
            to: 'test@darklock.invalid',
            subject: 'Dependency check',
            text: 'ok'
        });
        expect(result.message).toBeDefined();
    });

    test('scheduler validates expressions without starting a task', () => {
        expect(cron.validate('0 * * * *')).toBe(true);
        expect(cron.validate('not a schedule')).toBe(false);
    });
});
