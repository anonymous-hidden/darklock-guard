'use strict';

// Quarantined from src/dashboard/dashboard.js. These routes used the customer
// dashboard JWT role as an admin authorization decision and wrote to a second,
// incompatible bug_reports table. The canonical implementation is the public
// intake in darklock/admin-v4/public-bug-reports.js and the capability-gated
// management API in darklock/admin-v4/routes.js.

function registerLegacyBugReportRoutes(app, dashboard, darklockDb) {
    app.get('/api/admin/bug-reports', dashboard.authenticateToken.bind(dashboard), async (req, res) => {
        if (!req.user || (req.user.role !== 'admin' && req.user.role !== 'owner')) {
            return res.status(403).json({ error: 'Admin access required' });
        }
        const reports = await darklockDb.all('SELECT * FROM bug_reports ORDER BY timestamp DESC');
        return res.json({ reports: reports || [] });
    });

    app.put('/api/admin/bug-reports/:id', dashboard.authenticateToken.bind(dashboard), async (req, res) => {
        if (!req.user || (req.user.role !== 'admin' && req.user.role !== 'owner')) {
            return res.status(403).json({ error: 'Admin access required' });
        }
        await darklockDb.run(
            'UPDATE bug_reports SET status = ? WHERE id = ?',
            [req.body.status, req.params.id]
        );
        return res.json({ success: true });
    });

    app.post('/api/bug-report', async (req, res) => {
        const { title, severity, category, description, expected, actual, discord_server, contact } = req.body;
        if (!title || !severity || !category || !description) {
            return res.status(400).json({ error: 'Missing required fields' });
        }
        await dashboard.bot.database.run(`
            INSERT INTO bug_reports
                (title, severity, category, description, expected_behavior,
                 actual_behavior, discord_server, contact, created_at, status)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), 'open')
        `, [
            title,
            severity,
            category,
            description,
            expected || null,
            actual || null,
            discord_server || null,
            contact || null,
        ]);
        return res.json({ success: true });
    });
}

module.exports = { registerLegacyBugReportRoutes };
