'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

test('moderation settings only saves the selected log-channel option', () => {
    const source = fs.readFileSync(path.join(__dirname, '../src/dashboard/views/setup-moderation.html'), 'utf8');
    assert.match(source, /mod_log_channel:\s*document\.getElementById\('modLogChannel'\)\.selectedOptions\[0\]\?\.value \|\| ''/);
});

test('generic settings safely clears stale optional moderation log channels', () => {
    const source = fs.readFileSync(path.join(__dirname, '../src/dashboard/dashboard.js'), 'utf8');

    assert.match(source, /const modLogChannelId = String\(validUpdates\.mod_log_channel \|\| ''\)\.trim\(\);/);
    assert.match(source, /delete validUpdates\.mod_log_channel;/);
    assert.match(source, /if \(clearStaleModLogChannel\) \{\s*validUpdates\.mod_log_channel = null;/);
    assert.match(source, /if \(key === 'mod_log_channel'\) \{\s*updates\.mod_log_channel = null;/);
    assert.match(source, /config\.mod_log_channel = '';/);
});
