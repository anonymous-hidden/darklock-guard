/**
 * Darklock Admin v4 — API Routes
 * Clean, modular Express router. All business logic in queries.js.
 *
 * Mounted at: /api/v4/admin
 *
 * Tab mapping:
 *   GET  /overview                → Overview tab
 *   *    /announcements           → Announcements tab
 *   *    /accounts                → Accounts tab
 *   *    /roles                   → Roles & Access tab
 *   *    /app-updates             → App Updates tab
 *   *    /bug-reports             → Bug Reports tab
 *   GET  /audit-logs              → System Logs tab
 *   *    /security                → Security Settings tab
 *   *    /settings                → Platform Settings tab
 *   GET  /app/latest-update       → Public polling endpoint (no auth)
 */

'use strict';

const express = require('express');
const crypto  = require('crypto');
const path    = require('path');
const fs      = require('fs');
const multer  = require('multer');
const router  = express.Router();

const Q  = require('./db/queries');
const MW = require('./middleware');
const db = require('../utils/database');
const {
  assertCanPublishAnnouncement,
  isPublishTransition,
  normalizeAnnouncementStatus,
} = require('./announcement-policy');
const {
  cancelPublishedAnnouncement,
  enqueuePublishedAnnouncement,
} = require('./announcement-outbox');
const { createReleasePublisherAuth } = require('./release-auth');
const { hashPassword } = require('../services/PasswordHasher');
const {
  ROLE_DEFINITIONS,
  hasCapability,
  normalizeCapability,
  normalizeRole,
  resolveCapabilities,
} = require('../../src/core/capabilities');
const {
  UPDATE_FILE_MAX_BYTES,
  UPDATE_MAX_FILES,
  buildUpdateUploadAuditMetadata,
  cleanupStagedRequest,
  createPrivateUpdateStorage,
  normalizeVersion,
  parseExpectedHashes,
  prepareUpdateUploadStaging,
  promoteStagedUpdate,
  publicUploadError,
  removePromotedUpdate,
} = require('../../src/security/UpdatePackageService');

const TASK_PRIORITIES = ['low', 'normal', 'high', 'urgent'];
const TASK_TYPES = ['task', 'bug', 'content', 'security', 'maintenance', 'testing'];
const TASK_SEVERITIES = ['none', 'low', 'medium', 'high', 'critical'];
const TASK_STATUSES = [
  'requested', 'approved', 'open', 'new', 'confirmed', 'in progress', 'blocked',
  'needs testing', 'fixed', 'complete', 'closed', "won't fix", 'denied',
];
const POLL_STATUSES = ['draft', 'published', 'archived'];
const UPDATE_CATEGORIES = ['update', 'bug fix', 'security', 'announcement', 'maintenance'];
const BUG_REPORT_SOURCES = new Set(['site', 'app', 'admin']);
const BUG_REPORT_STATUSES = new Set(['open', 'reviewing', 'resolved']);
const BUG_REPORT_SEVERITIES = new Set(['low', 'medium', 'high', 'critical']);

let _discordBotRef = null;

function setDiscordBot(bot) {
  _discordBotRef = bot || null;
}

async function queueGlobalAnnouncement(announcement, adminId) {
  const result = await enqueuePublishedAnnouncement({
    id: announcement.id,
    title: announcement.title,
    content: announcement.content,
    version: announcement.version,
    category: announcement.category,
    publishedBy: adminId,
    publishedAt: announcement.published_at,
  });
  _discordBotRef?.globalAnnouncementService?.wake?.();
  return result;
}

async function cancelGlobalAnnouncement(announcementId) {
  const outbox = await cancelPublishedAnnouncement(announcementId);
  const deliveries = _discordBotRef?.globalAnnouncementService?.cancelPending
    ? await _discordBotRef.globalAnnouncementService.cancelPending(announcementId)
    : { canceled: 0 };
  return { outbox, deliveries };
}

async function getGlobalDistributionSummaries(announcementIds) {
  const ids = [...new Set((announcementIds || []).map(String).filter(Boolean))].slice(0, 100);
  if (!ids.length || !_discordBotRef?.database?.all) return new Map();
  const placeholders = ids.map(() => '?').join(',');
  const rows = await _discordBotRef.database.all(`
    SELECT announcement_id, status, COUNT(*) AS count
    FROM global_announcement_deliveries
    WHERE announcement_id IN (${placeholders})
    GROUP BY announcement_id, status
  `, ids).catch(() => []);
  const summaries = new Map();
  for (const row of rows) {
    const id = String(row.announcement_id);
    if (!summaries.has(id)) summaries.set(id, {});
    summaries.get(id)[String(row.status)] = Number(row.count || 0);
  }
  return summaries;
}

function roleCanManageUpdates(role) {
  return hasCapability(role, 'platform_updates');
}

const RIDGELINE_RELEASE_KEYS = Object.freeze({
  'ridgeline-release-2026-01': `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEABNhQOJDHMZmqlvrIRSujvKAH+qyc91NrTcDEPJCD4b0=
-----END PUBLIC KEY-----`,
  'ridgeline-recovery-2026-01': `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAL2IXfUnUfzEsWXf7rFhm4zqNxV5Ot+C5c9ozkvgCcSA=
-----END PUBLIC KEY-----`,
});
const RIDGELINE_RECOVERY_KEY_IDS = new Set(['ridgeline-recovery-2026-01']);
const RIDGELINE_REVOKED_KEY_IDS = new Set(
  String(process.env.RIDGELINE_REVOKED_RELEASE_KEY_IDS || '').split(',').map(value => value.trim()).filter(Boolean),
);
const RIDGELINE_RELEASE_HOSTS = new Set(['releases.darklock.net', 'github.com', 'objects.githubusercontent.com']);
const RIDGELINE_CHANNELS = new Set(['stable', 'beta', 'enterprise-preview', 'development']);
const RIDGELINE_CLASSIFICATIONS = new Set(['patch', 'minor', 'major', 'security', 'hotfix']);
const RIDGELINE_URGENCIES = new Set(['recommended', 'required', 'emergency']);
const RIDGELINE_UPDATE_EVENTS = new Set([
  'check_started', 'check_succeeded', 'no_update', 'update_available', 'download_started',
  'download_completed', 'verification_failed', 'update_staged', 'restart_requested',
  'installation_succeeded', 'installation_failed', 'release_notes_opened', 'release_notes_dismissed',
]);

function canonicalReleaseJson(value) {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalReleaseJson).join(',')}]`;
  if (typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalReleaseJson(value[key])}`).join(',')}}`;
  }
  throw new Error('invalid_release_metadata');
}

const requireReleasePublisher = createReleasePublisherAuth().middleware;

function validateSignedRidgelineEnvelope(envelope) {
  if (!envelope || typeof envelope !== 'object' || !envelope.payload || typeof envelope.signature !== 'string') {
    throw new Error('invalid_release_envelope');
  }
  const payload = envelope.payload;
  if (payload.schemaVersion !== 1 || payload.app !== 'ridgeline') throw new Error('invalid_release_identity');
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(payload.version || '')) throw new Error('invalid_release_version');
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(payload.minimumSupportedVersion || '')) throw new Error('invalid_minimum_version');
  if (!Number.isSafeInteger(payload.metadataSequence) || payload.metadataSequence < 1) throw new Error('invalid_metadata_sequence');
  if (!RIDGELINE_CHANNELS.has(payload.channel) || !RIDGELINE_CLASSIFICATIONS.has(payload.classification)
    || !RIDGELINE_URGENCIES.has(payload.urgency)) throw new Error('invalid_release_policy');
  if (!payload.releaseId || payload.releaseId.length > 160 || !payload.rollout
    || typeof payload.rollout.seed !== 'string' || !payload.rollout.seed || payload.rollout.seed.length > 160
    || typeof payload.rollout.paused !== 'boolean' || ![1, 5, 25, 50, 100].includes(payload.rollout.percentage)) {
    throw new Error('invalid_rollout_policy');
  }
  if (typeof payload.revoked !== 'boolean') throw new Error('invalid_revocation_policy');
  const notes = payload.releaseNotes;
  const noteLists = notes ? [notes.highlights, notes.fixes, notes.security] : [];
  if (!notes || typeof notes.title !== 'string' || notes.title.length > 160
    || typeof notes.summary !== 'string' || notes.summary.length > 1000
    || noteLists.some(items => !Array.isArray(items) || items.length > 50 || items.some(item => typeof item !== 'string' || item.length > 500))) {
    throw new Error('invalid_release_notes');
  }
  const publishedAt = Date.parse(payload.publishedAt);
  const expiresAt = Date.parse(payload.expiresAt);
  if (!Number.isFinite(publishedAt) || !Number.isFinite(expiresAt) || expiresAt <= publishedAt || expiresAt <= Date.now()) {
    throw new Error('invalid_release_expiry');
  }
  if (!Array.isArray(payload.artifacts) || payload.artifacts.length === 0) throw new Error('missing_release_artifacts');
  for (const artifact of payload.artifacts) {
    const url = new URL(artifact.url);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
      || !RIDGELINE_RELEASE_HOSTS.has(url.hostname.toLowerCase())) throw new Error('unapproved_release_host');
    if (!['win32', 'darwin', 'linux'].includes(artifact.platform) || !['x64', 'arm64', 'ia32'].includes(artifact.arch)
      || !['nsis', 'zip', 'appimage', 'deb', 'rpm'].includes(artifact.installerType)) throw new Error('invalid_artifact_target');
    if (!Number.isSafeInteger(artifact.size) || artifact.size <= 0 || artifact.size > 1024 * 1024 * 1024) throw new Error('invalid_artifact_size');
    if (!/^[a-f0-9]{64}$/i.test(artifact.sha256 || '') || !/^[A-Za-z0-9+/]{86}==$/.test(artifact.sha512 || '')) {
      throw new Error('invalid_artifact_digest');
    }
  }
  if (RIDGELINE_REVOKED_KEY_IDS.has(payload.keyId)) throw new Error('revoked_release_key');
  const publicKey = RIDGELINE_RELEASE_KEYS[payload.keyId];
  if (!publicKey) throw new Error('unknown_release_key');
  const signature = Buffer.from(envelope.signature, 'base64');
  if (signature.length !== 64 || !crypto.verify(null, Buffer.from(canonicalReleaseJson(payload)), publicKey, signature)) {
    throw new Error('invalid_release_signature');
  }
  if (RIDGELINE_RECOVERY_KEY_IDS.has(payload.keyId)) {
    const emergencyRecovery = ['security', 'hotfix'].includes(payload.classification)
      && payload.urgency === 'emergency'
      && payload.rollout.percentage === 100
      && payload.rollout.paused === false;
    if (process.env.RIDGELINE_RECOVERY_PUBLISH_ENABLED !== 'true' || !emergencyRecovery) {
      throw new Error('recovery_release_not_authorized');
    }
  }
  return payload;
}

async function publishSignedRidgelineEnvelope(envelope, sourceCommit, actor, ipAddress, authorization = null) {
  const payload = validateSignedRidgelineEnvelope(envelope);
  if (!/^[a-f0-9]{40,64}$/i.test(sourceCommit || '')) throw new Error('invalid_source_commit');
  const previous = await db.get(`SELECT metadata_sequence FROM app_updates WHERE app = 'ridgeline' AND version = ?`, [payload.version]);
  if (previous && payload.metadataSequence <= Number(previous.metadata_sequence || 0)) throw new Error('stale_metadata_sequence');
  const update = await Q.upsertSignedRidgelineUpdate({ envelope, sourceCommit, publishedBy: actor });
  await Q.logAudit({
    admin_id: actor, admin_email: actor, action: payload.revoked ? 'revoke_signed_release' : 'publish_signed_release',
    category: 'app_updates', target_type: 'signed_release', target_id: payload.releaseId,
    new_value: {
      version: payload.version, metadataSequence: payload.metadataSequence, channel: payload.channel,
      classification: payload.classification, urgency: payload.urgency, rollout: payload.rollout,
      sourceCommit, keyId: payload.keyId, artifactHashes: payload.artifacts.map(item => item.sha256),
      publicationAuthorization: authorization ? {
        method: authorization.method,
        id: authorization.authorizationId,
        expiresAt: authorization.expiresAt,
        repository: authorization.repository || null,
        ref: authorization.ref || null,
        workflowRef: authorization.workflowRef || null,
        environment: authorization.environment || null,
      } : { method: 'admin-session' },
    },
    ip_address: ipAddress,
  });
  return update;
}

function roleCanPublishPolls(role) {
  return hasCapability(role, 'polls');
}

function roleCanManageServers(role) {
  return hasCapability(role, 'server');
}

function computePremiumExpiry(duration, customDate) {
  const now = new Date();
  const map = {
    '1d': 1,
    '7d': 7,
    '30d': 30,
    '90d': 90,
    '1y': 365,
  };

  if (duration === 'lifetime') return null;
  if (duration === 'custom') {
    const parsed = new Date(customDate || '');
    if (Number.isNaN(parsed.getTime())) throw new Error('Invalid custom premium expiration date');
    return parsed.toISOString();
  }

  const days = map[duration];
  if (!days) throw new Error('Invalid premium duration');
  now.setDate(now.getDate() + days);
  return now.toISOString();
}

function normalizeUserPlan(plan) {
  const normalized = String(plan || '').trim().toLowerCase();
  if (!['free', 'pro', 'enterprise'].includes(normalized)) return null;
  return normalized;
}

/**
 * Mirror a platform-account plan change into the bot runtime DB (security_bot.db)
 * so the Discord bot + dashboard entitlements update immediately. Platform
 * accounts link to a Discord user via oauth_provider='discord' + oauth_id.
 * Returns { mirrored, discordId } for messaging.
 */
async function mirrorAccountPlanToBot(account, plan, grantedBy) {
  const provider = String(account?.oauth_provider || '').toLowerCase();
  const discordId = String(account?.oauth_id || '').trim();

  if (provider !== 'discord' || !/^\d{5,25}$/.test(discordId)) {
    return { mirrored: false, discordId: null };
  }
  if (!_discordBotRef?.database?.setManualPlanGrant) {
    return { mirrored: false, discordId };
  }

  await _discordBotRef.database.setManualPlanGrant('user', discordId, plan, grantedBy || 'admin');
  _discordBotRef.dashboard?.clearUserPlanCache?.(discordId);
  return { mirrored: true, discordId };
}

function canViewTaskForRole(admin, task) {
  const role = String(admin.role || '').toLowerCase();
  if (['owner', 'coowner'].includes(role)) return true;

  if (task.requested_by === admin.id || task.created_by === admin.id) return true;
  if (task.assigned_user_id && task.assigned_user_id === admin.id) return true;
  if (task.assigned_role && task.assigned_role === role) return true;

  if (role === 'pr') {
    return task.category === 'platform_updates' || task.assigned_role === 'pr';
  }

  if (role === 'bug_tester') {
    return task.category === 'bug_reports' || task.assigned_role === 'bug_tester';
  }

  if (role === 'mod') {
    return task.category === 'tickets' || task.assigned_role === 'mod';
  }

  if (role === 'admin') return true;
  return false;
}

function inputError(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function boundedText(value, field, maxLength, { required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) throw inputError(`${field} is required`);
    return null;
  }
  if (typeof value !== 'string') throw inputError(`${field} must be text`);
  const text = value.trim();
  if (required && !text) throw inputError(`${field} is required`);
  if (text.length > maxLength) throw inputError(`${field} is too long`);
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(text)) {
    throw inputError(`${field} contains unsupported characters`);
  }
  return text || null;
}

function normalizedDate(value, field) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw inputError(`${field} must be a date`);
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw inputError(`${field} must be a valid date`);
  return date.toISOString();
}

function normalizedHttpsLinks(value, field, maxItems = 8) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > maxItems) {
    throw inputError(`${field} must contain at most ${maxItems} links`);
  }
  const links = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.length > 500) throw inputError(`${field} contains an invalid link`);
    let parsed;
    try { parsed = new URL(item.trim()); } catch (_) { throw inputError(`${field} contains an invalid link`); }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      throw inputError(`${field} links must use HTTPS without embedded credentials`);
    }
    links.push(parsed.toString());
  }
  return [...new Set(links)];
}

function normalizeTaskPayload(body, { partial = false, allowAssignment = false } = {}) {
  const source = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const owns = key => Object.prototype.hasOwnProperty.call(source, key);
  const task = {};

  if (!partial || owns('title')) task.title = boundedText(source.title, 'Task title', 160, { required: true });
  if (!partial || owns('description')) task.description = boundedText(source.description || '', 'Task description', 12000) || '';
  if (!partial || owns('task_type')) {
    const taskType = String(source.task_type || 'task').trim().toLowerCase();
    if (!TASK_TYPES.includes(taskType)) throw inputError('Invalid task type');
    task.task_type = taskType;
  }
  if (!partial || owns('severity')) {
    const severity = String(source.severity || 'none').trim().toLowerCase();
    if (!TASK_SEVERITIES.includes(severity)) throw inputError('Invalid task severity');
    task.severity = severity;
  }
  if (!partial || owns('priority')) {
    const priority = String(source.priority || 'normal').trim().toLowerCase();
    if (!TASK_PRIORITIES.includes(priority)) throw inputError('Invalid task priority');
    task.priority = priority;
  }
  if (owns('status')) {
    const status = String(source.status || '').trim().toLowerCase();
    if (!TASK_STATUSES.includes(status)) throw inputError('Invalid task status');
    task.status = status;
  }
  if (!partial || owns('category')) {
    const category = boundedText(source.category || '', 'Task category', 64);
    if (category && !/^[a-z0-9][a-z0-9 _.-]*$/i.test(category)) throw inputError('Task category contains unsupported characters');
    task.category = category;
  }
  if (!partial || owns('links')) task.links = normalizedHttpsLinks(source.links, 'Task links');
  if (!partial || owns('due_date')) task.due_date = normalizedDate(source.due_date, 'Due date');

  if (allowAssignment) {
    if (owns('assigned_role')) {
      const assignedRole = source.assigned_role ? normalizeRole(source.assigned_role) : null;
      if (source.assigned_role && (!assignedRole || assignedRole === 'owner')) throw inputError('Invalid assigned role');
      task.assigned_role = assignedRole;
    }
    if (owns('assigned_user_id')) {
      task.assigned_user_id = boundedText(source.assigned_user_id || '', 'Assigned user', 128);
    }
  }

  return task;
}

function normalizeBugSubmission(body) {
  const source = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const severity = String(source.severity || 'medium').trim().toLowerCase();
  if (!BUG_REPORT_SEVERITIES.has(severity)) throw inputError('Invalid report severity');
  return {
    title: boundedText(source.title, 'Bug title', 160, { required: true }),
    description: boundedText(source.description, 'Bug description', 12000, { required: true }),
    severity,
    app_version: boundedText(source.app_version || '', 'App version', 80),
    environment: boundedText(source.environment || '', 'Environment', 500),
    reproduction_steps: boundedText(source.reproduction_steps || '', 'Reproduction steps', 8000),
    expected_result: boundedText(source.expected_result || '', 'Expected result', 8000),
    actual_result: boundedText(source.actual_result || '', 'Actual result', 8000),
    browser: boundedText(source.browser || '', 'Browser', 160),
    device: boundedText(source.device || '', 'Device', 160),
    attachment_urls: normalizedHttpsLinks(source.attachment_urls, 'Attachment links', 5),
    logs: boundedText(source.logs || '', 'Logs', 12000),
  };
}

function sendInputFailure(res, error, fallback) {
  if (error?.statusCode === 400) {
    return res.status(400).json({ success: false, error: error.message });
  }
  return res.status(500).json({ success: false, error: fallback });
}

async function requireTaskAssignee(adminId) {
  if (!adminId) return null;
  const admin = await Q.getAdminById(adminId);
  if (!admin || !admin.active || !hasCapability(admin.role, 'tasks')) {
    throw inputError('Selected assignee cannot access tasks');
  }
  return admin.id;
}

function isDiscordWebhookUrl(value) {
  if (!value || typeof value !== 'string') return false;
  try {
    const u = new URL(value);
    return (u.protocol === 'https:' || u.protocol === 'http:') &&
      u.hostname === 'discord.com' &&
      /^\/api\/webhooks\/\d+\/.+/.test(u.pathname);
  } catch (_) {
    return false;
  }
}

async function sendAnnouncementToDiscordWebhook({ title, content, version, visibility, pinned, authorEmail }) {
  // Prefer explicit env var, then platform config key.
  const envWebhook = process.env.ANNOUNCEMENTS_DISCORD_WEBHOOK_URL || process.env.DISCORD_ANNOUNCEMENTS_WEBHOOK_URL;
  let webhookUrl = envWebhook;

  if (!webhookUrl) {
    const cfg = await Q.getConfig();
    webhookUrl = cfg.announcements_discord_webhook_url?.value || '';
  }

  if (!isDiscordWebhookUrl(webhookUrl)) return;

  const safeTitle = String(title || '').slice(0, 256) || 'New Announcement';
  const safeContent = String(content || '').slice(0, 4000);
  const safeVersion = String(version || 'n/a').slice(0, 64);
  const safeVisibility = String(visibility || 'public').slice(0, 32);
  const safeAuthor = String(authorEmail || 'Unknown').slice(0, 128);

  const payload = {
    username: 'Darklock Announcements',
    embeds: [
      {
        title: safeTitle,
        description: safeContent || '(No content)',
        color: 0x5865f2,
        fields: [
          { name: 'Version', value: safeVersion, inline: true },
          { name: 'Visibility', value: safeVisibility, inline: true },
          { name: 'Pinned', value: pinned ? 'Yes' : 'No', inline: true },
          { name: 'Author', value: safeAuthor, inline: false },
        ],
        timestamp: new Date().toISOString(),
      }
    ]
  };

  const response = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`Webhook failed with status ${response.status}${body ? `: ${body.slice(0, 200)}` : ''}`);
  }
}

// ── File upload config for update packages ──────────────────────────────────────
const UPDATES_DIR = path.resolve(__dirname, '../downloads/updates');
const configuredPrivateDataRoot = process.env.DARKLOCK_PRIVATE_DATA_DIR;
if (configuredPrivateDataRoot && !path.isAbsolute(configuredPrivateDataRoot)) {
  throw new Error('FATAL: DARKLOCK_PRIVATE_DATA_DIR must be an absolute path');
}
const PRIVATE_DATA_ROOT = configuredPrivateDataRoot || path.resolve(__dirname, '../../data/private');
const UPDATE_STAGING_DIR = path.join(PRIVATE_DATA_ROOT, 'admin-update-staging');
if (!fs.existsSync(UPDATES_DIR)) fs.mkdirSync(UPDATES_DIR, { recursive: true, mode: 0o750 });

const updateStorage = createPrivateUpdateStorage({ stagingRoot: UPDATE_STAGING_DIR });
const uploadUpdate = multer({
  storage: updateStorage,
  limits: {
    fileSize: UPDATE_FILE_MAX_BYTES,
    files: UPDATE_MAX_FILES,
    fields: 8,
    fieldNameSize: 64,
    fieldSize: 32 * 1024,
    parts: UPDATE_MAX_FILES + 8,
  },
});

function updateUploadFingerprint(req) {
  const clientAddress = MW.getClientIP(req);
  const secret = process.env.ADMIN_JWT_SECRET;
  if (!secret || !clientAddress) return null;
  return `hmac:${crypto.createHmac('sha256', secret).update(clientAddress).digest('hex').slice(0, 24)}`;
}

async function logUpdateUploadAttempt(req, outcome, reason, files, app, version) {
  if (!req.admin?.id) return;
  const metadata = buildUpdateUploadAuditMetadata({ outcome, reason, files, app, version });
  await Q.logAudit({
    admin_id: req.admin.id,
    admin_email: null,
    action: outcome === 'accepted' ? 'upload_update_files' : 'reject_update_files',
    category: 'app_updates',
    target_type: 'update_files',
    target_id: metadata.version,
    new_value: metadata,
    ip_address: updateUploadFingerprint(req),
  });
}

async function cleanupUpdateUploadRequest(req) {
  if (!req.updateUploadRequestId) return;
  await cleanupStagedRequest(
    UPDATE_STAGING_DIR,
    path.join(UPDATE_STAGING_DIR, req.updateUploadRequestId),
  ).catch(() => {});
}

// ── Public endpoint (no auth) — app update polling ──────────────────────────────
router.use(MW.attachRequestContext);

router.get('/app/latest-update', async (req, res) => {
  try {
    const requestedChannel = String(req.query.channel || 'stable');
    const channel = RIDGELINE_CHANNELS.has(requestedChannel) ? requestedChannel : 'stable';
    const app = req.query.app || 'secure-guard';
    if (app === 'ridgeline' && req.query.format === 'signed-v1') {
      const signed = await Q.getLatestSignedRidgelineUpdate(channel);
      res.set('Cache-Control', 'no-store');
      if (!signed) return res.json({ available: false });
      return res.json({ payload: JSON.parse(signed.metadata_json), signature: signed.metadata_signature });
    }
    const update = await Q.getLatestAppUpdate(channel, app);
    if (!update) return res.json({ available: false });
    res.json({
      available:    true,
      version:      update.version,
      title:        update.title,
      changelog:    update.changelog,
      force:        !!update.force_update,
      downloadUrl:  update.download_url,
      minVersion:   update.min_version,
      channel:      update.channel || 'stable',
      app:          update.app,
      platform:     update.platform,
      fileSize:     update.file_size,
      publishedAt:  update.published_at,
    });
  } catch (err) {
    console.error('[Admin v4] Latest update error:', err);
    res.status(500).json({ success: false, error: 'Internal error' });
  }
});

// ── Public endpoint (no auth) — all apps latest versions ────────────────────────
router.get('/app/all-updates', async (req, res) => {
  try {
    const channel = req.query.channel === 'beta' ? 'beta' : 'stable';
    const latest = await Q.getAllLatestUpdates(channel);
    const apps = {};
    for (const [appName, update] of Object.entries(latest)) {
      apps[appName] = update ? {
        version: update.version,
        title: update.title,
        changelog: update.changelog,
        downloadUrl: update.download_url,
        platform: update.platform,
        fileSize: update.file_size,
        publishedAt: update.published_at,
      } : null;
    }
    res.json({ success: true, apps });
  } catch (err) {
    console.error('[Admin v4] All updates error:', err);
    res.status(500).json({ success: false, error: 'Internal error' });
  }
});

// ── Public endpoint (no auth) — app update history ──────────────────────────────
router.get('/app/update-history/:app', async (req, res) => {
  try {
    const app = req.params.app;
    const limit = Math.min(Number(req.query.limit) || 20, 50);
    const updates = await Q.getAppUpdateHistory(app, limit);
    if (app === 'ridgeline') {
      return res.json({ success: true, updates: updates.filter(u => u.metadata_json).map(u => {
        const payload = JSON.parse(u.metadata_json);
        return {
          version: payload.version,
          channel: payload.channel,
          classification: payload.classification,
          urgency: payload.urgency,
          publishedAt: payload.publishedAt,
          releaseNotes: payload.releaseNotes,
        };
      }) });
    }
    res.json({ success: true, updates: updates.map(u => ({
      version: u.version,
      title: u.title,
      changelog: u.changelog,
      channel: u.channel,
      downloadUrl: u.download_url,
      platform: u.platform,
      fileSize: u.file_size,
      publishedAt: u.published_at,
    })) });
  } catch (err) {
    console.error('[Admin v4] Update history error:', err);
    res.status(500).json({ success: false, error: 'Internal error' });
  }
});

// NOTE: Bug report submission has been moved to server.js as a public endpoint
// to avoid auth middleware interference. See darklock/server.js line ~1104

// ── Public endpoint (no auth) — theme CSS for bot dashboard & website ───────
router.get('/theme/css', async (req, res) => {
  try {
    const themeManager = require('../utils/theme-manager');
    const activeTheme = await themeManager.getActiveTheme();
    const colors = activeTheme.theme.colors;

    const css = `:root {\n${Object.entries(colors).map(([key, value]) => `    ${key}: ${value};`).join('\n')}\n}\n\n/* Theme applies to bot dashboard and site only, not admin panel */`;

    res.setHeader('Content-Type', 'text/css');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.send(css);
  } catch (err) {
    console.error('[Admin v4] Theme CSS error:', err);
    res.status(500).send('/* Error loading theme */');
  }
});

// ── Public endpoint (no auth) — published Ridgeline shop items ─────────────────
router.get('/shop/public', async (req, res) => {
  try {
    const app = req.query.app || 'ridgeline';
    const items = await Q.getShopProducts({
      app,
      includeUnpublished: false,
      limit: Math.min(Number(req.query.limit) || 100, 200),
      offset: Number(req.query.offset) || 0,
    });

    res.json({ success: true, items });
  } catch (err) {
    console.error('[Admin v4] Public shop fetch error:', err);
    res.status(500).json({ success: false, error: 'Failed to load shop catalog' });
  }
});

// CI-only release publication. Bearer authentication is independent from the
// browser admin session and the route is deliberately declared before admin auth.
router.post('/app/publish-signed', MW.sensitiveActionLimiter, requireReleasePublisher, async (req, res) => {
  try {
    const publisher = req.releasePublisher;
    const update = await publishSignedRidgelineEnvelope(
      req.body?.envelope,
      req.body?.sourceCommit,
      publisher?.actor || 'ridgeline-release-ci',
      MW.getClientIP(req),
      publisher,
    );
    res.status(201).json({ success: true, releaseId: update.release_id, version: update.version });
  } catch (err) {
    console.error('[Admin v4] Signed release publication rejected:', err.message);
    res.status(400).json({ success: false, error: 'Signed release publication rejected' });
  }
});

router.post('/app/update-telemetry', MW.apiLimiter, async (req, res) => {
  try {
    const { version, event, errorCode, platform, architecture } = req.body || {};
    if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version || '') || !RIDGELINE_UPDATE_EVENTS.has(event)) {
      return res.status(400).json({ success: false, error: 'Invalid update event' });
    }
    const safeError = typeof errorCode === 'string' && /^[a-z0-9_]{1,64}$/.test(errorCode) ? errorCode : null;
    await Q.recordAppUpdateEvent({
      id: crypto.randomUUID(), app: 'ridgeline', version, event, errorCode: safeError,
      platform: ['win32', 'darwin', 'linux'].includes(platform) ? platform : null,
      architecture: ['x64', 'arm64', 'ia32'].includes(architecture) ? architecture : null,
    });
    res.status(202).json({ success: true });
  } catch {
    res.status(202).json({ success: true });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
//  ALL ROUTES BELOW REQUIRE ADMIN AUTH + CSRF
// ═══════════════════════════════════════════════════════════════════════════════
router.use(MW.requireAuth);
// Never cache authenticated API responses (browser or Cloudflare edge)
router.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  next();
});
// Rate limit AFTER auth so key = admin ID, never a shared proxy/tunnel IP
router.use(MW.apiLimiter);
router.use(MW.setCSRFCookie);    // Sets csrf_token cookie on every GET
router.use(MW.requireCSRF);      // Validates X-CSRF-Token on POST/PUT/PATCH/DELETE

// ── Shell data (sidebar, admin info, permissions) ───────────────────────────────
router.get('/shell', async (req, res) => {
  try {
    const level = req.admin.level;
    const role = normalizeRole(req.admin.role);
    const permissionRows = await Q.getRolePermissions(role || req.admin.role);
    const capabilities = new Set(resolveCapabilities(role, permissionRows));

    const tabs = [
      { id: 'overview',       label: 'Overview',              icon: 'layout-dashboard', capability: 'overview' },
      { id: 'tickets',        label: 'Tickets',               icon: 'ticket',           capability: 'tickets' },
      { id: 'announcements',  label: 'Platform Updates',      icon: 'megaphone',        capability: 'platform_updates' },
      { id: 'accounts',       label: 'Accounts',              icon: 'users',            capability: 'accounts' },
      { id: 'roles',          label: 'Role & Access',         icon: 'shield-check',     capability: 'roles' },
      { id: 'app-updates',    label: 'App Updates',           icon: 'download-cloud',   capability: 'app_updates' },
      { id: 'shop',           label: 'Shop',                  icon: 'shopping-bag',     capability: 'shop' },
      { id: 'server',         label: 'Server',                icon: 'server',           capability: 'server' },
      { id: 'polls',          label: 'Polls',                 icon: 'bar-chart-3',      capability: 'polls' },
      { id: 'tasks',          label: 'Tasks',                 icon: 'check-square',     capability: 'tasks' },
      { id: 'bug-reports',    label: 'Bug Reports',           icon: 'bug',              capability: 'bug_reports' },
      { id: 'system-logs',    label: 'System Logs',           icon: 'file-text',        capability: 'system_logs' },
      { id: 'maintenance',    label: 'Maintenance',           icon: 'tool',             capability: 'maintenance' },
      { id: 'settings',       label: 'Platform Settings',     icon: 'settings',         capability: 'settings' },
      { id: 'analytics',      label: 'Analytics',             icon: 'chart-bar',        capability: 'analytics' },
    ].filter(tab => capabilities.has(tab.capability));

    res.json({
      success: true,
      admin: { id: req.admin.id, email: req.admin.email, name: req.admin.name, role: req.admin.role, level },
      tabs,
      capabilities: [...capabilities].sort(),
    });
  } catch (err) {
    console.error('[Admin v4] Shell error:', err);
    res.status(500).json({ success: false, error: 'Internal error' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
//  1) OVERVIEW
// ═══════════════════════════════════════════════════════════════════════════════
router.get('/overview', MW.requirePermission('overview'), async (req, res) => {
  try {
    const stats = await Q.getOverviewStats();
    const sessions = await Q.getActiveSessions();
    
    // Get actual maintenance state from maintenance_state table
    const maintenanceState = await db.get(`SELECT * FROM maintenance_state WHERE scope = ?`, ['darklock_site']);
    
    res.json({
      success: true,
      ...stats,
      activeSessions: sessions?.count || 0,
      maintenanceMode: maintenanceState?.enabled === 1,
    });
  } catch (err) {
    console.error('[Admin v4] Overview error:', err);
    res.status(500).json({ success: false, error: 'Failed to load overview' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
//  2) ANNOUNCEMENTS
// ═══════════════════════════════════════════════════════════════════════════════
router.get('/announcements', MW.requirePermission('platform_updates'), MW.helperOrAbove, MW.auditLog('platform_updates'), async (req, res) => {
  try {
    const data = await Q.getAnnouncements({
      limit: Number(req.query.limit) || 50,
      offset: Number(req.query.offset) || 0,
    });
    const summaries = await getGlobalDistributionSummaries(data.map(item => item.id));
    res.json({
      success: true,
      announcements: data.map(item => ({ ...item, distribution: summaries.get(String(item.id)) || null }))
    });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to load announcements' });
  }
});

router.post('/announcements', MW.requirePermission('platform_updates'), MW.helperOrAbove, MW.auditLog('platform_updates'), async (req, res) => {
  try {
    const role = String(req.admin.role || '').toLowerCase();
    if (!roleCanManageUpdates(role)) {
      return res.status(403).json({ success: false, error: 'Insufficient permissions for platform updates' });
    }

    const { title, content, version, category, status, visibility, pinned } = req.body;
    if (!title || !content) return res.status(400).json({ success: false, error: 'Title and content are required' });

    const nextCategory = UPDATE_CATEGORIES.includes(String(category || '').toLowerCase())
      ? String(category).toLowerCase()
      : 'update';

    let finalStatus;
    try {
      finalStatus = normalizeAnnouncementStatus(status, 'draft');
      if (finalStatus === 'published') assertCanPublishAnnouncement(role);
    } catch (error) {
      return res.status(error.status || 400).json({ success: false, error: error.message });
    }

    const autoVersion = version || await Q.getNextAnnouncementVersion();

    // Check duplicate version
    const existing = await Q.getAnnouncements();
    if (existing.some(a => a.version === autoVersion)) {
      return res.status(400).json({ success: false, error: 'Version already exists' });
    }

    const id = crypto.randomBytes(16).toString('hex');
    const announcement = await Q.createAnnouncement({
      id, title, content,
      version: autoVersion,
      category: nextCategory,
      status: finalStatus,
      visibility: visibility || 'public',
      pinned: !!pinned,
      author_id: req.admin.id,
      author_email: req.admin.email,
      published_at: finalStatus === 'published' ? new Date().toISOString() : null,
    });

    let distribution = null;
    if (finalStatus === 'published') {
      // Drafts are private admin records. Only a publish action may create
      // public update records or notify external Discord destinations.
      try {
        const _db = require('../utils/database');
        const _now = announcement.published_at || new Date().toISOString();
        await _db.run(`
          INSERT OR REPLACE INTO updates (id, title, version, type, content, published_at, created_by, created_at)
          VALUES (?, ?, ?, 'minor', ?, ?, ?, COALESCE((SELECT created_at FROM updates WHERE id = ?), ?))
        `, [id, title, autoVersion, content, _now, req.admin.id, id, _now]);
        distribution = await queueGlobalAnnouncement(announcement, req.admin.id);
      } catch (error) {
        await db.run(`DELETE FROM updates WHERE id = ?`, [id]).catch(() => {});
        await Q.deleteAnnouncement(id).catch(() => {});
        throw new Error(`Could not publish platform update: ${error.message}`);
      }

      // The webhook is an optional mirror. A failed mirror is reported in the
      // server logs without turning a durable publication into a false failure.
      try {
        await sendAnnouncementToDiscordWebhook({
          title,
          content,
          version: autoVersion,
          visibility: visibility || 'public',
          pinned: !!pinned,
          authorEmail: req.admin.email,
        });
      } catch (error) {
        console.error('[Admin v4] Discord announcement webhook error:', error.message || error);
      }
    }

    res.json({ success: true, announcement, distribution });
  } catch (err) {
    console.error('[Admin v4] Create announcement error:', err);
    res.status(500).json({ success: false, error: 'Failed to create announcement' });
  }
});

router.put('/announcements/:id', MW.requirePermission('platform_updates'), MW.helperOrAbove, MW.auditLog('platform_updates'), async (req, res) => {
  try {
    const existing = await Q.getAnnouncementById(req.params.id);
    if (!existing) return res.status(404).json({ success: false, error: 'Not found' });

    const role = String(req.admin.role || '').toLowerCase();
    if (!roleCanManageUpdates(role)) {
      return res.status(403).json({ success: false, error: 'Insufficient permissions for platform updates' });
    }

    const patch = { ...req.body };
    if (patch.category && !UPDATE_CATEGORIES.includes(String(patch.category).toLowerCase())) {
      return res.status(400).json({ success: false, error: 'Invalid update category' });
    }

    if (patch.status !== undefined) {
      try {
        patch.status = normalizeAnnouncementStatus(patch.status);
        if (patch.status === 'published') assertCanPublishAnnouncement(role);
      } catch (error) {
        return res.status(error.status || 400).json({ success: false, error: error.message });
      }
      if (isPublishTransition(existing.status, patch.status)) patch.published_at = new Date().toISOString();
    }

    const updated = await Q.updateAnnouncement(req.params.id, patch);

    const newlyPublished = isPublishTransition(existing.status, updated?.status);
    let distribution = null;
    if (updated?.status === 'published') {
      try {
        const _db = require('../utils/database');
        const _now = new Date().toISOString();
        await _db.run(`
          INSERT OR REPLACE INTO updates (id, title, version, type, content, published_at, created_by, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE((SELECT created_at FROM updates WHERE id = ?), ?))
        `, [
          updated.id,
          updated.title,
          updated.version || '0.0.0',
          updated.category === 'bug fix' ? 'bugfix' : updated.category === 'security' ? 'major' : 'minor',
          updated.content,
          updated.published_at || _now,
          req.admin.id,
          updated.id,
          _now,
        ]);
      } catch (error) {
        return res.status(500).json({ success: false, error: 'Announcement saved, but public update synchronization failed' });
      }

      if (newlyPublished) {
        try {
          distribution = await queueGlobalAnnouncement(updated, req.admin.id);
        } catch (error) {
          await Q.updateAnnouncement(updated.id, { status: 'draft' }).catch(() => {});
          await db.run(`DELETE FROM updates WHERE id = ?`, [updated.id]).catch(() => {});
          return res.status(500).json({
            success: false,
            error: 'Announcement was returned to draft because guild delivery could not be queued'
          });
        }
        try {
          await sendAnnouncementToDiscordWebhook({
            title: updated.title,
            content: updated.content,
            version: updated.version,
            visibility: updated.visibility,
            pinned: !!updated.pinned,
            authorEmail: req.admin.email,
          });
        } catch (error) {
          console.error('[Admin v4] Discord announcement webhook error:', error.message || error);
        }
      }
    } else if (existing.status === 'published') {
      try {
        const _db = require('../utils/database');
        await _db.run(`DELETE FROM updates WHERE id = ?`, [updated.id]);
        await cancelGlobalAnnouncement(updated.id);
      } catch (error) {
        return res.status(500).json({ success: false, error: 'Announcement saved, but public update removal failed' });
      }
    }

    res.json({ success: true, announcement: updated, distribution });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to update announcement' });
  }
});

router.delete('/announcements/:id', MW.requirePermission('platform_updates'), MW.adminOrAbove, MW.auditLog('platform_updates'), async (req, res) => {
  try {
    await cancelGlobalAnnouncement(req.params.id);
    await Q.deleteAnnouncement(req.params.id);
    try {
      const _db = require('../utils/database');
      await _db.run(`DELETE FROM updates WHERE id = ?`, [req.params.id]);
    } catch (_) { /* non-critical */ }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to delete announcement' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
//  3) ACCOUNTS
// ═══════════════════════════════════════════════════════════════════════════════
router.get('/accounts', MW.requirePermission('accounts'), MW.modOrAbove, MW.auditLog('accounts'), async (req, res) => {
  try {
    const { search, filter, limit, offset } = req.query;
    const data = await Q.getAccounts({ search, filter, limit: Number(limit) || 50, offset: Number(offset) || 0 });
    res.json({ success: true, ...data });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to load accounts' });
  }
});

router.get('/accounts/summary', MW.requirePermission('accounts'), MW.modOrAbove, MW.auditLog('accounts'), async (req, res) => {
  try {
    const accountSearch = String(req.query.accountSearch || req.query.search || '').trim();
    const accountFilter = String(req.query.accountFilter || '').trim();
    const accountLimit = Math.min(Number(req.query.accountLimit) || 50, 200);
    const accountOffset = Math.max(Number(req.query.accountOffset) || 0, 0);

    const serverSearch = String(req.query.serverSearch || req.query.search || '').trim();
    const serverLimit = Math.min(Number(req.query.serverLimit) || 50, 500);
    const serverOffset = Math.max(Number(req.query.serverOffset) || 0, 0);

    const accountData = await Q.getAccounts({
      search: accountSearch,
      filter: accountFilter,
      limit: accountLimit,
      offset: accountOffset,
    });

    const role = String(req.admin.role || '').toLowerCase();
    if (!roleCanManageServers(role)) {
      return res.status(403).json({ success: false, error: 'Insufficient permissions for server lookup' });
    }

    const dbServersData = await Q.searchServerAccounts({ q: serverSearch, limit: 5000, offset: 0 });
    const dbServers = Array.isArray(dbServersData.servers) ? dbServersData.servers : [];

    const guildCache = _discordBotRef?.client?.guilds?.cache;
    const liveServers = guildCache
      ? Array.from(guildCache.values()).map((g) => ({
          server_id: String(g.id),
          server_name: String(g.name || ''),
          owner_user_id: String(g.ownerId || ''),
          member_count: Number(g.memberCount || 0),
          bot_joined: 1,
          source: 'discord',
        }))
      : [];

    const mergedMap = new Map();
    for (const row of dbServers) {
      const key = String(row.server_id || '').trim();
      if (!key) continue;
      mergedMap.set(key, { ...row, source: 'database' });
    }

    for (const live of liveServers) {
      const key = String(live.server_id || '').trim();
      if (!key) continue;
      const existing = mergedMap.get(key) || {};
      mergedMap.set(key, {
        ...existing,
        ...live,
        premium_active: existing.premium_active ?? 0,
        premium_expires_at: existing.premium_expires_at ?? null,
        premium_plan: existing.premium_plan ?? null,
        blocked: existing.blocked ?? 0,
        blocked_reason: existing.blocked_reason ?? null,
        notes: existing.notes ?? null,
        updated_at: existing.updated_at ?? null,
        updated_by: existing.updated_by ?? null,
      });
    }

    let mergedServers = Array.from(mergedMap.values());
    if (serverSearch) {
      const needle = serverSearch.toLowerCase();
      mergedServers = mergedServers.filter((s) =>
        String(s.server_id || '').toLowerCase() === needle ||
        String(s.server_id || '').toLowerCase().includes(needle) ||
        String(s.server_name || '').toLowerCase().includes(needle) ||
        String(s.owner_user_id || '').toLowerCase().includes(needle)
      );
    }

    mergedServers.sort((a, b) => {
      const aUpdated = Date.parse(a.updated_at || '') || 0;
      const bUpdated = Date.parse(b.updated_at || '') || 0;
      if (bUpdated !== aUpdated) return bUpdated - aUpdated;
      return String(a.server_name || a.server_id || '').localeCompare(String(b.server_name || b.server_id || ''));
    });

    const serverTotal = mergedServers.length;
    const pagedServers = mergedServers.slice(serverOffset, serverOffset + serverLimit);

    res.json({
      success: true,
      accounts: accountData.accounts || [],
      accountsTotal: accountData.total || 0,
      accountLimit,
      accountOffset,
      servers: pagedServers,
      serversTotal: serverTotal,
      serverLimit,
      serverOffset,
      liveServerCount: liveServers.length,
      recordedServerCount: dbServers.length,
    });
  } catch (err) {
    console.error('[Admin v4] Accounts summary error:', err);
    res.status(500).json({ success: false, error: 'Failed to load accounts summary' });
  }
});

router.get('/accounts/:id', MW.requirePermission('accounts'), MW.modOrAbove, async (req, res) => {
  try {
    const account = await Q.getAccountById(req.params.id);
    if (!account) return res.status(404).json({ success: false, error: 'Account not found' });
    const sessions = await Q.getAccountSessions(req.params.id);
    const devices  = await Q.getAccountDevices(req.params.id);
    res.json({ success: true, account, sessions, devices });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to load account details' });
  }
});

router.post('/accounts/:id/set-plan', MW.requirePermission('accounts'), MW.adminOrAbove, MW.sensitiveActionLimiter, MW.requireConfirmation, MW.auditLog('accounts'), async (req, res) => {
  try {
    const nextPlan = normalizeUserPlan(req.body?.plan);
    if (!nextPlan) {
      return res.status(400).json({ success: false, error: 'Plan must be free, pro, or enterprise' });
    }

    const before = await Q.getAccountById(req.params.id);
    if (!before) return res.status(404).json({ success: false, error: 'Account not found' });

    const updated = await Q.setAccountPlan(req.params.id, nextPlan, req.admin.email);

    // Mirror to the bot runtime DB so Discord-linked users update immediately.
    let mirror = { mirrored: false, discordId: null };
    try {
      mirror = await mirrorAccountPlanToBot(updated || before, nextPlan, req.admin.email);
    } catch (mirrorErr) {
      console.warn('[Admin v4] Plan mirror to bot failed:', mirrorErr.message);
    }

    await Q.logAudit({
      admin_id: req.admin.id,
      admin_email: req.admin.email,
      action: 'set_account_plan',
      category: 'accounts',
      target_type: 'user',
      target_id: req.params.id,
      old_value: { plan: before.plan || 'free' },
      new_value: { plan: updated?.plan || nextPlan, discord_mirror: mirror.mirrored ? mirror.discordId : null },
      ip_address: MW.getClientIP(req)
    });

    const mirrorNote = mirror.mirrored
      ? ` and applied to Discord user ${mirror.discordId}`
      : ' (no linked Discord account to sync to the bot)';
    res.json({ success: true, account: updated, message: `Account plan updated to ${nextPlan}${mirrorNote}` });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message || 'Failed to update account plan' });
  }
});

router.post('/accounts/:id/grant-premium', MW.requirePermission('accounts'), MW.adminOrAbove, MW.sensitiveActionLimiter, MW.auditLog('accounts'), async (req, res) => {
  try {
    const updated = await Q.setAccountPlan(req.params.id, 'pro', req.admin.email);
    let mirror = { mirrored: false, discordId: null };
    try { mirror = await mirrorAccountPlanToBot(updated, 'pro', req.admin.email); } catch (e) { console.warn('[Admin v4] grant-premium mirror failed:', e.message); }
    await Q.logAudit({ admin_id: req.admin.id, admin_email: req.admin.email, action: 'grant_premium', category: 'accounts', target_type: 'user', target_id: req.params.id, new_value: { plan: 'pro', discord_mirror: mirror.mirrored ? mirror.discordId : null }, ip_address: MW.getClientIP(req) });
    res.json({ success: true, message: mirror.mirrored ? `Pro plan granted and applied to Discord user ${mirror.discordId}` : 'Pro plan granted' });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to grant premium' });
  }
});

router.post('/accounts/:id/remove-premium', MW.requirePermission('accounts'), MW.adminOrAbove, MW.sensitiveActionLimiter, MW.auditLog('accounts'), async (req, res) => {
  try {
    const updated = await Q.setAccountPlan(req.params.id, 'free', req.admin.email);
    let mirror = { mirrored: false, discordId: null };
    try { mirror = await mirrorAccountPlanToBot(updated, 'free', req.admin.email); } catch (e) { console.warn('[Admin v4] remove-premium mirror failed:', e.message); }
    await Q.logAudit({ admin_id: req.admin.id, admin_email: req.admin.email, action: 'remove_premium', category: 'accounts', target_type: 'user', target_id: req.params.id, new_value: { plan: 'free', discord_mirror: mirror.mirrored ? mirror.discordId : null }, ip_address: MW.getClientIP(req) });
    res.json({ success: true, message: mirror.mirrored ? `Premium removed and applied to Discord user ${mirror.discordId}` : 'Premium removed' });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to remove premium' });
  }
});

// ── Discord-keyed plan grants ────────────────────────────────────────────────
// Writes into the bot's security_bot.db (manual_plan_grants / guild_subscriptions),
// which is what actually gates bot features and the Discord dashboard. Platform
// account plans (set-plan above) do NOT link to Discord IDs, so these routes are
// the correct way to grant Pro/Enterprise to a real Discord user or server.
router.post('/accounts/discord-grant', MW.requirePermission('accounts'), MW.adminOrAbove, MW.sensitiveActionLimiter, MW.requireConfirmation, MW.auditLog('accounts'), async (req, res) => {
  try {
    if (!_discordBotRef?.database?.setManualPlanGrant) {
      return res.status(503).json({ success: false, error: 'Discord bot database is not available' });
    }
    const scope = String(req.body?.scope || '').trim().toLowerCase();
    const targetId = String(req.body?.targetId || '').trim();
    const plan = normalizeUserPlan(req.body?.plan);
    if (!['user', 'guild'].includes(scope)) {
      return res.status(400).json({ success: false, error: 'Scope must be user or guild' });
    }
    if (!/^\d{5,25}$/.test(targetId)) {
      return res.status(400).json({ success: false, error: 'Target must be a valid Discord ID (5-25 digits)' });
    }
    if (!plan) {
      return res.status(400).json({ success: false, error: 'Plan must be free, pro, or enterprise' });
    }

    await _discordBotRef.database.setManualPlanGrant(scope, targetId, plan, req.admin.email);

    // Apply immediately: bust cached plan lookups.
    if (scope === 'user') {
      _discordBotRef.dashboard?.clearUserPlanCache?.(targetId);
    } else {
      // Guild grant may cover the owner's dashboard tier via getGuildPlan; clear
      // the owner's cache if we can resolve them.
      try {
        const guild = _discordBotRef.client?.guilds?.cache?.get(targetId);
        if (guild?.ownerId) _discordBotRef.dashboard?.clearUserPlanCache?.(guild.ownerId);
      } catch (_) { /* best-effort */ }
    }

    await Q.logAudit({
      admin_id: req.admin.id,
      admin_email: req.admin.email,
      action: 'discord_plan_grant',
      category: 'accounts',
      target_type: scope,
      target_id: targetId,
      new_value: { scope, plan },
      ip_address: MW.getClientIP(req)
    });

    res.json({ success: true, message: `Granted ${plan} to ${scope} ${targetId}` });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message || 'Failed to grant Discord plan' });
  }
});

router.post('/accounts/discord-revoke', MW.requirePermission('accounts'), MW.adminOrAbove, MW.sensitiveActionLimiter, MW.auditLog('accounts'), async (req, res) => {
  try {
    if (!_discordBotRef?.database?.setManualPlanGrant) {
      return res.status(503).json({ success: false, error: 'Discord bot database is not available' });
    }
    const scope = String(req.body?.scope || '').trim().toLowerCase();
    const targetId = String(req.body?.targetId || '').trim();
    if (!['user', 'guild'].includes(scope)) {
      return res.status(400).json({ success: false, error: 'Scope must be user or guild' });
    }
    if (!/^\d{5,25}$/.test(targetId)) {
      return res.status(400).json({ success: false, error: 'Target must be a valid Discord ID (5-25 digits)' });
    }

    // Setting to 'free' removes the manual grant (and clears any guild mirror).
    await _discordBotRef.database.setManualPlanGrant(scope, targetId, 'free', req.admin.email);

    if (scope === 'user') {
      _discordBotRef.dashboard?.clearUserPlanCache?.(targetId);
    } else {
      try {
        const guild = _discordBotRef.client?.guilds?.cache?.get(targetId);
        if (guild?.ownerId) _discordBotRef.dashboard?.clearUserPlanCache?.(guild.ownerId);
      } catch (_) { /* best-effort */ }
    }

    await Q.logAudit({
      admin_id: req.admin.id,
      admin_email: req.admin.email,
      action: 'discord_plan_revoke',
      category: 'accounts',
      target_type: scope,
      target_id: targetId,
      new_value: { scope, plan: 'free' },
      ip_address: MW.getClientIP(req)
    });

    res.json({ success: true, message: `Revoked plan for ${scope} ${targetId}` });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message || 'Failed to revoke Discord plan' });
  }
});

router.get('/accounts/servers/search', MW.requirePermission('accounts.server_lookup'), MW.adminOrAbove, MW.auditLog('accounts'), async (req, res) => {
  try {
    const role = String(req.admin.role || '').toLowerCase();
    if (!roleCanManageServers(role)) {
      return res.status(403).json({ success: false, error: 'Insufficient permissions for server lookup' });
    }

    const q = String(req.query.q || '').trim();
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    const offset = Number(req.query.offset) || 0;
    const data = await Q.searchServerAccounts({ q, limit, offset });
    res.json({ success: true, ...data });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to search servers' });
  }
});

router.get('/accounts/servers/:serverId', MW.requirePermission('accounts.server_lookup'), MW.adminOrAbove, MW.auditLog('accounts'), async (req, res) => {
  try {
    const serverId = String(req.params.serverId || '').trim();
    const row = await Q.getServerAccountById(serverId);
    if (row) return res.json({ success: true, server: row });

    // Fallback: the server may be live (bot is in it) but not yet recorded in
    // admin_server_accounts. Build a record from the bot's live guild cache and
    // its runtime subscription so the details panel works instead of 404ing.
    const guild = _discordBotRef?.client?.guilds?.cache?.get(serverId);
    if (guild) {
      let premiumPlan = null;
      let premiumActive = 0;
      try {
        const plan = _discordBotRef?.database?.getManualGuildPlan
          ? await _discordBotRef.database.getManualGuildPlan(serverId)
          : null;
        const sub = _discordBotRef?.database?.getGuildSubscription
          ? await _discordBotRef.database.getGuildSubscription(serverId)
          : null;
        premiumPlan = plan || sub?.plan || null;
        premiumActive = (premiumPlan && premiumPlan !== 'free') ? 1 : 0;
      } catch (_) { /* best-effort */ }

      return res.json({
        success: true,
        server: {
          server_id: serverId,
          server_name: String(guild.name || ''),
          owner_user_id: String(guild.ownerId || ''),
          member_count: Number(guild.memberCount || 0),
          bot_joined: 1,
          premium_active: premiumActive,
          premium_plan: premiumPlan,
          premium_expires_at: null,
          blocked: 0,
          blocked_reason: null,
          notes: null,
          updated_at: null,
          updated_by: null,
          source: 'discord',
        },
      });
    }

    return res.status(404).json({ success: false, error: 'Server not found' });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to load server details' });
  }
});

router.post('/accounts/servers/:serverId/sync', MW.requirePermission('accounts.server_lookup'), MW.adminOrAbove, MW.auditLog('accounts'), async (req, res) => {
  try {
    const { server_name, owner_user_id, bot_joined, notes } = req.body || {};
    const updated = await Q.upsertServerAccount({
      server_id: req.params.serverId,
      server_name,
      owner_user_id,
      bot_joined,
      notes,
      updated_by: req.admin.email,
    });
    res.json({ success: true, server: updated });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to sync server account' });
  }
});

router.post('/accounts/servers/:serverId/grant-premium', MW.requirePermission('accounts.server_premium'), MW.adminOrAbove, MW.sensitiveActionLimiter, MW.requireConfirmation, MW.auditLog('accounts'), async (req, res) => {
  try {
    const role = String(req.admin.role || '').toLowerCase();
    if (!['owner', 'coowner', 'admin'].includes(role)) {
      return res.status(403).json({ success: false, error: 'Insufficient permissions for premium management' });
    }

    const duration = String(req.body.duration || '').trim();
    const expiresAt = computePremiumExpiry(duration, req.body.customDate);
    const updated = await Q.setServerPremium({
      server_id: req.params.serverId,
      premium_active: true,
      premium_expires_at: expiresAt,
      premium_plan: duration,
      updated_by: req.admin.email,
    });

    await Q.logAudit({
      admin_id: req.admin.id,
      admin_email: req.admin.email,
      action: 'grant_server_premium',
      category: 'accounts',
      target_type: 'server',
      target_id: req.params.serverId,
      new_value: { duration, expiresAt },
      ip_address: MW.getClientIP(req),
    });

    res.json({ success: true, server: updated, message: 'Server premium granted' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message || 'Failed to grant server premium' });
  }
});

router.post('/accounts/servers/:serverId/remove-premium', MW.requirePermission('accounts.server_premium'), MW.adminOrAbove, MW.sensitiveActionLimiter, MW.requireConfirmation, MW.auditLog('accounts'), async (req, res) => {
  try {
    const role = String(req.admin.role || '').toLowerCase();
    if (!['owner', 'coowner', 'admin'].includes(role)) {
      return res.status(403).json({ success: false, error: 'Insufficient permissions for premium management' });
    }

    const updated = await Q.setServerPremium({
      server_id: req.params.serverId,
      premium_active: false,
      premium_expires_at: null,
      premium_plan: null,
      updated_by: req.admin.email,
    });

    await Q.logAudit({
      admin_id: req.admin.id,
      admin_email: req.admin.email,
      action: 'remove_server_premium',
      category: 'accounts',
      target_type: 'server',
      target_id: req.params.serverId,
      ip_address: MW.getClientIP(req),
    });

    res.json({ success: true, server: updated, message: 'Server premium removed' });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to remove server premium' });
  }
});

router.post('/accounts/servers/:serverId/block', MW.requirePermission('accounts.server_block'), MW.adminOrAbove, MW.sensitiveActionLimiter, MW.requireConfirmation, MW.auditLog('accounts'), async (req, res) => {
  try {
    const role = String(req.admin.role || '').toLowerCase();
    if (!['owner', 'coowner', 'admin'].includes(role)) {
      return res.status(403).json({ success: false, error: 'Insufficient permissions for server blocking' });
    }

    const reason = String(req.body.reason || '').trim() || 'Blocked by admin';
    const updated = await Q.setServerBlocked({
      server_id: req.params.serverId,
      blocked: true,
      blocked_reason: reason,
      updated_by: req.admin.email,
    });

    await Q.logAudit({
      admin_id: req.admin.id,
      admin_email: req.admin.email,
      action: 'block_server',
      category: 'accounts',
      target_type: 'server',
      target_id: req.params.serverId,
      new_value: { reason },
      ip_address: MW.getClientIP(req),
    });

    res.json({ success: true, server: updated, message: 'Server blocked' });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to block server' });
  }
});

router.post('/accounts/servers/:serverId/unblock', MW.requirePermission('accounts.server_block'), MW.adminOrAbove, MW.sensitiveActionLimiter, MW.requireConfirmation, MW.auditLog('accounts'), async (req, res) => {
  try {
    const role = String(req.admin.role || '').toLowerCase();
    if (!['owner', 'coowner', 'admin'].includes(role)) {
      return res.status(403).json({ success: false, error: 'Insufficient permissions for server unblocking' });
    }

    const updated = await Q.setServerBlocked({
      server_id: req.params.serverId,
      blocked: false,
      blocked_reason: null,
      updated_by: req.admin.email,
    });

    await Q.logAudit({
      admin_id: req.admin.id,
      admin_email: req.admin.email,
      action: 'unblock_server',
      category: 'accounts',
      target_type: 'server',
      target_id: req.params.serverId,
      ip_address: MW.getClientIP(req),
    });

    res.json({ success: true, server: updated, message: 'Server unblocked' });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to unblock server' });
  }
});

router.post('/accounts/:id/ban', MW.requirePermission('accounts'), MW.adminOrAbove, MW.sensitiveActionLimiter, MW.requireConfirmation, MW.auditLog('accounts'), async (req, res) => {
  try {
    await Q.banAccount(req.params.id);
    await Q.logAudit({ admin_id: req.admin.id, admin_email: req.admin.email, action: 'ban_account', category: 'accounts', target_type: 'user', target_id: req.params.id, ip_address: MW.getClientIP(req) });
    res.json({ success: true, message: 'Account banned' });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to ban account' });
  }
});

router.post('/accounts/:id/unban', MW.requirePermission('accounts'), MW.adminOrAbove, MW.sensitiveActionLimiter, MW.auditLog('accounts'), async (req, res) => {
  try {
    await Q.unbanAccount(req.params.id);
    await Q.logAudit({ admin_id: req.admin.id, admin_email: req.admin.email, action: 'unban_account', category: 'accounts', target_type: 'user', target_id: req.params.id, ip_address: MW.getClientIP(req) });
    res.json({ success: true, message: 'Account unbanned' });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to unban account' });
  }
});

router.post('/accounts/:id/reset-password', MW.requirePermission('accounts'), MW.ownerOrCoowner, MW.sensitiveActionLimiter, MW.requireConfirmation, MW.auditLog('accounts'), async (req, res) => {
  try {
    const tempPassword = crypto.randomBytes(12).toString('base64url');
    const hash = await hashPassword(tempPassword);
    await Q.resetAccountPassword(req.params.id, hash);
    await Q.logAudit({ admin_id: req.admin.id, admin_email: req.admin.email, action: 'reset_password', category: 'accounts', target_type: 'user', target_id: req.params.id, ip_address: MW.getClientIP(req) });
    res.json({ success: true, temporaryPassword: tempPassword, message: 'Password reset. Share this temporary password securely.' });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to reset password' });
  }
});

router.delete('/accounts/:id', MW.requirePermission('accounts'), MW.ownerOrCoowner, MW.sensitiveActionLimiter, MW.requireConfirmation, MW.auditLog('accounts'), async (req, res) => {
  try {
    await Q.deleteAccount(req.params.id);
    await Q.logAudit({ admin_id: req.admin.id, admin_email: req.admin.email, action: 'delete_account', category: 'accounts', target_type: 'user', target_id: req.params.id, ip_address: MW.getClientIP(req) });
    res.json({ success: true, message: 'Account deleted' });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to delete account' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
//  4) ROLES & ACCESS MANAGEMENT
// ═══════════════════════════════════════════════════════════════════════════════
router.get('/roles/admins', MW.requirePermission('roles'), MW.ownerOrCoowner, async (req, res) => {
  try {
    const admins = await Q.getAdminUsers();
    res.json({ success: true, admins });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to load admins' });
  }
});

router.get('/roles/definitions', MW.requirePermission('roles'), MW.ownerOrCoowner, async (req, res) => {
  try {
    const roles = await Q.getRoles();
    const permsMap = {};
    for (const role of roles) {
      permsMap[role.id] = await Q.getRolePermissions(role.id);
    }
    res.json({ success: true, roles, permissions: permsMap });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to load roles' });
  }
});

router.post('/roles/admins', MW.requirePermission('roles.create'), MW.ownerOrCoowner, MW.sensitiveActionLimiter, MW.requireConfirmation, MW.auditLog('roles'), async (req, res) => {
  try {
    const { email, password, role, display_name } = req.body;
    if (!email || !password) return res.status(400).json({ success: false, error: 'Email and password required' });
    if (password.length < 12) return res.status(400).json({ success: false, error: 'Password must be at least 12 characters' });

    const validRoles = ['helper', 'bug_tester', 'pr', 'mod', 'admin', 'coowner'];
    if (req.admin.role !== 'owner' && role === 'coowner') {
      return res.status(403).json({ success: false, error: 'Only owner can create co-owner accounts' });
    }
    if (!validRoles.includes(role)) return res.status(400).json({ success: false, error: 'Invalid role' });

    const hash = await hashPassword(password);
    const id = crypto.randomBytes(16).toString('hex');

    const db = require('../utils/database');
    await db.run(`
      INSERT INTO admins (id, email, password_hash, role, display_name, active, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 1, datetime('now'), datetime('now'))
    `, [id, email, hash, role, display_name || email.split('@')[0]]);

    await Q.logAudit({ admin_id: req.admin.id, admin_email: req.admin.email, action: 'create_admin', category: 'roles', target_type: 'admin', target_id: id, new_value: { email, role }, ip_address: MW.getClientIP(req) });
    res.json({ success: true, message: 'Admin account created', adminId: id });
  } catch (err) {
    if (err.message?.includes('UNIQUE')) return res.status(400).json({ success: false, error: 'Email already exists' });
    console.error('[Admin v4] Create admin error:', err);
    res.status(500).json({ success: false, error: 'Failed to create admin' });
  }
});

router.put('/roles/admins/:id', MW.requirePermission('roles.edit'), MW.ownerOrCoowner, MW.sensitiveActionLimiter, MW.requireConfirmation, MW.auditLog('roles'), async (req, res) => {
  try {
    const { role } = req.body;
    const target = await Q.getAdminById(req.params.id);
    if (!target) return res.status(404).json({ success: false, error: 'Admin not found' });

    const validRoles = Object.keys(ROLE_DEFINITIONS);
    if (!validRoles.includes(role)) return res.status(400).json({ success: false, error: 'Invalid role' });
    if (target.role === 'owner' || role === 'owner') {
      return res.status(403).json({ success: false, error: 'Owner transfer requires the dedicated recovery process' });
    }
    if (req.admin.role !== 'owner' && (target.role === 'coowner' || role === 'coowner')) {
      return res.status(403).json({ success: false, error: 'Only owner can modify co-owner access' });
    }

    await Q.updateAdminRole(req.params.id, role);
    await Q.logAudit({ admin_id: req.admin.id, admin_email: req.admin.email, action: 'change_role', category: 'roles', target_type: 'admin', target_id: req.params.id, old_value: { role: target.role }, new_value: { role }, ip_address: MW.getClientIP(req) });
    res.json({ success: true, message: `Role updated to ${role}` });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to update role' });
  }
});

router.delete('/roles/admins/:id', MW.requirePermission('roles.remove'), MW.ownerOnly, MW.sensitiveActionLimiter, MW.requireConfirmation, MW.auditLog('roles'), async (req, res) => {
  try {
    const target = await Q.getAdminById(req.params.id);
    if (!target) return res.status(404).json({ success: false, error: 'Admin not found' });
    if (target.role === 'owner') return res.status(403).json({ success: false, error: 'Cannot delete owner account' });
    if (target.id === req.admin.id) return res.status(400).json({ success: false, error: 'Cannot delete your own account' });

    await Q.deleteAdmin(req.params.id);
    await Q.logAudit({ admin_id: req.admin.id, admin_email: req.admin.email, action: 'delete_admin', category: 'roles', target_type: 'admin', target_id: req.params.id, old_value: { email: target.email, role: target.role }, ip_address: MW.getClientIP(req) });
    res.json({ success: true, message: 'Admin deleted' });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to delete admin' });
  }
});

router.put('/roles/permissions/:roleId', MW.requirePermission('roles.edit'), MW.ownerOnly, MW.sensitiveActionLimiter, MW.requireConfirmation, MW.auditLog('roles'), async (req, res) => {
  try {
    const { permissions } = req.body;
    if (!permissions || typeof permissions !== 'object') return res.status(400).json({ success: false, error: 'permissions object required' });
    const roleId = normalizeRole(req.params.roleId);
    if (!roleId) return res.status(400).json({ success: false, error: 'Invalid role' });

    for (const [perm, granted] of Object.entries(permissions)) {
      const capability = normalizeCapability(perm);
      if (!capability || typeof granted !== 'boolean') {
        return res.status(400).json({ success: false, error: 'Invalid capability update' });
      }
      await Q.setRolePermission(roleId, capability, granted);
    }
    res.json({ success: true, message: 'Permissions updated' });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to update permissions' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
//  5) APP UPDATES
// ═══════════════════════════════════════════════════════════════════════════════
router.post('/app-updates/signed-control', MW.requirePermission('app_updates'), MW.ownerOrCoowner, MW.sensitiveActionLimiter, MW.requireConfirmation, async (req, res) => {
  try {
    const update = await publishSignedRidgelineEnvelope(
      req.body?.envelope,
      req.body?.sourceCommit,
      req.admin.email,
      MW.getClientIP(req),
    );
    res.json({ success: true, releaseId: update.release_id, version: update.version });
  } catch (err) {
    res.status(400).json({ success: false, error: 'A newer valid signed release record is required' });
  }
});

router.get('/app-updates', MW.requirePermission('app_updates'), MW.modOrAbove, async (req, res) => {
  try {
    const data = await Q.getAppUpdates({
      limit: Number(req.query.limit) || 50,
      offset: Number(req.query.offset) || 0,
      app: req.query.app || undefined,
      channel: req.query.channel || undefined,
    });
    // Enrich with file info
    const enriched = data.map(u => {
      let versionDir = null;
      try { versionDir = path.join(UPDATES_DIR, normalizeVersion(u.version)); } catch { /* legacy invalid row */ }
      let files = [];
      if (versionDir && fs.existsSync(versionDir)) {
        files = fs.readdirSync(versionDir).map(f => {
          const stat = fs.statSync(path.join(versionDir, f));
          return { name: f, size: stat.size, uploaded: stat.mtime.toISOString() };
        });
      }
      return { ...u, files };
    });
    res.json({ success: true, updates: enriched });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to load updates' });
  }
});

router.get('/app-updates/telemetry', MW.requirePermission('app_updates'), MW.adminOrAbove, async (req, res) => {
  try {
    const version = typeof req.query.version === 'string' ? req.query.version : null;
    const summary = await Q.getAppUpdateEventSummary(version);
    res.json({ success: true, summary });
  } catch {
    res.status(500).json({ success: false, error: 'Failed to load update telemetry' });
  }
});

// Upload files for an update version
router.post('/app-updates/upload', MW.adminOrAbove, MW.requirePermission('app_updates'), MW.sensitiveActionLimiter, async (req, res, next) => {
  try {
    await prepareUpdateUploadStaging(UPDATE_STAGING_DIR);
    req.once('aborted', () => { void cleanupUpdateUploadRequest(req); });
    next();
  } catch (err) {
    console.error('[Admin v4] Update staging initialization failed:', err.message);
    res.status(503).json({ success: false, error: 'Secure upload staging is unavailable', code: 'staging_unavailable' });
  }
}, (req, res, next) => {
  uploadUpdate.array('files', UPDATE_MAX_FILES)(req, res, (err) => {
    if (err) {
      void cleanupUpdateUploadRequest(req);
      const isLimit = String(err.code || '').startsWith('LIMIT_') || err.code === 'request_too_large';
      const status = isLimit ? 413 : 400;
      void logUpdateUploadAttempt(req, 'rejected', isLimit ? 'upload_limit_exceeded' : 'multipart_rejected', req.files, req.body?.app, req.body?.version).catch(() => {});
      return res.status(status).json({
        success: false,
        error: isLimit ? 'Update upload exceeds an allowed limit' : 'Update upload could not be processed',
        code: isLimit ? 'upload_limit_exceeded' : 'multipart_rejected',
      });
    }
    next();
  });
}, async (req, res) => {
  let promoted = null;
  let existing = null;
  let app = null;
  let version = null;
  try {
    version = normalizeVersion(req.body?.version);
    if (!req.files || req.files.length === 0) {
      const error = new Error('No files uploaded');
      error.code = 'no_files';
      throw error;
    }

    existing = await db.get(`SELECT id, app, platform, download_url FROM app_updates WHERE version = ?`, [version]);
    app = String(existing?.app || req.body?.app || 'secure-guard').toLowerCase();
    const expectedHashes = parseExpectedHashes(req.body?.hashes);
    promoted = await promoteStagedUpdate({
      files: req.files,
      version,
      app,
      platform: existing?.platform || req.body?.platform,
      expectedHashes,
      stagingRoot: UPDATE_STAGING_DIR,
      targetRoot: UPDATES_DIR,
    });

    // Auto-generate download_url for the update record if it exists
    if (existing) {
      // Set download_url to our hosted files endpoint
      const baseUrl = req.protocol + '://' + req.get('host');
      await db.run(`UPDATE app_updates SET download_url = ? WHERE version = ?`,
        [`${baseUrl}/platform/api/updates/download/${version}`, version]);
    }

    await logUpdateUploadAttempt(req, 'accepted', 'validated_and_promoted', promoted.files, app, version);
    res.json({ success: true, files: promoted.files });
  } catch (err) {
    if (promoted?.version) {
      await removePromotedUpdate(UPDATES_DIR, promoted.version).catch(() => {});
      if (existing) {
        await db.run(`UPDATE app_updates SET download_url = ? WHERE id = ?`, [existing.download_url, existing.id]).catch(() => {});
      }
    } else {
      await cleanupUpdateUploadRequest(req);
    }
    const uploadError = publicUploadError(err);
    const reason = err.code === 'no_files' ? 'no_files' : uploadError.code;
    await logUpdateUploadAttempt(req, 'rejected', reason, req.files, app, version).catch(() => {});
    if (uploadError.status >= 500) console.error('[Admin v4] Update upload failed:', uploadError.code);
    res.status(err.code === 'no_files' ? 400 : uploadError.status).json({
      success: false,
      error: err.code === 'no_files' ? 'No files uploaded' : uploadError.message,
      code: reason,
    });
  }
});

// List files for a specific version
router.get('/app-updates/files/:version', MW.modOrAbove, MW.requirePermission('app_updates'), async (req, res) => {
  try {
    const versionDir = path.join(UPDATES_DIR, normalizeVersion(req.params.version));
    if (!fs.existsSync(versionDir)) return res.json({ success: true, files: [] });
    const files = fs.readdirSync(versionDir).map(f => {
      const stat = fs.statSync(path.join(versionDir, f));
      return { name: f, size: stat.size, uploaded: stat.mtime.toISOString() };
    });
    res.json({ success: true, files });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to list files' });
  }
});

// Delete a specific update file
router.delete('/app-updates/files/:version/:filename', MW.adminOrAbove, MW.requirePermission('app_updates'), MW.sensitiveActionLimiter, MW.auditLog('app_updates'), async (req, res) => {
  try {
    const version = normalizeVersion(req.params.version);
    const filename = path.basename(req.params.filename);
    if (filename !== req.params.filename || !/^[a-f0-9-]+(?:\.[a-z0-9]+){1,2}$/i.test(filename)) {
      return res.status(400).json({ success: false, error: 'Invalid update filename' });
    }
    const filePath = path.join(UPDATES_DIR, version, filename);
    if (!fs.existsSync(filePath)) return res.status(404).json({ success: false, error: 'File not found' });
    fs.unlinkSync(filePath);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to delete file' });
  }
});

router.post('/app-updates', MW.adminOrAbove, MW.requirePermission('app_updates'), MW.sensitiveActionLimiter, MW.auditLog('app_updates'), async (req, res) => {
  try {
    const { app, version, title, changelog, download_url, force_update, min_version, channel, platform, file_size } = req.body;
    if (!version || !title) return res.status(400).json({ success: false, error: 'Version and title are required' });
    if (!app) return res.status(400).json({ success: false, error: 'App name is required (ridgeline, secure-guard, secure-channel, secure-notes)' });

    const validApps = ['ridgeline', 'secure-guard', 'secure-channel', 'secure-notes'];
    if (!validApps.includes(app)) return res.status(400).json({ success: false, error: 'Invalid app. Must be: ridgeline, secure-guard, secure-channel, or secure-notes' });
    if (app === 'ridgeline') {
      return res.status(403).json({ success: false, error: 'Ridgeline releases must be produced by the signed release pipeline' });
    }

    if (!/^\d+\.\d+\.\d+$/.test(version)) {
      return res.status(400).json({ success: false, error: 'Version must be semantic (e.g., 2.1.0)' });
    }

    // Auto-detect download URL from uploaded files if not provided
    let finalDownloadUrl = download_url;
    if (!finalDownloadUrl) {
      const versionDir = path.join(UPDATES_DIR, version);
      if (fs.existsSync(versionDir) && fs.readdirSync(versionDir).length > 0) {
        const baseUrl = req.protocol + '://' + req.get('host');
        finalDownloadUrl = `${baseUrl}/platform/api/updates/download/${version}`;
      }
    }

    const id = crypto.randomBytes(16).toString('hex');
    const update = await Q.createAppUpdate({
      id, app, version, title, changelog,
      download_url: finalDownloadUrl, force_update: !!force_update, min_version,
      channel: channel === 'beta' ? 'beta' : 'stable',
      platform: platform || null,
      file_size: file_size || null,
      published_by: req.admin.email,
    });

    // Update current_app_version in config (per-app key)
    await Q.setConfig(`current_${app.replace(/-/g, '_')}_version`, version, req.admin.email);

    // Also push to updates table for /platform/update page
    try {
      const db = require('../utils/database');
      await db.run(`
        INSERT OR IGNORE INTO updates (id, title, version, type, content, created_by)
        VALUES (?, ?, ?, 'major', ?, ?)
      `, [id, `[${app}] ${title}`, version, changelog || '', req.admin.id]);
    } catch (e) { /* non-critical */ }

    await Q.logAudit({ admin_id: req.admin.id, admin_email: req.admin.email, action: 'push_app_update', category: 'app_updates', target_type: 'update', target_id: id, new_value: { app, version, title }, ip_address: MW.getClientIP(req) });
    res.json({ success: true, update });
  } catch (err) {
    if (err.message?.includes('UNIQUE')) return res.status(400).json({ success: false, error: 'Version already exists for this app' });
    console.error('[Admin v4] Create update error:', err);
    res.status(500).json({ success: false, error: 'Failed to create update' });
  }
});

router.delete('/app-updates/:id', MW.requirePermission('app_updates'), MW.ownerOrCoowner, MW.sensitiveActionLimiter, MW.requireConfirmation, MW.auditLog('app_updates'), async (req, res) => {
  try {
    // Get version to clean up files
    const update = await Q.getAppUpdateById(req.params.id);
    if (update?.app === 'ridgeline') {
      return res.status(409).json({ success: false, error: 'Ridgeline releases must be revoked with a newer signed release record' });
    }
    if (update) {
      const versionDir = path.join(UPDATES_DIR, update.version);
      if (fs.existsSync(versionDir)) {
        fs.rmSync(versionDir, { recursive: true, force: true });
      }
    }
    await Q.deleteAppUpdate(req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to delete update' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
//  5b) POLLS
// ═══════════════════════════════════════════════════════════════════════════════
router.get('/polls', MW.requirePermission('polls'), MW.modOrAbove, MW.auditLog('polls'), async (req, res) => {
  try {
    const status = req.query.status ? String(req.query.status).toLowerCase() : undefined;
    if (status && !POLL_STATUSES.includes(status)) {
      return res.status(400).json({ success: false, error: 'Invalid poll status filter' });
    }
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const offset = Number(req.query.offset) || 0;
    const data = await Q.getPolls({ status, limit, offset });
    res.json({ success: true, ...data });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to load polls' });
  }
});

router.get('/polls/:id', MW.requirePermission('polls'), MW.modOrAbove, MW.auditLog('polls'), async (req, res) => {
  try {
    const poll = await Q.getPollById(req.params.id);
    if (!poll) return res.status(404).json({ success: false, error: 'Poll not found' });
    res.json({ success: true, poll });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to load poll' });
  }
});

router.post('/polls', MW.requirePermission('polls'), MW.adminOrAbove, MW.sensitiveActionLimiter, MW.requireConfirmation, MW.auditLog('polls'), async (req, res) => {
  try {
    const role = String(req.admin.role || '').toLowerCase();
    const { title, description, type, status, options } = req.body || {};
    const optionList = Array.isArray(options) ? options.map(o => String(o || '').trim()).filter(Boolean) : [];

    if (!title || optionList.length < 2) {
      return res.status(400).json({ success: false, error: 'Poll title and at least 2 options are required' });
    }

    const requestedStatus = String(status || 'draft').toLowerCase();
    if (!POLL_STATUSES.includes(requestedStatus)) {
      return res.status(400).json({ success: false, error: 'Invalid poll status' });
    }

    const finalStatus = requestedStatus === 'published' && !roleCanPublishPolls(role)
      ? 'draft'
      : requestedStatus;

    const poll = await Q.createPoll({
      id: crypto.randomUUID(),
      title: String(title).trim(),
      description: description ? String(description).trim() : null,
      type: type ? String(type).trim() : 'feature',
      status: finalStatus,
      options: optionList,
      created_by: req.admin.id,
      updated_by: req.admin.id,
      published_by: finalStatus === 'published' ? req.admin.id : null,
    });

    await Q.logAudit({
      admin_id: req.admin.id,
      admin_email: req.admin.email,
      action: 'create_poll',
      category: 'polls',
      target_type: 'poll',
      target_id: poll.id,
      new_value: { status: finalStatus, title: poll.title },
      ip_address: MW.getClientIP(req),
    });

    res.json({ success: true, poll });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to create poll' });
  }
});

router.put('/polls/:id', MW.requirePermission('polls'), MW.adminOrAbove, MW.sensitiveActionLimiter, MW.requireConfirmation, MW.auditLog('polls'), async (req, res) => {
  try {
    const role = String(req.admin.role || '').toLowerCase();
    const existing = await Q.getPollById(req.params.id);
    if (!existing) return res.status(404).json({ success: false, error: 'Poll not found' });

    const patch = { ...req.body };
    if (patch.status) {
      patch.status = String(patch.status).toLowerCase();
      if (!POLL_STATUSES.includes(patch.status)) {
        return res.status(400).json({ success: false, error: 'Invalid poll status' });
      }
      if (patch.status === 'published' && !roleCanPublishPolls(role)) {
        return res.status(403).json({ success: false, error: 'Only owner/co-owner/admin can publish polls' });
      }
    }

    if (patch.options) {
      const optionList = Array.isArray(patch.options)
        ? patch.options.map(o => String(o || '').trim()).filter(Boolean)
        : [];
      if (optionList.length < 2) {
        return res.status(400).json({ success: false, error: 'At least 2 poll options are required' });
      }
      patch.options = optionList;
    }

    patch.updated_by = req.admin.id;
    if (patch.status === 'published') patch.published_by = req.admin.id;

    const poll = await Q.updatePoll(req.params.id, patch);
    res.json({ success: true, poll });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to update poll' });
  }
});

router.delete('/polls/:id', MW.requirePermission('polls'), MW.ownerOrCoowner, MW.sensitiveActionLimiter, MW.requireConfirmation, MW.auditLog('polls'), async (req, res) => {
  try {
    await Q.deletePoll(req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to delete poll' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
//  5bb) TASKS
// ═══════════════════════════════════════════════════════════════════════════════
router.get('/tasks', MW.requirePermission('tasks'), MW.helperOrAbove, MW.auditLog('tasks'), async (req, res) => {
  try {
    const status = req.query.status ? String(req.query.status).toLowerCase() : undefined;
    const assigned_role = req.query.assigned_role ? String(req.query.assigned_role).toLowerCase() : undefined;
    const task_type = req.query.task_type ? String(req.query.task_type).toLowerCase() : undefined;
    const severity = req.query.severity ? String(req.query.severity).toLowerCase() : undefined;
    const priority = req.query.priority ? String(req.query.priority).toLowerCase() : undefined;
    const date_from = req.query.date_from ? normalizedDate(String(req.query.date_from), 'Start date') : undefined;
    const date_to = req.query.date_to ? normalizedDate(String(req.query.date_to), 'End date') : undefined;
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const offset = Number(req.query.offset) || 0;

    if (status && !TASK_STATUSES.includes(status)) {
      return res.status(400).json({ success: false, error: 'Invalid task status filter' });
    }
    if (task_type && !TASK_TYPES.includes(task_type)) {
      return res.status(400).json({ success: false, error: 'Invalid task type filter' });
    }
    if (severity && !TASK_SEVERITIES.includes(severity)) {
      return res.status(400).json({ success: false, error: 'Invalid task severity filter' });
    }
    if (priority && !TASK_PRIORITIES.includes(priority)) {
      return res.status(400).json({ success: false, error: 'Invalid task priority filter' });
    }

    const data = await Q.getTasks({ status, assigned_role, task_type, severity, priority, date_from, date_to, limit, offset });
    const role = String(req.admin.role || '').toLowerCase();
    const visibleTasks = data.tasks.filter(t => canViewTaskForRole(req.admin, t));

    const dashboardTaskMap = {
      owner: ['all'],
      coowner: ['all'],
      admin: ['all'],
      mod: ['tickets', 'community moderation'],
      pr: ['platform_updates', 'announcements'],
      bug_tester: ['bug_reports', 'testing'],
      helper: ['support'],
    };

    res.json({
      success: true,
      tasks: visibleTasks,
      total: visibleTasks.length,
      role,
      dashboardTaskMap,
    });
  } catch (err) {
    sendInputFailure(res, err, 'Failed to load tasks');
  }
});

router.get('/tasks/:id', MW.requirePermission('tasks'), MW.helperOrAbove, MW.auditLog('tasks'), async (req, res) => {
  try {
    const task = await Q.getTaskById(req.params.id);
    if (!task) return res.status(404).json({ success: false, error: 'Task not found' });
    if (!canViewTaskForRole(req.admin, task)) {
      return res.status(403).json({ success: false, error: 'Insufficient permissions for this task' });
    }
    res.json({ success: true, task });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to load task' });
  }
});

router.post('/tasks/request', MW.requirePermission('tasks.request'), MW.helperOrAbove, MW.auditLog('tasks'), async (req, res) => {
  try {
    const taskInput = normalizeTaskPayload(req.body);

    const task = await Q.createTask({
      id: crypto.randomUUID(),
      ...taskInput,
      status: 'requested',
      requested_by: req.admin.id,
      created_by: req.admin.id,
    });

    await Q.addTaskComment({
      id: crypto.randomUUID(),
      task_id: task.id,
      admin_id: req.admin.id,
      admin_email: req.admin.email,
      comment: 'Task requested',
      old_status: null,
      new_status: 'requested',
    });

    res.json({ success: true, task });
  } catch (err) {
    sendInputFailure(res, err, 'Failed to request task');
  }
});

router.post('/tasks', MW.requirePermission('tasks.create'), MW.ownerOrCoowner, MW.sensitiveActionLimiter, MW.auditLog('tasks'), async (req, res) => {
  try {
    const taskInput = normalizeTaskPayload(req.body, { allowAssignment: true });
    await requireTaskAssignee(taskInput.assigned_user_id);

    const task = await Q.createTask({
      id: crypto.randomUUID(),
      ...taskInput,
      status: 'new',
      requested_by: req.admin.id,
      created_by: req.admin.id,
    });

    res.json({ success: true, task });
  } catch (err) {
    sendInputFailure(res, err, 'Failed to create task');
  }
});

router.post('/tasks/:id/approve', MW.requirePermission('tasks.assign'), MW.ownerOrCoowner, MW.sensitiveActionLimiter, MW.auditLog('tasks'), async (req, res) => {
  try {
    const task = await Q.getTaskById(req.params.id);
    if (!task) return res.status(404).json({ success: false, error: 'Task not found' });

    if (task.status !== 'requested') {
      return res.status(400).json({ success: false, error: 'Only requested tasks can be approved' });
    }

    const assignment = normalizeTaskPayload(req.body, { partial: true, allowAssignment: true });
    await requireTaskAssignee(assignment.assigned_user_id);

    const updated = await Q.updateTask(req.params.id, {
      status: 'approved',
      approved_by: req.admin.id,
      assigned_role: assignment.assigned_role || task.assigned_role,
      assigned_user_id: assignment.assigned_user_id || task.assigned_user_id,
      due_date: assignment.due_date || task.due_date,
    });

    await Q.addTaskComment({
      id: crypto.randomUUID(),
      task_id: task.id,
      admin_id: req.admin.id,
      admin_email: req.admin.email,
      comment: boundedText(req.body?.comment || '', 'Task comment', 4000) || 'Task approved',
      old_status: task.status,
      new_status: 'approved',
    });

    res.json({ success: true, task: updated });
  } catch (err) {
    sendInputFailure(res, err, 'Failed to approve task');
  }
});

router.post('/tasks/:id/assign', MW.requirePermission('tasks.assign'), MW.ownerOrCoowner, MW.sensitiveActionLimiter, MW.auditLog('tasks'), async (req, res) => {
  try {
    const task = await Q.getTaskById(req.params.id);
    if (!task) return res.status(404).json({ success: false, error: 'Task not found' });

    const assignment = normalizeTaskPayload(req.body, { partial: true, allowAssignment: true });
    const assigned_role = assignment.assigned_role || null;
    const assigned_user_id = assignment.assigned_user_id || null;
    if (!assigned_role && !assigned_user_id) {
      return res.status(400).json({ success: false, error: 'assigned_role or assigned_user_id is required' });
    }
    await requireTaskAssignee(assigned_user_id);

    const nextStatus = task.status === 'approved' ? 'open' : task.status;
    const updated = await Q.updateTask(req.params.id, { assigned_role, assigned_user_id, status: nextStatus });

    await Q.addTaskComment({
      id: crypto.randomUUID(),
      task_id: task.id,
      admin_id: req.admin.id,
      admin_email: req.admin.email,
      comment: boundedText(req.body?.comment || '', 'Task comment', 4000) || 'Task reassigned',
      old_status: task.status,
      new_status: nextStatus,
    });

    res.json({ success: true, task: updated });
  } catch (err) {
    sendInputFailure(res, err, 'Failed to assign task');
  }
});

router.put('/tasks/:id', MW.requirePermission('tasks'), MW.helperOrAbove, MW.auditLog('tasks'), async (req, res) => {
  try {
    const task = await Q.getTaskById(req.params.id);
    if (!task) return res.status(404).json({ success: false, error: 'Task not found' });
    if (!canViewTaskForRole(req.admin, task)) {
      return res.status(403).json({ success: false, error: 'Insufficient permissions for this task' });
    }

    const role = normalizeRole(req.admin.role);
    const privileged = ['owner', 'coowner'].includes(role);
    const patch = normalizeTaskPayload(req.body, { partial: true, allowAssignment: privileged });
    if (privileged) await requireTaskAssignee(patch.assigned_user_id);

    if (!privileged) {
      if (task.assigned_user_id && task.assigned_user_id !== req.admin.id && task.assigned_role !== role) {
        return res.status(403).json({ success: false, error: 'Only assigned members can edit this task' });
      }
      for (const field of ['title', 'description', 'task_type', 'severity', 'category', 'links', 'due_date']) {
        delete patch[field];
      }
    }

    const comment = boundedText(req.body?.comment || '', 'Task comment', 4000);
    const updated = await Q.updateTask(req.params.id, patch);

    if (comment) {
      await Q.addTaskComment({
        id: crypto.randomUUID(),
        task_id: task.id,
        admin_id: req.admin.id,
        admin_email: req.admin.email,
        comment,
        old_status: task.status,
        new_status: patch.status || task.status,
      });
    }

    res.json({ success: true, task: updated });
  } catch (err) {
    sendInputFailure(res, err, 'Failed to update task');
  }
});

router.post('/tasks/:id/comment', MW.requirePermission('tasks'), MW.helperOrAbove, MW.auditLog('tasks'), async (req, res) => {
  try {
    const task = await Q.getTaskById(req.params.id);
    if (!task) return res.status(404).json({ success: false, error: 'Task not found' });
    if (!canViewTaskForRole(req.admin, task)) {
      return res.status(403).json({ success: false, error: 'Insufficient permissions for this task' });
    }

    const comment = boundedText(req.body?.comment, 'Comment', 4000, { required: true });

    const row = await Q.addTaskComment({
      id: crypto.randomUUID(),
      task_id: task.id,
      admin_id: req.admin.id,
      admin_email: req.admin.email,
      comment,
      old_status: task.status,
      new_status: task.status,
    });
    res.json({ success: true, comment: row });
  } catch (err) {
    sendInputFailure(res, err, 'Failed to add task comment');
  }
});

router.delete('/tasks/:id', MW.requirePermission('tasks.delete'), MW.ownerOrCoowner, MW.sensitiveActionLimiter, MW.requireConfirmation, MW.auditLog('tasks'), async (req, res) => {
  try {
    await Q.deleteTask(req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to delete task' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
//  5c) SHOP CATALOG (Ridgeline)
// ═══════════════════════════════════════════════════════════════════════════════
router.get('/shop/items', MW.requirePermission('shop'), MW.modOrAbove, async (req, res) => {
  try {
    const includeUnpublished = req.query.includeUnpublished !== 'false';
    const app = req.query.app || 'ridgeline';
    const items = await Q.getShopProducts({
      app,
      includeUnpublished,
      limit: Math.min(Number(req.query.limit) || 200, 500),
      offset: Number(req.query.offset) || 0,
    });
    res.json({ success: true, items });
  } catch (err) {
    console.error('[Admin v4] Shop list error:', err);
    res.status(500).json({ success: false, error: 'Failed to load shop items' });
  }
});

router.post('/shop/items', MW.requirePermission('shop'), MW.adminOrAbove, MW.auditLog('shop'), async (req, res) => {
  try {
    const {
      app,
      slug,
      title,
      subtitle,
      description,
      image_url,
      badge,
      price_cents,
      currency,
      billing_type,
      stripe_price_id,
      features,
      sort_order,
      published,
    } = req.body || {};

    if (!title || typeof title !== 'string') {
      return res.status(400).json({ success: false, error: 'Title is required' });
    }

    const parsedPrice = Number(price_cents);
    if (!Number.isInteger(parsedPrice) || parsedPrice < 50) {
      return res.status(400).json({ success: false, error: 'price_cents must be an integer >= 50' });
    }

    const validBilling = ['one_time', 'month', 'year'];
    const billing = validBilling.includes(billing_type) ? billing_type : 'one_time';

    const id = crypto.randomBytes(16).toString('hex');
    const item = await Q.createShopProduct({
      id,
      app: app || 'ridgeline',
      slug,
      title,
      subtitle,
      description,
      image_url,
      badge,
      price_cents: parsedPrice,
      currency: (currency || 'usd').toLowerCase(),
      billing_type: billing,
      stripe_price_id,
      features: Array.isArray(features) ? features : [],
      sort_order: Number.isFinite(Number(sort_order)) ? Number(sort_order) : 0,
      published: !!published,
      published_by: req.admin.email,
      created_by: req.admin.email,
    });

    await Q.logAudit({
      admin_id: req.admin.id,
      admin_email: req.admin.email,
      action: 'create_shop_item',
      category: 'shop',
      target_type: 'shop_item',
      target_id: id,
      new_value: { title, price_cents: parsedPrice, billing_type: billing, published: !!published },
      ip_address: MW.getClientIP(req),
    });

    res.json({ success: true, item });
  } catch (err) {
    if (err.message?.includes('UNIQUE')) {
      return res.status(400).json({ success: false, error: 'Slug already exists' });
    }
    console.error('[Admin v4] Create shop item error:', err);
    res.status(500).json({ success: false, error: 'Failed to create shop item' });
  }
});

router.put('/shop/items/:id', MW.requirePermission('shop'), MW.adminOrAbove, MW.auditLog('shop'), async (req, res) => {
  try {
    const patch = { ...req.body };
    if (patch.price_cents !== undefined) {
      const parsedPrice = Number(patch.price_cents);
      if (!Number.isInteger(parsedPrice) || parsedPrice < 50) {
        return res.status(400).json({ success: false, error: 'price_cents must be an integer >= 50' });
      }
      patch.price_cents = parsedPrice;
    }

    if (patch.billing_type !== undefined) {
      const validBilling = ['one_time', 'month', 'year'];
      if (!validBilling.includes(patch.billing_type)) {
        return res.status(400).json({ success: false, error: 'billing_type must be one_time, month, or year' });
      }
    }

    const item = await Q.updateShopProduct(req.params.id, patch);
    if (!item) {
      return res.status(404).json({ success: false, error: 'Shop item not found' });
    }

    await Q.logAudit({
      admin_id: req.admin.id,
      admin_email: req.admin.email,
      action: 'update_shop_item',
      category: 'shop',
      target_type: 'shop_item',
      target_id: req.params.id,
      new_value: patch,
      ip_address: MW.getClientIP(req),
    });

    res.json({ success: true, item });
  } catch (err) {
    if (err.message?.includes('UNIQUE')) {
      return res.status(400).json({ success: false, error: 'Slug already exists' });
    }
    console.error('[Admin v4] Update shop item error:', err);
    res.status(500).json({ success: false, error: 'Failed to update shop item' });
  }
});

router.post('/shop/items/:id/publish', MW.requirePermission('shop'), MW.adminOrAbove, MW.auditLog('shop'), async (req, res) => {
  try {
    const published = !!req.body?.published;
    const item = await Q.setShopProductPublished(req.params.id, published, req.admin.email);
    if (!item) {
      return res.status(404).json({ success: false, error: 'Shop item not found' });
    }

    await Q.logAudit({
      admin_id: req.admin.id,
      admin_email: req.admin.email,
      action: published ? 'publish_shop_item' : 'unpublish_shop_item',
      category: 'shop',
      target_type: 'shop_item',
      target_id: req.params.id,
      new_value: { published },
      ip_address: MW.getClientIP(req),
    });

    res.json({ success: true, item });
  } catch (err) {
    console.error('[Admin v4] Publish shop item error:', err);
    res.status(500).json({ success: false, error: 'Failed to update publish state' });
  }
});

router.delete('/shop/items/:id', MW.requirePermission('shop'), MW.ownerOrCoowner, MW.sensitiveActionLimiter, MW.requireConfirmation, MW.auditLog('shop'), async (req, res) => {
  try {
    await Q.deleteShopProduct(req.params.id);

    await Q.logAudit({
      admin_id: req.admin.id,
      admin_email: req.admin.email,
      action: 'delete_shop_item',
      category: 'shop',
      target_type: 'shop_item',
      target_id: req.params.id,
      ip_address: MW.getClientIP(req),
    });

    res.json({ success: true });
  } catch (err) {
    console.error('[Admin v4] Delete shop item error:', err);
    res.status(500).json({ success: false, error: 'Failed to delete shop item' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
//  5b) SERVER — Local introspection only. No SSH, no remote exec, no shell input.
//  This admin process IS the production server (192.168.50.173), so we report
//  on ourselves via os.* and bounded systemctl/df calls with hardcoded args.
// ═══════════════════════════════════════════════════════════════════════════════
const { execFile } = require('child_process');
const os = require('os');

// Allow-list of services we will report on. Hardcoded to prevent injection.
const DARKLOCK_SERVICES = [
  'darklock-bot',
  'darklock-platform',
  'darklock-ids',
  'darklock-notes',
  'darklock-relay',
];

function execFileP(cmd, args, timeout = 5000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 256 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

function fmtBytes(b) {
  if (!b || b < 0) return '0 B';
  const u = ['B','KB','MB','GB','TB'];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return `${b.toFixed(1)} ${u[i]}`;
}

function fmtUptime(seconds) {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

// GET /server/status — local OS metrics (uptime, load, memory, disk)
router.get('/server/status', MW.requirePermission('server'), MW.adminOrAbove, async (req, res) => {
  try {
    const totalMem = os.totalmem();
    const freeMem  = os.freemem();
    const usedMem  = totalMem - freeMem;
    const load = os.loadavg();

    // Bounded df call with hardcoded args — no shell, no user input.
    let disk = null;
    const dfResult = await execFileP('df', ['-Pk', '/']);
    if (dfResult.ok) {
      const lines = dfResult.stdout.trim().split('\n');
      const parts = (lines[1] || '').split(/\s+/);
      if (parts.length >= 5) {
        const totalKb = Number(parts[1]) || 0;
        const usedKb  = Number(parts[2]) || 0;
        disk = {
          total: totalKb * 1024,
          used:  usedKb * 1024,
          totalHuman: fmtBytes(totalKb * 1024),
          usedHuman:  fmtBytes(usedKb * 1024),
          pct: totalKb > 0 ? Math.round((usedKb / totalKb) * 100) : 0,
        };
      }
    }

    res.json({
      success: true,
      server: {
        hostname: os.hostname(),
        platform: `${os.type()} ${os.release()}`,
        arch:     os.arch(),
        node:     process.version,
        uptime:   fmtUptime(os.uptime()),
        uptimeSeconds: Math.floor(os.uptime()),
        processUptime: fmtUptime(process.uptime()),
        cpus:     os.cpus().length,
        loadAvg:  { '1m': load[0], '5m': load[1], '15m': load[2] },
        memory:   {
          total: totalMem, used: usedMem, free: freeMem,
          totalHuman: fmtBytes(totalMem),
          usedHuman:  fmtBytes(usedMem),
          pct: Math.round((usedMem / totalMem) * 100),
        },
        disk,
      },
    });
  } catch (err) {
    console.error('[Admin v4] Server status error:', err);
    res.status(500).json({ success: false, error: 'Failed to gather server status' });
  }
});

// GET /server/services — systemctl status for the allow-listed darklock units.
// systemctl show/is-active are unprivileged on systemd — safe to call as user.
router.get('/server/services', MW.requirePermission('server'), MW.adminOrAbove, async (req, res) => {
  try {
    const results = await Promise.all(DARKLOCK_SERVICES.map(async (name) => {
      const [isActive, show] = await Promise.all([
        execFileP('systemctl', ['is-active', name], 3000),
        execFileP('systemctl', [
          'show', name,
          '--property=ActiveState,SubState,LoadState,MainPID,ActiveEnterTimestamp,Description',
          '--no-pager',
        ], 3000),
      ]);

      const props = {};
      for (const line of (show.stdout || '').split('\n')) {
        const idx = line.indexOf('=');
        if (idx > 0) props[line.slice(0, idx)] = line.slice(idx + 1);
      }

      return {
        name,
        description: props.Description || name,
        active:      (isActive.stdout || '').trim() || 'unknown',
        state:       props.ActiveState || 'unknown',
        sub:         props.SubState || '',
        mainPid:     props.MainPID && props.MainPID !== '0' ? props.MainPID : null,
        activeSince: props.ActiveEnterTimestamp || null,
        loadState:   props.LoadState || 'unknown',
      };
    }));
    res.json({ success: true, services: results });
  } catch (err) {
    console.error('[Admin v4] Server services error:', err);
    res.status(500).json({ success: false, error: 'Failed to query services' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
//  6) BUG REPORTS
// ═══════════════════════════════════════════════════════════════════════════════
router.get('/bug-reports', MW.requirePermission('bug_reports'), MW.helperOrAbove, async (req, res) => {
  try {
    const { source, status, severity, assigned_to, limit, offset } = req.query;
    if (source && !BUG_REPORT_SOURCES.has(String(source))) {
      return res.status(400).json({ success: false, error: 'Invalid report source' });
    }
    if (status && !BUG_REPORT_STATUSES.has(String(status))) {
      return res.status(400).json({ success: false, error: 'Invalid report status' });
    }
    if (severity && !BUG_REPORT_SEVERITIES.has(String(severity))) {
      return res.status(400).json({ success: false, error: 'Invalid report severity' });
    }
    const requestedLimit = Number.parseInt(limit, 10);
    const requestedOffset = Number.parseInt(offset, 10);
    const assignedTo = assigned_to ? boundedText(String(assigned_to), 'Assignee', 128) : undefined;
    const data = await Q.getBugReports({
      source,
      status,
      severity,
      assigned_to: assignedTo,
      limit: Number.isFinite(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 100) : 50,
      offset: Number.isFinite(requestedOffset) ? Math.max(requestedOffset, 0) : 0,
    });
    res.json({ success: true, ...data });
  } catch (err) {
    sendInputFailure(res, err, 'Failed to load bug reports');
  }
});

router.post('/bug-reports', MW.requirePermission('bug_reports'), MW.helperOrAbove, MW.auditLog('bug_reports'), async (req, res) => {
  try {
    const reportInput = normalizeBugSubmission(req.body);
    const report = await Q.createBugReport({
      ...reportInput,
      source: 'admin',
      reporter: req.admin.name || req.admin.id,
      email: req.admin.email,
      user_agent: boundedText(req.get('user-agent') || '', 'User agent', 500),
      ip_address: MW.getClientIP(req),
    });
    res.status(201).json({ success: true, report });
  } catch (err) {
    sendInputFailure(res, err, 'Failed to create bug report');
  }
});

router.get('/bug-reports/assignees', MW.requirePermission('bug_reports.assign'), MW.adminOrAbove, async (req, res) => {
  try {
    const assignees = await Q.getBugReportAssignees();
    res.json({ success: true, assignees: assignees || [] });
  } catch (_) {
    res.status(500).json({ success: false, error: 'Failed to load bug report assignees' });
  }
});

router.get('/bug-reports/:id', MW.requirePermission('bug_reports'), MW.helperOrAbove, async (req, res) => {
  try {
    if (!/^\d+$/.test(req.params.id)) {
      return res.status(400).json({ success: false, error: 'Invalid report identifier' });
    }
    const report = await Q.getBugReportById(req.params.id);
    if (!report) return res.status(404).json({ success: false, error: 'Report not found' });
    res.json({ success: true, report });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to load report' });
  }
});

router.put('/bug-reports/:id', MW.requirePermission('bug_reports.manage'), MW.helperOrAbove, MW.auditLog('bug_reports'), async (req, res) => {
  try {
    if (!/^\d+$/.test(req.params.id)) {
      return res.status(400).json({ success: false, error: 'Invalid report identifier' });
    }
    const report = await Q.getBugReportById(req.params.id);
    if (!report) return res.status(404).json({ success: false, error: 'Report not found' });

    const role = normalizeRole(req.admin.role);
    const canAssign = ['owner', 'coowner', 'admin'].includes(role);
    const isAssignedTester = role === 'bug_tester'
      && [req.admin.id, req.admin.email].includes(report.assigned_to);
    if (!canAssign && !isAssignedTester) {
      return res.status(403).json({ success: false, error: 'Only assigned bug testers can update this report' });
    }

    const hasUpdate = ['status', 'internal_notes', 'assigned_to', 'severity']
      .some(field => Object.prototype.hasOwnProperty.call(req.body || {}, field));
    if (!hasUpdate) {
      return res.status(400).json({ success: false, error: 'No supported report changes supplied' });
    }

    if (!canAssign && (req.body.assigned_to !== undefined || req.body.severity !== undefined)) {
      return res.status(403).json({ success: false, error: 'Assigned bug testers cannot change assignment or severity' });
    }

    const status = req.body.status === undefined ? null : String(req.body.status).trim().toLowerCase();
    const severity = req.body.severity === undefined ? null : String(req.body.severity).trim().toLowerCase();
    if (status !== null && !BUG_REPORT_STATUSES.has(status)) {
      return res.status(400).json({ success: false, error: 'Invalid report status' });
    }
    if (severity !== null && !BUG_REPORT_SEVERITIES.has(severity)) {
      return res.status(400).json({ success: false, error: 'Invalid report severity' });
    }
    const internal_notes = req.body.internal_notes === undefined
      ? null
      : (boundedText(req.body.internal_notes || '', 'Internal notes', 8000) || '');
    let assigned_to = null;
    if (req.body.assigned_to !== undefined) {
      assigned_to = boundedText(req.body.assigned_to || '', 'Assignee', 128) || '';
      if (assigned_to) {
        const assignee = await Q.getAdminById(assigned_to);
        if (!assignee || !assignee.active || !hasCapability(assignee.role, 'bug_reports')) {
          return res.status(400).json({ success: false, error: 'Selected assignee cannot access bug reports' });
        }
      }
    }
    const updated = await Q.updateBugReport(req.params.id, { status, internal_notes, assigned_to, severity });
    res.json({ success: true, report: updated });
  } catch (err) {
    sendInputFailure(res, err, 'Failed to update report');
  }
});

router.post('/bug-reports/:id/comments', MW.requirePermission('bug_reports'), MW.helperOrAbove, MW.auditLog('bug_reports'), async (req, res) => {
  try {
    if (!/^\d+$/.test(req.params.id)) {
      return res.status(400).json({ success: false, error: 'Invalid report identifier' });
    }
    const report = await Q.getBugReportById(req.params.id);
    if (!report) return res.status(404).json({ success: false, error: 'Report not found' });
    const comment = boundedText(req.body?.comment, 'Comment', 4000, { required: true });
    const row = await Q.addBugReportComment({
      id: crypto.randomUUID(),
      bug_report_id: Number(req.params.id),
      admin_id: req.admin.id,
      admin_email: req.admin.email,
      comment,
    });
    res.status(201).json({ success: true, comment: row });
  } catch (err) {
    sendInputFailure(res, err, 'Failed to add bug report comment');
  }
});

router.delete('/bug-reports/:id', MW.requirePermission('bug_reports.delete'), MW.adminOrAbove, MW.sensitiveActionLimiter, MW.requireConfirmation, MW.auditLog('bug_reports'), async (req, res) => {
  try {
    if (!/^\d+$/.test(req.params.id)) {
      return res.status(400).json({ success: false, error: 'Invalid report identifier' });
    }
    await Q.deleteBugReport(req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to delete report' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
//  7) SYSTEM LOGS (AUDIT TRAIL)
// ═══════════════════════════════════════════════════════════════════════════════
router.get('/audit-logs', MW.requirePermission('system_logs'), MW.helperOrAbove, async (req, res) => {
  try {
    const { category, search, limit, offset } = req.query;
    const logs = await Q.getAuditLogs({ category, search, limit: Number(limit) || 100, offset: Number(offset) || 0 });
    res.json({ success: true, logs });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to load logs' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
//  8) SECURITY SETTINGS
// ═══════════════════════════════════════════════════════════════════════════════
router.get('/security', MW.requirePermission('security'), MW.adminOrAbove, async (req, res) => {
  try {
    const config = await Q.getConfig();
    const sessions = await Q.getActiveSessions();
    
    // Get actual maintenance state from maintenance_state table
    const maintenanceState = await db.get(`SELECT * FROM maintenance_state WHERE scope = ?`, ['darklock_site']);
    
    res.json({
      success: true,
      maintenanceMode:     maintenanceState?.enabled === 1,
      maintenanceMessage:  maintenanceState?.message || '',
      registrationEnabled: config.registration_enabled?.value !== 'false',
      emailVerification:   config.email_verification?.value === 'true',
      activeSessions:      sessions?.count || 0,
      lockdownLevel:       config.lockdown_level?.value || null,
    });
  } catch (err) {
    console.error('[Admin v4] Security get error:', err);
    res.status(500).json({ success: false, error: 'Failed to load security settings' });
  }
});

router.post('/security/maintenance', MW.requirePermission('security'), MW.adminOrAbove, MW.auditLog('security'), async (req, res) => {
  try {
    const { enabled, message } = req.body;
    const now = new Date().toISOString();
    
    // Update the actual maintenance_state table for darklock_site scope
    const scope = 'darklock_site';
    const existing = await db.get(`SELECT id FROM maintenance_state WHERE scope = ?`, [scope]);
    
    if (!existing) {
      const id = crypto.randomUUID();
      await db.run(`INSERT INTO maintenance_state (id, scope, enabled, admin_bypass, title, message) VALUES (?, ?, ?, 1, ?, ?)`, 
        [id, scope, enabled ? 1 : 0, 'Scheduled Maintenance', message || 'We\'ll be back shortly']);
    } else {
      await db.run(`UPDATE maintenance_state SET enabled = ?, message = COALESCE(?, message), updated_by = ?, updated_at = ? WHERE scope = ?`,
        [enabled ? 1 : 0, message || null, req.admin.id, now, scope]);
    }
    
    await Q.logAudit({ admin_id: req.admin.id, admin_email: req.admin.email, action: enabled ? 'enable_maintenance' : 'disable_maintenance', category: 'security', ip_address: MW.getClientIP(req) });
    res.json({ success: true, message: enabled ? 'Maintenance mode enabled' : 'Maintenance mode disabled' });
  } catch (err) {
    console.error('[Admin v4] Security maintenance error:', err);
    res.status(500).json({ success: false, error: 'Failed to update maintenance' });
  }
});

router.post('/security/force-logout', MW.requirePermission('security'), MW.ownerOrCoowner, MW.sensitiveActionLimiter, MW.requireConfirmation, MW.auditLog('security'), async (req, res) => {
  try {
    await Q.forceLogoutAllUsers();
    await Q.logAudit({ admin_id: req.admin.id, admin_email: req.admin.email, action: 'force_logout_all', category: 'security', ip_address: MW.getClientIP(req) });
    res.json({ success: true, message: 'All user sessions terminated' });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to force logout' });
  }
});

router.post('/security/toggle-registration', MW.requirePermission('security'), MW.ownerOrCoowner, MW.auditLog('security'), async (req, res) => {
  try {
    const { enabled } = req.body;
    await Q.setConfig('registration_enabled', String(!!enabled), req.admin.email);
    await Q.logAudit({ admin_id: req.admin.id, admin_email: req.admin.email, action: enabled ? 'enable_registration' : 'disable_registration', category: 'security', ip_address: MW.getClientIP(req) });
    res.json({ success: true, message: enabled ? 'Registration enabled' : 'Registration disabled' });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to toggle registration' });
  }
});

router.post('/security/toggle-email-verification', MW.requirePermission('security'), MW.ownerOrCoowner, MW.auditLog('security'), async (req, res) => {
  try {
    const { enabled } = req.body;
    await Q.setConfig('email_verification', String(!!enabled), req.admin.email);
    res.json({ success: true, message: enabled ? 'Email verification enabled' : 'Email verification disabled' });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to toggle verification' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
//  LOCKDOWN CONTROLS
// ─────────────────────────────────────────────────────────────────────────────
const { exec, spawn } = require('child_process');
const DARKLOCK_ROOT = '/mnt/nvme/discord-bot';

function runCmd(cmd) {
  return new Promise((resolve) => {
    exec(cmd, { cwd: DARKLOCK_ROOT }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout, stderr });
    });
  });
}

function spawnDetached(cmd, args, logFile) {
  try {
    const out = fs.openSync(`${DARKLOCK_ROOT}/${logFile}`, 'a');
    const p = spawn(cmd, args, { detached: true, stdio: ['ignore', out, out], cwd: DARKLOCK_ROOT, env: process.env });
    p.unref();
  } catch (e) { console.error('[Lockdown] spawn failed:', cmd, e.message); }
}

// POST /security/lockdown  — activate soft / medium / hard lockdown
router.post('/security/lockdown', MW.requirePermission('security'), MW.ownerOrCoowner, MW.auditLog('security'), async (req, res) => {
  try {
    const { level } = req.body;
    if (!['soft', 'medium', 'hard'].includes(level)) {
      return res.status(400).json({ success: false, error: 'Invalid lockdown level. Use soft, medium, or hard.' });
    }

    const now = new Date().toISOString();
    const scope = 'darklock_site';
    const messages = {
      soft:   'Scheduled maintenance in progress. We\'ll be back shortly.',
      medium: 'Platform undergoing security lockdown. Services temporarily offline.',
      hard:   'Emergency lockdown active. All services are offline.',
    };

    // 1. Enable maintenance mode (all levels)
    const existing = await db.get(`SELECT id FROM maintenance_state WHERE scope = ?`, [scope]);
    if (!existing) {
      const id = crypto.randomUUID();
      await db.run(`INSERT INTO maintenance_state (id, scope, enabled, admin_bypass, title, message) VALUES (?, ?, 1, 1, 'Lockdown', ?)`, [id, scope, messages[level]]);
    } else {
      await db.run(`UPDATE maintenance_state SET enabled = 1, message = ?, updated_by = ?, updated_at = ? WHERE scope = ?`, [messages[level], req.admin.id, now, scope]);
    }

    // 2. Force logout all users + disable registration (medium + hard)
    if (level === 'medium' || level === 'hard') {
      await Q.forceLogoutAllUsers();
      await Q.setConfig('registration_enabled', 'false', req.admin.email);
    }

    // 3. Stop Discord bot (medium + hard)
    if (level === 'medium' || level === 'hard') {
      await runCmd('pkill -f "node src/bot.js" || true');
    }

    // 4. Stop hardware bridges + guard (hard only)
    if (level === 'hard') {
      await runCmd('pkill -f "pico_guild_display/pico_bridge\|pico_led_bridge\|elegoo_bridge\|hardware_controller" || true');
      await runCmd('pkill -f "guard-v2\|guard.*rust\|guard.*watchdog" || true');
    }

    // Save current lockdown level so release knows what to restart
    await Q.setConfig('lockdown_level', level, req.admin.email);

    await Q.logAudit({ admin_id: req.admin.id, admin_email: req.admin.email, action: `lockdown_${level}`, category: 'security', ip_address: MW.getClientIP(req) });
    res.json({ success: true, message: `${level.charAt(0).toUpperCase() + level.slice(1)} lockdown activated.`, level });
  } catch (err) {
    console.error('[Admin v4] Lockdown error:', err);
    res.status(500).json({ success: false, error: 'Lockdown failed: ' + err.message });
  }
});

// POST /security/lockdown/release  — lift lockdown and restore services
router.post('/security/lockdown/release', MW.requirePermission('security'), MW.ownerOrCoowner, MW.auditLog('security'), async (req, res) => {
  try {
    const config = await Q.getConfig();
    const level = config.lockdown_level?.value || 'soft';
    const now = new Date().toISOString();
    const scope = 'darklock_site';

    // 1. Disable maintenance mode
    await db.run(`UPDATE maintenance_state SET enabled = 0, updated_by = ?, updated_at = ? WHERE scope = ?`, [req.admin.id, now, scope]);

    // 2. Re-enable registration
    await Q.setConfig('registration_enabled', 'true', req.admin.email);

    // 3. Restart Discord bot (medium + hard)
    if (level === 'medium' || level === 'hard') {
      spawnDetached('node', ['src/bot.js'], 'logs/bot.log');
    }

    // 4. Restart hardware bridges (hard only)
    if (level === 'hard') {
      setTimeout(() => {
        spawnDetached('python3', ['hardware/pico_guild_display/pico_bridge.py'], 'logs/pico_guild.log');
        spawnDetached('python3', ['hardware/pico_led_bridge.py'], 'logs/pico_led.log');
        spawnDetached('python3', ['hardware/elegoo_guild_display/elegoo_bridge.py'], 'logs/elegoo_bridge.log');
        spawnDetached('python3', ['hardware_controller.py'], 'logs/hardware.log');
      }, 2000);
    }

    // 5. Clear lockdown state
    await Q.setConfig('lockdown_level', '', req.admin.email);

    await Q.logAudit({ admin_id: req.admin.id, admin_email: req.admin.email, action: 'lockdown_release', category: 'security', ip_address: MW.getClientIP(req) });
    res.json({ success: true, message: 'Lockdown released. Services are coming back online.' });
  } catch (err) {
    console.error('[Admin v4] Release lockdown error:', err);
    res.status(500).json({ success: false, error: 'Failed to release lockdown: ' + err.message });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
//  9) PLATFORM SETTINGS
// ═══════════════════════════════════════════════════════════════════════════════
router.get('/settings', MW.requirePermission('settings'), MW.modOrAbove, async (req, res) => {
  try {
    const config = await Q.getConfig();
    res.json({ success: true, config });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to load settings' });
  }
});

router.put('/settings/:key', MW.requirePermission('settings'), MW.adminOrAbove, MW.auditLog('settings'), async (req, res) => {
  try {
    const { value } = req.body;
    if (value === undefined) return res.status(400).json({ success: false, error: 'value is required' });
    await Q.setConfig(req.params.key, value, req.admin.email);
    await Q.logAudit({ admin_id: req.admin.id, admin_email: req.admin.email, action: 'update_setting', category: 'settings', target_type: 'config', target_id: req.params.key, new_value: { value }, ip_address: MW.getClientIP(req) });
    res.json({ success: true, message: `Setting ${req.params.key} updated` });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to update setting' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
//  10) THEMES
// ═══════════════════════════════════════════════════════════════════════════════
router.get('/themes', MW.requirePermission('settings'), MW.modOrAbove, async (req, res) => {
  try {
    const themeManager = require('../utils/theme-manager');
    const themes = themeManager.getAllThemes();
    const active = await themeManager.getActiveTheme();
    const holidayRanges = themeManager.getHolidayRanges();
    res.json({
      success: true,
      themes,
      activeTheme: active.name,
      autoHoliday: active.autoHoliday,
      currentHoliday: active.currentHoliday || null,
      holidayRanges
    });
  } catch (err) {
    console.error('[Admin v4] Themes error:', err);
    res.status(500).json({ success: false, error: 'Failed to load themes' });
  }
});

router.post('/themes/set', MW.requirePermission('settings'), MW.adminOrAbove, MW.auditLog('themes'), async (req, res) => {
  try {
    const { theme } = req.body;
    if (!theme) return res.status(400).json({ success: false, error: 'Theme name is required' });
    const themeManager = require('../utils/theme-manager');
    await themeManager.setTheme(theme);
    await Q.logAudit({ admin_id: req.admin.id, admin_email: req.admin.email, action: 'change_theme', category: 'themes', target_type: 'theme', target_id: theme, ip_address: MW.getClientIP(req) });
    res.json({ success: true, message: `Theme changed to ${theme}` });
  } catch (err) {
    console.error('[Admin v4] Set theme error:', err);
    res.status(500).json({ success: false, error: err.message || 'Failed to set theme' });
  }
});

router.post('/themes/auto-holiday', MW.requirePermission('settings'), MW.adminOrAbove, MW.auditLog('themes'), async (req, res) => {
  try {
    const { enabled } = req.body;
    const themeManager = require('../utils/theme-manager');
    await themeManager.setAutoHolidayThemes(!!enabled);
    await Q.logAudit({ admin_id: req.admin.id, admin_email: req.admin.email, action: enabled ? 'enable_auto_theme' : 'disable_auto_theme', category: 'themes', ip_address: MW.getClientIP(req) });
    res.json({ success: true, message: enabled ? 'Auto holiday themes enabled' : 'Auto holiday themes disabled' });
  } catch (err) {
    console.error('[Admin v4] Auto holiday error:', err);
    res.status(500).json({ success: false, error: 'Failed to update auto holiday setting' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
//  11) MAINTENANCE
// ═══════════════════════════════════════════════════════════════════════════════
router.get('/maintenance', MW.requirePermission('maintenance'), MW.modOrAbove, async (req, res) => {
  try {
    const db = require('../utils/database');
    const states = await db.all(`SELECT * FROM maintenance_state ORDER BY scope`).catch(() => []);
    // Ensure we have all 3 scopes
    const scopes = ['darklock_site', 'bot_dashboard', 'discord_bot'];
    const result = {};
    for (const scope of scopes) {
      const state = states.find(s => s.scope === scope);
      result[scope] = state || { scope, enabled: 0, title: 'Scheduled Maintenance', subtitle: "We'll be back shortly", message: '', scheduled_start: null, scheduled_end: null, admin_bypass: 1, apply_localhost: 0, bypass_ips: '[]', discord_announce: 0, status_updates: '[]' };
    }
    res.json({ success: true, scopes: result });
  } catch (err) {
    console.error('[Admin v4] Maintenance get error:', err);
    res.status(500).json({ success: false, error: 'Failed to load maintenance state' });
  }
});

router.post('/maintenance/update', MW.requirePermission('maintenance'), MW.adminOrAbove, MW.auditLog('maintenance'), async (req, res) => {
  try {
    console.log('[Admin v4] Maintenance update called with body:', JSON.stringify(req.body));
    const db = require('../utils/database');
    const { scope, enabled, title, subtitle, message, scheduledEnd, adminBypass, applyLocalhost, bypassIps } = req.body;
    console.log('[Admin v4] Parsed values - scope:', scope, '| enabled:', enabled);
    if (!scope) return res.status(400).json({ success: false, error: 'Scope is required' });

    const validScopes = ['darklock_site', 'bot_dashboard', 'discord_bot'];
    if (!validScopes.includes(scope)) return res.status(400).json({ success: false, error: 'Invalid scope' });

    const now = new Date().toISOString();

    // Ensure scope row exists
    const existing = await db.get(`SELECT id FROM maintenance_state WHERE scope = ?`, [scope]);
    console.log('[Admin v4] Existing maintenance row:', existing ? 'found' : 'not found');
    if (!existing) {
      const id = require('crypto').randomUUID();
      console.log('[Admin v4] Creating new maintenance row for scope:', scope);
      await db.run(`INSERT INTO maintenance_state (id, scope, enabled, admin_bypass) VALUES (?, ?, 0, 1)`, [id, scope]);
    }

    console.log('[Admin v4] Updating maintenance_state - enabled:', enabled, '→', enabled !== undefined ? (enabled ? 1 : 0) : null);
    await db.run(`
      UPDATE maintenance_state SET
        enabled = COALESCE(?, enabled),
        title = COALESCE(?, title),
        subtitle = COALESCE(?, subtitle),
        message = COALESCE(?, message),
        scheduled_end = COALESCE(?, scheduled_end),
        admin_bypass = COALESCE(?, admin_bypass),
        apply_localhost = COALESCE(?, apply_localhost),
        bypass_ips = COALESCE(?, bypass_ips),
        updated_by = ?,
        updated_at = ?
      WHERE scope = ?
    `, [
      enabled !== undefined ? (enabled ? 1 : 0) : null,
      title || null,
      subtitle || null,
      message || null,
      scheduledEnd || null,
      adminBypass !== undefined ? (adminBypass ? 1 : 0) : null,
      applyLocalhost !== undefined ? (applyLocalhost ? 1 : 0) : null,
      bypassIps ? JSON.stringify(bypassIps) : null,
      req.admin.id,
      now,
      scope
    ]);

    console.log('[Admin v4] Database UPDATE completed successfully');
    const action = enabled === true ? 'enable_maintenance' : enabled === false ? 'disable_maintenance' : 'update_maintenance';
    await Q.logAudit({ admin_id: req.admin.id, admin_email: req.admin.email, action, category: 'maintenance', target_type: 'scope', target_id: scope, ip_address: MW.getClientIP(req) });

    console.log('[Admin v4] Maintenance update success - sending response');
    res.json({ success: true, message: `Maintenance ${scope} updated` });
  } catch (err) {
    console.error('[Admin v4] Maintenance update error:', err);
    res.status(500).json({ success: false, error: 'Failed to update maintenance' });
  }
});

router.post('/maintenance/toggle-all', MW.requirePermission('maintenance'), MW.adminOrAbove, MW.auditLog('maintenance'), async (req, res) => {
  try {
    const db = require('../utils/database');
    const { enabled, title, message } = req.body;
    const now = new Date().toISOString();

    for (const scope of ['darklock_site', 'bot_dashboard']) {
      const existing = await db.get(`SELECT id FROM maintenance_state WHERE scope = ?`, [scope]);
      if (!existing) {
        const id = require('crypto').randomUUID();
        await db.run(`INSERT INTO maintenance_state (id, scope, enabled, admin_bypass) VALUES (?, ?, 0, 1)`, [id, scope]);
      }
      await db.run(`UPDATE maintenance_state SET enabled = ?, title = COALESCE(?, title), message = COALESCE(?, message), updated_by = ?, updated_at = ? WHERE scope = ?`,
        [enabled ? 1 : 0, title || null, message || null, req.admin.id, now, scope]);
    }

    await Q.logAudit({ admin_id: req.admin.id, admin_email: req.admin.email, action: enabled ? 'enable_maintenance_all' : 'disable_maintenance_all', category: 'maintenance', ip_address: MW.getClientIP(req) });
    res.json({ success: true, message: enabled ? 'All maintenance enabled' : 'All maintenance disabled' });
  } catch (err) {
    console.error('[Admin v4] Toggle all error:', err);
    res.status(500).json({ success: false, error: 'Failed to toggle maintenance' });
  }
});

// ── Analytics sub-router ────────────────────────────────────────────────────────
const analyticsRoutes = require('./analytics-routes');
router.use('/analytics', MW.requirePermission('analytics'), MW.auditLog('analytics'), analyticsRoutes);

// ── Tickets sub-router ─────────────────────────────────────────────────────────
const ticketRoutes = require('./tickets-routes');
router.use('/tickets', MW.requirePermission('tickets'), ticketRoutes);

module.exports = router;
module.exports.setDiscordBot = setDiscordBot;
