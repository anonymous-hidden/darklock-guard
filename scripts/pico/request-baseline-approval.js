#!/usr/bin/env node
'use strict';

const { getHardwareSecurityHub } = require('../../darklock/services/HardwareSecurityHubService');
const { writeBaselineApprovalCredential } = require('../../file-protection/agent/rfid-challenge-store');

async function main() {
    const hub = getHardwareSecurityHub();
    await hub.start();

    const challenge = await hub.createChallenge({
        purpose: 'baseline-generation',
        adminUserId: null,
        metadata: {
            source: 'script:request-baseline-approval'
        }
    });
    writeBaselineApprovalCredential({
        challengeId: challenge.id,
        challengeToken: challenge.challengeToken,
        expiresAt: challenge.expiresAt,
    });

    console.log('RFID baseline challenge created.');
    console.log(`Challenge ID: ${challenge.id}`);
    console.log(`Expires At: ${challenge.expiresAt}`);
    console.log('Scan a registered card allowed for baseline-generation.');

    process.exit(0);
}

main().catch((err) => {
    console.error('Failed to request baseline approval:', err.message || err);
    process.exit(1);
});
