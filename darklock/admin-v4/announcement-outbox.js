'use strict';

const db = require('../utils/database');

const ALLOWED_CATEGORIES = new Set(['update', 'bug fix', 'security', 'announcement', 'maintenance']);

function cleanText(value, maxLength) {
  return String(value || '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLength);
}

function normalizeOutboxPayload(input = {}) {
  const id = cleanText(input.id || input.announcementId, 128);
  const title = cleanText(input.title, 256);
  const content = cleanText(input.content, 12000);
  const categoryValue = cleanText(input.category, 32).toLowerCase();
  const category = ALLOWED_CATEGORIES.has(categoryValue) ? categoryValue : 'update';
  const version = cleanText(input.version, 80) || null;
  const publishedBy = cleanText(input.publishedBy, 128) || null;
  const parsedPublishedAt = Date.parse(input.publishedAt || '');

  if (!/^[a-zA-Z0-9_-]{8,128}$/.test(id)) throw new TypeError('Invalid announcement identifier');
  if (!title) throw new TypeError('Announcement title is required');
  if (!content) throw new TypeError('Announcement content is required');

  return {
    id,
    title,
    content,
    category,
    priority: category === 'security' ? 'critical' : 'normal',
    version,
    publishedBy,
    publishedAt: Number.isFinite(parsedPublishedAt)
      ? new Date(parsedPublishedAt).toISOString()
      : new Date().toISOString()
  };
}

async function enqueuePublishedAnnouncement(input) {
  const payload = normalizeOutboxPayload(input);
  const now = Date.now();
  await db.run(`
    INSERT INTO platform_announcement_outbox (
      announcement_id, payload_json, status, attempt_count, next_attempt_at,
      lease_expires_at, last_error, updated_at, completed_at
    ) VALUES (?, ?, 'pending', 0, ?, NULL, NULL, datetime('now'), NULL)
    ON CONFLICT(announcement_id) DO UPDATE SET
      payload_json = excluded.payload_json,
      status = CASE
        WHEN platform_announcement_outbox.status = 'completed' THEN 'completed'
        ELSE 'pending'
      END,
      next_attempt_at = CASE
        WHEN platform_announcement_outbox.status = 'completed'
          THEN platform_announcement_outbox.next_attempt_at
        ELSE excluded.next_attempt_at
      END,
      lease_expires_at = NULL,
      last_error = NULL,
      updated_at = datetime('now')
  `, [payload.id, JSON.stringify(payload), now]);
  return { queued: true, announcementId: payload.id, priority: payload.priority };
}

async function cancelPublishedAnnouncement(announcementId) {
  const id = cleanText(announcementId, 128);
  if (!/^[a-zA-Z0-9_-]{8,128}$/.test(id)) return { canceled: false };
  const result = await db.run(`
    UPDATE platform_announcement_outbox
    SET status = 'canceled', lease_expires_at = NULL, updated_at = datetime('now')
    WHERE announcement_id = ? AND status <> 'completed'
  `, [id]);
  return { canceled: Number(result?.changes || 0) > 0 };
}

module.exports = {
  cancelPublishedAnnouncement,
  enqueuePublishedAnnouncement,
  normalizeOutboxPayload
};
