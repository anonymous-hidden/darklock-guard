'use strict';

const crypto = require('crypto');

const TICKET_ID_RE = /^HELP-[A-F0-9]{6}-\d{8}$/;
const STATUSES = new Set(['open', 'in_progress', 'resolved', 'closed']);
const PRIORITIES = new Set(['low', 'normal', 'high', 'urgent']);
const CATEGORIES = new Set([
    'bug_report',
    'feature_request',
    'account_issue',
    'moderation_help',
    'security_help',
    'general_question'
]);

class HelpTicketSystem {
    constructor(database, logger) {
        this.database = database;
        this.logger = logger;
        this._initializePromise = null;
    }

    async initialize() {
        if (!this._initializePromise) {
            this._initializePromise = (async () => {
                if (!this.database?.get || !this.database?.run) {
                    throw new Error('Help ticket database is unavailable');
                }
                const ticketsTable = await this.database.get(
                    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'help_tickets'"
                );
                const messagesTable = await this.database.get(
                    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'help_ticket_messages'"
                );
                if (!ticketsTable || !messagesTable) {
                    throw new Error('Help ticket schema is missing; run pending migrations');
                }
                return true;
            })();
        }
        return this._initializePromise;
    }

    _guildId(value) {
        const guildId = String(value || '').trim();
        if (!/^\d{16,20}$/.test(guildId)) throw new Error('A valid guild ID is required');
        return guildId;
    }

    _ticketId(value) {
        const ticketId = String(value || '').trim().toUpperCase();
        if (!TICKET_ID_RE.test(ticketId)) throw new Error('Invalid help ticket ID');
        return ticketId;
    }

    _limit(value, fallback = 50) {
        const parsed = Number(value);
        return Number.isInteger(parsed) ? Math.min(Math.max(parsed, 1), 100) : fallback;
    }

    _text(value, label, min, max) {
        const text = String(value || '').trim();
        if (text.length < min || text.length > max) {
            throw new Error(`${label} must be between ${min} and ${max} characters`);
        }
        return text;
    }

    async createTicket(userId, guildId, category, subject, description, priority = 'normal') {
        try {
            await this.initialize();
            const scopedGuildId = this._guildId(guildId);
            const cleanUserId = String(userId || '').trim();
            if (!/^\d{16,20}$/.test(cleanUserId)) throw new Error('A valid user ID is required');
            const cleanCategory = String(category || '').trim().toLowerCase();
            if (!CATEGORIES.has(cleanCategory)) throw new Error('Invalid help ticket category');
            const cleanPriority = String(priority || 'normal').trim().toLowerCase();
            if (!PRIORITIES.has(cleanPriority)) throw new Error('Invalid help ticket priority');

            const ticketId = this.generateTicketId();
            const id = crypto.randomUUID();
            await this.database.run(
                `INSERT INTO help_tickets (id, ticket_id, user_id, guild_id, category, subject, description, priority)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    id,
                    ticketId,
                    cleanUserId,
                    scopedGuildId,
                    cleanCategory,
                    this._text(subject, 'Subject', 5, 100),
                    this._text(description, 'Description', 10, 4000),
                    cleanPriority
                ]
            );
            this.logger?.info(`Help ticket created: ${ticketId} for guild ${scopedGuildId}`);
            return { id, ticketId };
        } catch (error) {
            this.logger?.error('Failed to create help ticket:', error);
            return null;
        }
    }

    async getTicket(guildId, ticketId) {
        try {
            await this.initialize();
            return await this.database.get(
                'SELECT * FROM help_tickets WHERE guild_id = ? AND ticket_id = ?',
                [this._guildId(guildId), this._ticketId(ticketId)]
            );
        } catch (error) {
            this.logger?.error('Failed to get help ticket:', error);
            return null;
        }
    }

    async getTicketsByStatus(guildId, status, limit = 50) {
        try {
            await this.initialize();
            const cleanStatus = String(status || '').trim().toLowerCase();
            if (!STATUSES.has(cleanStatus)) throw new Error('Invalid help ticket status');
            return await this.database.all(
                'SELECT * FROM help_tickets WHERE guild_id = ? AND status = ? ORDER BY created_at DESC LIMIT ?',
                [this._guildId(guildId), cleanStatus, this._limit(limit)]
            );
        } catch (error) {
            this.logger?.error('Failed to get help tickets by status:', error);
            return [];
        }
    }

    async getTicketsByCategory(guildId, category, limit = 50) {
        try {
            await this.initialize();
            const cleanCategory = String(category || '').trim().toLowerCase();
            if (!CATEGORIES.has(cleanCategory)) throw new Error('Invalid help ticket category');
            return await this.database.all(
                'SELECT * FROM help_tickets WHERE guild_id = ? AND category = ? ORDER BY created_at DESC LIMIT ?',
                [this._guildId(guildId), cleanCategory, this._limit(limit)]
            );
        } catch (error) {
            this.logger?.error('Failed to get help tickets by category:', error);
            return [];
        }
    }

    async getAllTickets(guildId, limit = 100) {
        try {
            await this.initialize();
            return await this.database.all(
                'SELECT * FROM help_tickets WHERE guild_id = ? ORDER BY created_at DESC LIMIT ?',
                [this._guildId(guildId), this._limit(limit, 100)]
            );
        } catch (error) {
            this.logger?.error('Failed to get help tickets:', error);
            return [];
        }
    }

    async updateTicketStatus(guildId, ticketId, status, response = null) {
        try {
            await this.initialize();
            const cleanStatus = String(status || '').trim().toLowerCase();
            if (!STATUSES.has(cleanStatus)) throw new Error('Invalid help ticket status');
            const scopedGuildId = this._guildId(guildId);
            const scopedTicketId = this._ticketId(ticketId);
            const cleanResponse = response === null || response === undefined || response === ''
                ? null
                : this._text(response, 'Response', 1, 4000);
            const resolvedAt = ['resolved', 'closed'].includes(cleanStatus) ? 'CURRENT_TIMESTAMP' : 'NULL';
            const result = await this.database.run(
                `UPDATE help_tickets
                 SET status = ?, response = COALESCE(?, response), updated_at = CURRENT_TIMESTAMP, resolved_at = ${resolvedAt}
                 WHERE guild_id = ? AND ticket_id = ?`,
                [cleanStatus, cleanResponse, scopedGuildId, scopedTicketId]
            );
            return Number(result?.changes) === 1;
        } catch (error) {
            this.logger?.error('Failed to update help ticket status:', error);
            return false;
        }
    }

    async assignTicket(guildId, ticketId, adminId) {
        try {
            await this.initialize();
            const cleanAdminId = String(adminId || '').trim();
            if (!cleanAdminId || cleanAdminId.length > 128) throw new Error('Invalid assignee');
            const result = await this.database.run(
                `UPDATE help_tickets SET assigned_to = ?, updated_at = CURRENT_TIMESTAMP
                 WHERE guild_id = ? AND ticket_id = ?`,
                [cleanAdminId, this._guildId(guildId), this._ticketId(ticketId)]
            );
            return Number(result?.changes) === 1;
        } catch (error) {
            this.logger?.error('Failed to assign help ticket:', error);
            return false;
        }
    }

    async addTicketMessage(guildId, ticketId, userId, content, isAdmin = false) {
        try {
            await this.initialize();
            const ticket = await this.getTicket(guildId, ticketId);
            if (!ticket) return false;
            const cleanUserId = String(userId || '').trim();
            if (!cleanUserId || cleanUserId.length > 128) throw new Error('Invalid message author');
            const result = await this.database.run(
                `INSERT INTO help_ticket_messages (ticket_id, user_id, content, is_admin)
                 VALUES (?, ?, ?, ?)`,
                [ticket.ticket_id, cleanUserId, this._text(content, 'Message', 1, 2000), isAdmin ? 1 : 0]
            );
            return Number(result?.changes) === 1;
        } catch (error) {
            this.logger?.error('Failed to add help ticket message:', error);
            return false;
        }
    }

    async getTicketMessages(guildId, ticketId) {
        try {
            await this.initialize();
            return await this.database.all(
                `SELECT m.* FROM help_ticket_messages m
                 INNER JOIN help_tickets t ON t.ticket_id = m.ticket_id
                 WHERE t.guild_id = ? AND t.ticket_id = ?
                 ORDER BY m.created_at ASC`,
                [this._guildId(guildId), this._ticketId(ticketId)]
            );
        } catch (error) {
            this.logger?.error('Failed to get help ticket messages:', error);
            return [];
        }
    }

    async getTicketsByUser(guildId, userId, limit = 50) {
        try {
            await this.initialize();
            const cleanUserId = String(userId || '').trim();
            if (!/^\d{16,20}$/.test(cleanUserId)) throw new Error('A valid user ID is required');
            return await this.database.all(
                `SELECT * FROM help_tickets
                 WHERE guild_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT ?`,
                [this._guildId(guildId), cleanUserId, this._limit(limit)]
            );
        } catch (error) {
            this.logger?.error('Failed to get user help tickets:', error);
            return [];
        }
    }

    async getTicketStats(guildId) {
        try {
            await this.initialize();
            const stats = await this.database.get(
                `SELECT COUNT(*) AS total,
                        SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) AS open_count,
                        SUM(CASE WHEN status = 'in_progress' THEN 1 ELSE 0 END) AS in_progress_count,
                        SUM(CASE WHEN status = 'resolved' THEN 1 ELSE 0 END) AS resolved_count,
                        SUM(CASE WHEN status = 'closed' THEN 1 ELSE 0 END) AS closed_count
                 FROM help_tickets WHERE guild_id = ?`,
                [this._guildId(guildId)]
            );
            return stats || { total: 0, open_count: 0, in_progress_count: 0, resolved_count: 0, closed_count: 0 };
        } catch (error) {
            this.logger?.error('Failed to get help ticket stats:', error);
            return { total: 0, open_count: 0, in_progress_count: 0, resolved_count: 0, closed_count: 0 };
        }
    }

    async updateTicketPriority(guildId, ticketId, priority) {
        try {
            await this.initialize();
            const cleanPriority = String(priority || '').trim().toLowerCase();
            if (!PRIORITIES.has(cleanPriority)) throw new Error('Invalid help ticket priority');
            const result = await this.database.run(
                `UPDATE help_tickets SET priority = ?, updated_at = CURRENT_TIMESTAMP
                 WHERE guild_id = ? AND ticket_id = ?`,
                [cleanPriority, this._guildId(guildId), this._ticketId(ticketId)]
            );
            return Number(result?.changes) === 1;
        } catch (error) {
            this.logger?.error('Failed to update help ticket priority:', error);
            return false;
        }
    }

    async addTicketNote(guildId, ticketId, adminId, note) {
        try {
            await this.initialize();
            const ticket = await this.getTicket(guildId, ticketId);
            if (!ticket) return false;
            const cleanAdminId = String(adminId || '').trim();
            if (!cleanAdminId || cleanAdminId.length > 128) throw new Error('Invalid note author');
            const result = await this.database.run(
                `INSERT INTO help_ticket_messages (ticket_id, user_id, content, is_admin)
                 VALUES (?, ?, ?, 2)`,
                [ticket.ticket_id, cleanAdminId, `[INTERNAL NOTE] ${this._text(note, 'Note', 1, 2000)}`]
            );
            return Number(result?.changes) === 1;
        } catch (error) {
            this.logger?.error('Failed to add help ticket note:', error);
            return false;
        }
    }

    async deleteTicket(guildId, ticketId) {
        const scopedGuildId = this._guildId(guildId);
        const scopedTicketId = this._ticketId(ticketId);
        await this.initialize();
        await this.database.run('BEGIN IMMEDIATE');
        try {
            const ticket = await this.database.get(
                'SELECT ticket_id FROM help_tickets WHERE guild_id = ? AND ticket_id = ?',
                [scopedGuildId, scopedTicketId]
            );
            if (!ticket) {
                await this.database.run('ROLLBACK');
                return false;
            }
            await this.database.run('DELETE FROM help_ticket_messages WHERE ticket_id = ?', [scopedTicketId]);
            const result = await this.database.run(
                'DELETE FROM help_tickets WHERE guild_id = ? AND ticket_id = ?',
                [scopedGuildId, scopedTicketId]
            );
            await this.database.run('COMMIT');
            return Number(result?.changes) === 1;
        } catch (error) {
            await this.database.run('ROLLBACK').catch(() => {});
            this.logger?.error('Failed to delete help ticket:', error);
            return false;
        }
    }

    generateTicketId() {
        const timestamp = new Date().toISOString().replace(/-/g, '').slice(0, 8);
        const random = crypto.randomBytes(3).toString('hex').toUpperCase();
        return `HELP-${random}-${timestamp}`;
    }

    getCategoryEmoji() {
        return '';
    }

    getCategoryLabel(category) {
        const labels = {
            bug_report: 'Bug Report',
            feature_request: 'Feature Request',
            account_issue: 'Account Issue',
            moderation_help: 'Moderation Help',
            security_help: 'Security Help',
            general_question: 'General Question'
        };
        return labels[category] || 'Support';
    }
}

module.exports = HelpTicketSystem;
