'use strict';

const fs = require('fs');
const path = require('path');

function source(relativePath) {
    return fs.readFileSync(path.join(__dirname, '..', relativePath), 'utf8');
}

describe('canonical security enforcement pipeline', () => {
    test.each([
        'src/bot.js',
        'src/core/events/messageCreate.js',
        'src/core/events/guildMemberAdd.js'
    ])('%s does not invoke the legacy SecurityManager enforcer', relativePath => {
        const contents = source(relativePath);
        expect(contents).not.toMatch(/securityManager\.(handleMessage|handleMemberJoin)\s*\(/);
    });

    test('startup does not initialize the legacy manager with independent defaults', () => {
        const contents = source('src/bot.js');
        expect(contents).not.toContain("require('./utils/SecurityManager')");
        expect(contents).not.toMatch(/new\s+SecurityManager\s*\(/);
    });
});
