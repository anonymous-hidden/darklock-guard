'use strict';

const fs = require('fs');
const path = require('path');

const pollsSource = fs.readFileSync(
    path.join(__dirname, '..', 'darklock', 'routes', 'polls.js'),
    'utf8'
);
const pollsViewSource = fs.readFileSync(
    path.join(__dirname, '..', 'darklock', 'views', 'polls.html'),
    'utf8'
);

describe('poll API authorization', () => {
    test('poll administration uses canonical capabilities and explicit confirmation', () => {
        expect(pollsSource).not.toContain('async function requireAdmin');
        expect(pollsSource).toContain("adminMiddleware.requirePermission('polls')");
        expect(pollsSource).toContain('adminMiddleware.adminOrAbove');
        expect(pollsSource).toContain('adminMiddleware.ownerOrCoowner');
        expect(pollsSource.match(/adminMiddleware\.requireConfirmation/g)?.length).toBe(2);
        expect(pollsSource).toContain("adminMiddleware.auditLog('polls')");
        expect(pollsSource).toContain("req.admin.id, now, now");
    });

    test('customer authentication checks the live server-side session and account', () => {
        expect(pollsSource).toContain('db.getSessionByJti(decoded.jti)');
        expect(pollsSource).toContain('db.getUserById(decoded.userId)');
        expect(pollsSource).toContain('Number(user.active) !== 1');
        expect(pollsSource).not.toContain('decoded.email');
    });

    test('votes and the legacy poll client send the correct CSRF tokens', () => {
        expect(pollsSource).toContain("router.post('/polls/:id/vote', requirePlatformAuth, csrfProtection");
        expect(pollsSource).toContain("router.use(csrfCookie)");
        expect(pollsViewSource).toContain("'X-CSRF-Token': getCookie('_csrf_token')");
        expect(pollsViewSource).toContain("'X-CSRF-Token': getCookie('csrf_token')");
        expect(pollsViewSource).toContain('options, confirm: true');
    });
});
