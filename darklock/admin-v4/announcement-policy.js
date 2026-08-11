'use strict';

const ANNOUNCEMENT_STATUSES = new Set(['draft', 'published', 'archived']);
const ANNOUNCEMENT_PUBLISH_ROLES = new Set(['owner', 'coowner', 'admin', 'pr']);

function normalizeAnnouncementStatus(value, fallback = 'draft') {
  const status = String(value || fallback).trim().toLowerCase();
  if (!ANNOUNCEMENT_STATUSES.has(status)) {
    const error = new Error('Invalid status for platform update');
    error.code = 'INVALID_ANNOUNCEMENT_STATUS';
    error.status = 400;
    throw error;
  }
  return status;
}

function canPublishAnnouncement(role) {
  return ANNOUNCEMENT_PUBLISH_ROLES.has(String(role || '').trim().toLowerCase());
}

function assertCanPublishAnnouncement(role) {
  if (!canPublishAnnouncement(role)) {
    const error = new Error('Insufficient permissions to publish platform updates');
    error.code = 'ANNOUNCEMENT_PUBLISH_FORBIDDEN';
    error.status = 403;
    throw error;
  }
}

function isPublishTransition(previousStatus, nextStatus) {
  return String(previousStatus || '').toLowerCase() !== 'published'
    && String(nextStatus || '').toLowerCase() === 'published';
}

module.exports = {
  ANNOUNCEMENT_PUBLISH_ROLES,
  ANNOUNCEMENT_STATUSES,
  assertCanPublishAnnouncement,
  canPublishAnnouncement,
  isPublishTransition,
  normalizeAnnouncementStatus,
};
