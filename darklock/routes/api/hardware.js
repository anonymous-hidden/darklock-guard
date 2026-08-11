'use strict';

const express = require('express');
const { getHardwareSecurityHub } = require('../../services/HardwareSecurityHubService');
const adminMiddleware = require('../../admin-v4/middleware');

const router = express.Router();
const ownerMutation = [
    adminMiddleware.ownerOnly,
    adminMiddleware.sensitiveActionLimiter,
    adminMiddleware.requireConfirmation,
];
const ALLOWED_PURPOSES = new Set(['admin-login', 'baseline-generation']);
const ALLOWED_LED_STATES = new Set(['ready', 'accepted', 'rejected']);

function invalidInput(message) {
    const error = new Error(message);
    error.code = 'INVALID_INPUT';
    return error;
}

function normalizeLabel(input) {
    const label = String(input || '').trim();
    if (!label || label.length > 80 || /[\u0000-\u001f\u007f]/.test(label)) {
        throw invalidInput('label must be between 1 and 80 printable characters');
    }
    return label;
}

function parsePurposes(input) {
    let purposes = [];
    if (Array.isArray(input)) {
        purposes = input.map((v) => String(v).trim()).filter(Boolean);
    } else if (typeof input === 'string' && input.trim()) {
        purposes = input.split(',').map((v) => v.trim()).filter(Boolean);
    }

    const unique = [...new Set(purposes)];
    if (unique.some((purpose) => !ALLOWED_PURPOSES.has(purpose))) {
        throw invalidInput('allowedPurposes contains an unsupported purpose');
    }
    return unique;
}

router.get('/status', async (req, res) => {
    try {
        const hub = getHardwareSecurityHub();
        const status = await hub.getStatus();

        return res.json({
            success: true,
            enabled: hub.isEnabled(),
            ...status,
        });
    } catch (err) {
        return res.status(500).json({ success: false, error: 'Could not read hardware status' });
    }
});

router.get('/cards', async (req, res) => {
    try {
        const hub = getHardwareSecurityHub();
        const cards = await hub.listCards();
        return res.json({ success: true, cards });
    } catch (err) {
        return res.status(500).json({ success: false, error: 'Could not list registered hardware factors' });
    }
});

router.post('/cards/register-hash', ownerMutation, async (req, res) => {
    try {
        const { label, uidHash, allowedPurposes, enabled } = req.body || {};
        const normalizedHash = String(uidHash || '').trim().toLowerCase();
        if (!/^[a-f0-9]{64}$/.test(normalizedHash)) {
            throw invalidInput('uidHash must be a SHA-256 hex digest');
        }

        const hub = getHardwareSecurityHub();
        const card = await hub.registerCardHash({
            label: normalizeLabel(label),
            uidHash: normalizedHash,
            allowedPurposes: parsePurposes(allowedPurposes),
            enabled: enabled !== false,
        });

        return res.json({ success: true, card });
    } catch (err) {
        if (err.code === 'INVALID_INPUT') return res.status(400).json({ success: false, error: err.message });
        return res.status(500).json({ success: false, error: 'Could not register hardware factor' });
    }
});

router.post('/cards/enroll', ownerMutation, async (req, res) => {
    try {
        const { label, uid, allowedPurposes, enabled } = req.body || {};
        if (process.env.NODE_ENV === 'production') {
            return res.status(410).json({
                success: false,
                error: 'Raw card enrollment is available only from the trusted local CLI.'
            });
        }
        const normalizedUid = String(uid || '').trim().toUpperCase();
        if (!/^[A-F0-9]{4,128}$/.test(normalizedUid)) {
            throw invalidInput('uid must be a hexadecimal card identifier');
        }

        const hub = getHardwareSecurityHub();
        let uidHash;
        try {
            uidHash = await hub.hashUid(normalizedUid);
        } catch (err) {
            return res.status(503).json({ success: false, error: 'Hardware enrollment is unavailable' });
        }

        const card = await hub.registerCardHash({
            label: normalizeLabel(label),
            uidHash,
            allowedPurposes: parsePurposes(allowedPurposes),
            enabled: enabled !== false,
        });

        return res.json({
            success: true,
            warning: 'Raw UID enrollment should only be used in local trusted admin context.',
            card
        });
    } catch (err) {
        if (err.code === 'INVALID_INPUT') return res.status(400).json({ success: false, error: err.message });
        return res.status(500).json({ success: false, error: 'Could not enroll hardware factor' });
    }
});

router.post('/challenge', ownerMutation, async (req, res) => {
    try {
        const { purpose, ttlSeconds } = req.body || {};
        if (purpose !== 'baseline-generation') {
            return res.status(400).json({ success: false, error: 'Unsupported hardware challenge purpose' });
        }

        const hub = getHardwareSecurityHub();
        const challenge = await hub.createChallenge({
            purpose,
            adminUserId: req.admin?.id || null,
            ttlSeconds,
            metadata: {
                source: 'admin-api',
            },
        });

        return res.json({ success: true, challenge });
    } catch (err) {
        return res.status(503).json({ success: false, error: 'Could not start hardware verification' });
    }
});

router.post('/challenge/status', async (req, res) => {
    try {
        const challengeId = String(req.body?.challengeId || '');
        const challengeToken = String(req.body?.challengeToken || '');
        if (!challengeId || !challengeToken) {
            return res.status(400).json({ success: false, error: 'Hardware challenge credentials are required' });
        }

        const hub = getHardwareSecurityHub();
        const challenge = await hub.getChallengeStatus({ challengeId, challengeToken });
        if (!challenge || (challenge.adminUserId && challenge.adminUserId !== req.admin?.id)) {
            return res.status(404).json({ success: false, error: 'Hardware challenge unavailable' });
        }
        return res.json({ success: true, challenge });
    } catch (err) {
        return res.status(500).json({ success: false, error: 'Could not read hardware challenge status' });
    }
});

router.get('/challenge/:id', (_req, res) => {
    return res.status(410).json({
        success: false,
        error: 'Use the authenticated hardware challenge status endpoint.'
    });
});

router.get('/events', async (req, res) => {
    try {
        const hub = getHardwareSecurityHub();
        const limit = Number(req.query.limit) || 50;
        const events = await hub.listRecentEvents(limit);
        return res.json({ success: true, events });
    } catch (err) {
        return res.status(500).json({ success: false, error: 'Could not list hardware security events' });
    }
});

router.post('/led', async (req, res) => {
    try {
        const { state } = req.body || {};
        const normalizedState = String(state || '').trim().toLowerCase();
        if (!ALLOWED_LED_STATES.has(normalizedState)) {
            return res.status(400).json({ success: false, error: 'Unsupported LED state' });
        }

        const hub = getHardwareSecurityHub();
        const ok = await hub.sendLedState(normalizedState);
        return res.json({ success: ok });
    } catch (err) {
        return res.status(500).json({ success: false, error: 'Could not update hardware indicator' });
    }
});

module.exports = router;
