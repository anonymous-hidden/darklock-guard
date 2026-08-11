'use strict';

const fs = require('fs');
const path = require('path');
const {
  assertCanPublishAnnouncement,
  canPublishAnnouncement,
  isPublishTransition,
  normalizeAnnouncementStatus,
} = require('../darklock/admin-v4/announcement-policy');

describe('admin announcement publication policy', () => {
  test('defaults missing status to a private draft and rejects unknown states', () => {
    expect(normalizeAnnouncementStatus(undefined)).toBe('draft');
    expect(normalizeAnnouncementStatus(' PUBLISHED ')).toBe('published');
    expect(() => normalizeAnnouncementStatus('scheduled')).toThrow('Invalid status');
  });

  test.each(['owner', 'coowner', 'admin', 'pr'])(
    'allows the explicitly authorized %s role to publish',
    (role) => expect(canPublishAnnouncement(role)).toBe(true),
  );

  test.each(['moderator', 'developer', 'bug_tester', 'helper', '', null])(
    'denies publication for %s',
    (role) => {
      expect(canPublishAnnouncement(role)).toBe(false);
      let error;
      try {
        assertCanPublishAnnouncement(role);
      } catch (caught) {
        error = caught;
      }
      expect(error).toMatchObject({ status: 403 });
    },
  );

  test('identifies only the first transition into published state', () => {
    expect(isPublishTransition('draft', 'published')).toBe(true);
    expect(isPublishTransition('archived', 'published')).toBe(true);
    expect(isPublishTransition('published', 'published')).toBe(false);
    expect(isPublishTransition('draft', 'archived')).toBe(false);
  });

  test('admin UI sends an explicit draft or published status', () => {
    const html = fs.readFileSync(
      path.join(__dirname, '..', 'darklock', 'admin-v4', 'views', 'dashboard.html'),
      'utf8',
    );
    expect(html).toContain("submitAnnouncement('draft')");
    expect(html).toContain("submitAnnouncement('published')");
    expect(html).toContain('JSON.stringify({ title, content, version, visibility, category, pinned, status })');
    expect(html).toContain('Critical security notice');
    expect(html).toContain('guild delivery queued');
  });
});
