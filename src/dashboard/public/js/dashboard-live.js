/* Lightweight live stat refresh. Status presentation belongs to the page, not a floating uptime pill. */
(function () {
    'use strict';

    const STATS_POLL_MS = 20000;

    function currentGuildId() {
        try {
            return localStorage.getItem('selectedGuildId') || window.selectedServerId || window.currentGuildId || null;
        } catch (_) {
            return window.selectedServerId || window.currentGuildId || null;
        }
    }

    function format(value) {
        const number = Number(value) || 0;
        if (number >= 1000000) return `${(number / 1000000).toFixed(1).replace(/\.0$/, '')}M`;
        if (number >= 1000) return `${(number / 1000).toFixed(1).replace(/\.0$/, '')}K`;
        return String(Math.round(number));
    }

    function applyStats(data) {
        const overview = data?.overview || data?.data || data;
        if (!overview || typeof overview !== 'object') return;
        const labels = {
            'total members': overview.totalMembers,
            members: overview.totalMembers,
            messages: overview.totalMessages,
            'commands used': overview.totalCommands,
            commands: overview.totalCommands,
            'mod actions': overview.totalModActions,
            'messages today': overview.messagesToday,
            'joins today': overview.joinsToday
        };

        document.querySelectorAll('.stat-card').forEach(card => {
            const label = card.querySelector('.stat-label')?.textContent.trim().toLowerCase();
            const value = card.querySelector('.stat-value');
            if (!value || labels[label] === undefined || labels[label] === null) return;
            value.textContent = format(labels[label]);
            value.dataset.v2Raw = String(labels[label]);
        });
    }

    async function pollStats() {
        if (document.hidden) return;
        const guildId = currentGuildId();
        const url = `/api/analytics/overview${guildId ? `?guildId=${encodeURIComponent(guildId)}` : ''}`;
        try {
            const response = await fetch(url, { credentials: 'same-origin' });
            if (response.ok) applyStats(await response.json());
        } catch (_) {
            // Existing cards remain usable when live data is temporarily unavailable.
        }
    }

    function boot() {
        window.setTimeout(pollStats, 1500);
        window.setInterval(pollStats, STATS_POLL_MS);
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden) pollStats();
        });
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
    else boot();
}());
