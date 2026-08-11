'use strict';

const fs = require('fs');
const path = require('path');

const source = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'dashboard', 'dashboard.js'),
    'utf8'
);

function sourceBlock(startMarker, endMarker, maxLength = 8000) {
    const start = source.indexOf(startMarker);
    if (start < 0) return '';
    const end = source.indexOf(endMarker, start + startMarker.length);
    return source.slice(start, end > start ? end : start + maxLength);
}

describe('server-aware dashboard selectors', () => {
    test('role and channel routes require access to the selected guild', () => {
        expect(source).toContain(
            "this.app.get('/api/guild/:guildId/channels', this._requireGuildAccess({ readOnly: true })"
        );
        expect(source).toContain(
            "this.app.get('/api/guild/:guildId/roles', this._requireGuildAccess({ readOnly: true })"
        );
    });

    test('channel selector exposes permission readiness and disables hidden channels', () => {
        const block = sourceBlock('_channelSelectorData(guild) {', 'async _roleSelectorData');
        expect(block).toContain("permissions?.has('ViewChannel')");
        expect(block).toContain("permissions?.has('SendMessages')");
        expect(block).toContain("permissions?.has('ManageChannels')");
        expect(block).toContain('missingPermissions');
        expect(block).toContain('selectable: botCanView');
    });

    test('role selector reports integration and hierarchy restrictions', () => {
        const block = sourceBlock('async _roleSelectorData(guild, req) {', 'async _validateGuildConfigReferences');
        expect(block).toContain("botMember?.permissions?.has('ManageRoles')");
        expect(block).toContain('role.position < botHighestPosition');
        expect(block).toContain('This role is managed by an integration.');
        expect(block).toContain('Move DarkLock above this role to manage it.');
        expect(block).toContain('actorCanManage');
    });

    test('member search is authenticated, guild-scoped, and bounded', () => {
        const route = sourceBlock(
            "this.app.get('/api/guild/:guildId/members/search'",
            "this.app.post('/api/redeem-access-code'"
        );

        expect(route).toContain('this.authenticateToken.bind(this)');
        expect(route).toContain('this._requireGuildAccess({ readOnly: true })');
        expect(route).toContain('Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 5), 50)');
        expect(route).toContain('guild.members.search({ query: q, limit: fetchLimit })');
        expect(route).toContain('nextCursor');
    });
});
