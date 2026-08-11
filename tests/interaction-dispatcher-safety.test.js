'use strict';

const fs = require('fs');
const path = require('path');

const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'bot.js'), 'utf8');

describe('live interaction dispatcher safety', () => {
    test('routes setup guide separately from setup-wizard session controls', () => {
        expect(source).toContain(
            "interaction.customId.startsWith('setup_') && interaction.customId !== 'setup_guide'"
        );
        expect(source).toContain("case 'setup_guide':");
    });

    test('does not advertise stale setup commands or the retired product name', () => {
        const start = source.indexOf("case 'setup_guide':");
        const end = source.indexOf("case 'check_status':", start);
        const guide = source.slice(start, end);

        expect(guide).toContain('/setup start');
        expect(guide).toContain('/setup logging');
        expect(guide).toContain('/security audit summary');
        expect(guide).not.toContain('/setup quick');
        expect(guide).not.toContain('/setup logs');
        expect(guide).not.toContain('GuardianBot');
    });

    test('acknowledges dispatcher failures and inactive controls safely', () => {
        expect(source).not.toContain('Unknown button interaction.');
        expect(source).toContain("}, `button_${interaction.customId}_error`);");
        expect(source).toContain("}, `legacy_button_${customId}_error`);");
        expect(source).toContain("}, 'inactive_button');");
        expect(source).toContain('No changes were made.');
    });

    test('missing ticket, setup, settings, and leaderboard services return useful errors', () => {
        expect(source).toContain('This ticket action is temporarily unavailable. No changes were made.');
        expect(source).toContain('The setup session is unavailable. Run `/setup start` to begin again.');
        expect(source).toContain('This settings control is no longer active. Open a fresh settings panel.');
        expect(source).toContain('This leaderboard control is no longer available. Run `/leaderboard` to refresh it.');
    });
});
