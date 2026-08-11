'use strict';

const fs = require('fs');
const path = require('path');

describe('dashboard settings write contract', () => {
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'dashboard', 'dashboard.js'),
    'utf8',
  );
  const method = source.slice(
    source.indexOf('async updateGuildSettings(req, res)'),
    source.indexOf('/**\n     * Start the HTTP server'),
  );

  test('fails closed when the canonical configuration service is unavailable', () => {
    expect(method).toContain("return res.status(503).json({ error: 'Configuration service is unavailable' })");
  });

  test('suppresses the database heuristic event for the transactional config write', () => {
    expect(method).toMatch(/UPDATE guild_configs SET[\s\S]*?values,\s*\{ suppressConfigEvents: true \}/);
  });

  test('records and emits each real change under one mutation without a synthetic bulk event', () => {
    expect(method).toContain('const mutationId = crypto.randomUUID()');
    expect(method).toContain('await configService.saveHistory(guildId, actorId, key, oldValue, newValue)');
    expect(method).toContain("{ mutationId, historyRecorded: true, source: 'Dashboard' }");
    expect(method).not.toContain("'bulk_update'");
  });
});
