/* Dashboard settings modal with server-backed, allowlisted preferences. */
(function () {
    'use strict';

    const appearance = window.DarkLockAppearance;
    const DEFAULTS = appearance ? appearance.defaults() : {
        theme: 'dark', accentColor: '#4f7cff', fontScale: 100,
        compactMode: false, reduceMotion: false, highContrast: false,
        dashboardAlerts: true, desktopNotifications: false
    };

    class SettingsPanel {
        constructor() {
            this.settings = appearance ? appearance.read() : { ...DEFAULTS };
            this.draft = { ...this.settings };
            this.activeTab = 'appearance';
            this.lastTrigger = null;
            this.modal = null;
            this.guildStatistics = this._emptyStatisticsState();
            this.deleteConfirmationOpen = false;
            this._onKeydown = this._onKeydown.bind(this);
            this._create();
        }

        _emptyStatisticsState() {
            return {
                guildId: null,
                loaded: false,
                loading: false,
                disabled: false,
                savedDisabled: false,
                dirty: false,
                error: ''
            };
        }

        _create() {
            this.modal = document.createElement('div');
            this.modal.className = 'sp-overlay';
            this.modal.id = 'settingsModal';
            this.modal.setAttribute('aria-hidden', 'true');
            this.modal.innerHTML = '<section class="sp-modal" role="dialog" aria-modal="true" aria-labelledby="spTitle"></section>';
            document.body.appendChild(this.modal);
            this.modal.addEventListener('click', event => {
                if (event.target === this.modal) this.close();
            });
            document.addEventListener('keydown', this._onKeydown);
        }

        _render() {
            const safe = appearance ? appearance.normalize(this.draft) : { ...this.draft };
            const root = this.modal.querySelector('.sp-modal');
            root.innerHTML = `
                <header class="sp-header">
                    <div>
                        <h2 id="spTitle">Settings</h2>
                        <p>Personal dashboard preferences</p>
                    </div>
                    <button class="sp-icon-button" type="button" data-action="close" aria-label="Close settings"><i class="fas fa-times"></i></button>
                </header>
                <div class="sp-body">
                    <nav class="sp-sidebar" aria-label="Settings sections">
                        ${this._nav('appearance', 'Appearance', 'fa-palette')}
                        ${this._nav('accessibility', 'Accessibility', 'fa-universal-access')}
                        ${this._nav('notifications', 'Notifications', 'fa-bell')}
                        ${this._nav('account', 'Account', 'fa-user')}
                        ${this._nav('security', 'Security', 'fa-shield-halved')}
                        ${this._nav('privacy', 'Data and Privacy', 'fa-user-shield')}
                    </nav>
                    <div class="sp-content" tabindex="-1">
                        ${this._appearanceTab(safe)}
                        ${this._accessibilityTab(safe)}
                        ${this._notificationsTab(safe)}
                        ${this._accountTab()}
                        ${this._securityTab()}
                        ${this._privacyTab()}
                    </div>
                </div>
                <footer class="sp-footer">
                    <span class="sp-save-status" aria-live="polite"></span>
                    <div class="sp-footer-actions">
                        <button class="sp-btn sp-btn-secondary" type="button" data-action="reset">Reset</button>
                        <button class="sp-btn sp-btn-secondary" type="button" data-action="cancel">Cancel</button>
                        <button class="sp-btn sp-btn-primary" type="button" data-action="save">Save changes</button>
                    </div>
                </footer>`;
            this._bindEvents();
            this._showTab(this.activeTab);
        }

        _nav(id, label, icon) {
            return `<button class="sp-nav" type="button" data-tab="${id}"><i class="fas ${icon}" aria-hidden="true"></i><span>${label}</span></button>`;
        }

        _section(title, description, content) {
            return `<section class="sp-section"><div class="sp-section-heading"><h3>${title}</h3>${description ? `<p>${description}</p>` : ''}</div>${content}</section>`;
        }

        _setting(label, description, control) {
            return `<div class="sp-row"><div><div class="sp-label">${label}</div><div class="sp-desc">${description}</div></div>${control}</div>`;
        }

        _toggle(key, label, description, value) {
            return this._setting(label, description, `<label class="sp-toggle"><input type="checkbox" data-setting="${key}" aria-label="${label}" ${value ? 'checked' : ''}><span aria-hidden="true"></span></label>`);
        }

        _appearanceTab(settings) {
            const themes = [
                ['dark', 'Dark', 'Deep security-focused surfaces'],
                ['light', 'Light', 'High-legibility light surfaces'],
                ['system', 'System', 'Follow your device preference']
            ];
            const accents = appearance ? appearance.accents : ['#4f7cff'];
            const accentNames = { '#4f7cff': 'Blue', '#22a06b': 'Green', '#0f9fd6': 'Cyan', '#c47a16': 'Amber', '#c13c4a': 'Red' };
            return `<div class="sp-tab" data-panel="appearance">
                ${this._section('Appearance', 'Applied to every DarkLock dashboard page after saving.', `
                    <div class="sp-choice-grid">${themes.map(([id, label, description]) => `<button class="sp-choice ${settings.theme === id ? 'is-selected' : ''}" type="button" data-theme="${id}"><strong>${label}</strong><span>${description}</span></button>`).join('')}</div>
                `)}
                ${this._section('Accent color', 'Used for selected navigation, primary actions, and focus states.', `
                    <div class="sp-accent-list">${accents.map(color => `<button class="sp-accent ${settings.accentColor === color ? 'is-selected' : ''}" type="button" data-accent="${color}" aria-label="Use ${accentNames[color] || 'accent'}"><span style="background:${color}"></span>${accentNames[color] || color}</button>`).join('')}</div>
                `)}
                ${this._section('Layout', '', `
                    ${this._toggle('compactMode', 'Compact layout', 'Use denser spacing in tables and configuration pages.', settings.compactMode)}
                    <div class="sp-row"><div><div class="sp-label">Text size</div><div class="sp-desc">Sets the base text size for the dashboard.</div></div><select class="sp-select" data-setting="fontScale"><option value="90" ${settings.fontScale === 90 ? 'selected' : ''}>Small</option><option value="100" ${settings.fontScale === 100 ? 'selected' : ''}>Default</option><option value="110" ${settings.fontScale === 110 ? 'selected' : ''}>Large</option><option value="120" ${settings.fontScale === 120 ? 'selected' : ''}>Extra large</option></select></div>
                `)}
            </div>`;
        }

        _accessibilityTab(settings) {
            return `<div class="sp-tab" data-panel="accessibility">
                ${this._section('Accessibility', 'These controls apply across dashboard pages.', `
                    ${this._toggle('reduceMotion', 'Reduce motion', 'Turn off non-essential visual motion.', settings.reduceMotion)}
                    ${this._toggle('highContrast', 'High contrast', 'Increase border and text contrast.', settings.highContrast)}
                `)}
            </div>`;
        }

        _notificationsTab(settings) {
            return `<div class="sp-tab" data-panel="notifications">
                ${this._section('Dashboard alerts', 'Controls notifications created by the DarkLock dashboard.', `
                    ${this._toggle('dashboardAlerts', 'Dashboard alerts', 'Show confirmation and error notifications in the dashboard.', settings.dashboardAlerts)}
                    ${this._toggle('desktopNotifications', 'Desktop notifications', 'Request browser permission for desktop alerts.', settings.desktopNotifications)}
                `)}
            </div>`;
        }

        _accountTab() {
            return `<div class="sp-tab" data-panel="account">
                ${this._section('Linked account', 'Dashboard access uses your authenticated Discord identity.', `
                    <div class="sp-row"><div><div class="sp-label" id="spLinkedDiscord">Loading account...</div><div class="sp-desc">Discord account currently linked to this dashboard session.</div></div><a class="sp-btn sp-btn-secondary" href="/auth/discord">Relink Discord</a></div>
                    <div class="sp-row"><div><div class="sp-label">Sign out</div><div class="sp-desc">End this dashboard session on this browser.</div></div><a class="sp-btn sp-btn-secondary" href="/logout">Sign out</a></div>
                `)}
            </div>`;
        }

        _securityTab() {
            return `<div class="sp-tab" data-panel="security">
                ${this._section('Account security', 'DarkLock does not duplicate controls that belong to your Discord account.', `
                    <div class="sp-row"><div><div class="sp-label">Authenticated dashboard session</div><div class="sp-desc">Protected dashboard APIs require your signed-in session and permission checks.</div></div><a class="sp-btn sp-btn-secondary" href="/auth/discord">Reauthenticate</a></div>
                    <div class="sp-row"><div><div class="sp-label">Discord security</div><div class="sp-desc">Review authorized apps and account security directly in Discord.</div></div><a class="sp-btn sp-btn-secondary" href="https://discord.com/settings/authorized-apps" target="_blank" rel="noopener noreferrer">Open Discord <i class="fas fa-arrow-up-right-from-square" aria-hidden="true"></i></a></div>
                `)}
            </div>`;
        }

        _privacyTab() {
            const statistics = this.guildStatistics;
            const selectedGuildId = this._selectedGuildId();
            let statisticsDescription = 'Select a server to manage its statistics preference.';
            if (statistics.loading) statisticsDescription = 'Loading this server\'s statistics preference...';
            else if (statistics.error) statisticsDescription = 'Statistics preference is unavailable. Try again.';
            else if (statistics.loaded) statisticsDescription = statistics.disabled
                ? 'Optional server statistics are paused.'
                : 'Optional server statistics are currently collected for charts and trends.';
            const deleteConfirmation = this.deleteConfirmationOpen ? `
                <div class="sp-delete-confirmation" role="group" aria-labelledby="spDeleteTitle">
                    <h4 id="spDeleteTitle">Confirm dashboard data deletion</h4>
                    <p>Type <strong>DELETE</strong> to confirm. This action cannot be undone.</p>
                    <label class="sp-delete-label" for="spDeleteConfirm">Confirmation</label>
                    <input class="sp-input" id="spDeleteConfirm" data-delete-confirm autocomplete="off" spellcheck="false">
                    <div class="sp-inline-actions">
                        <button class="sp-btn sp-btn-secondary" type="button" data-action="delete-cancel">Cancel</button>
                        <button class="sp-btn sp-btn-danger" type="button" data-action="delete-confirm" disabled>Permanently delete</button>
                    </div>
                    <div class="sp-delete-status" data-delete-status aria-live="polite"></div>
                </div>` : '';

            return `<div class="sp-tab" data-panel="privacy">
                ${this._section('Server statistics', 'This preference applies only to the selected server.', `
                    <div class="sp-row ${statistics.error ? 'sp-row-error' : ''}">
                        <div>
                            <div class="sp-label">Do not collect server statistics</div>
                            <div class="sp-desc" id="spStatisticsStatus">${statisticsDescription}</div>
                        </div>
                        <label class="sp-toggle">
                            <input type="checkbox" data-statistics-disabled
                                ${statistics.disabled ? 'checked' : ''}
                                ${!selectedGuildId || !statistics.loaded ? 'disabled' : ''}
                                aria-label="Do not collect server statistics"
                                aria-describedby="spStatisticsStatus spStatisticsWarning">
                            <span aria-hidden="true"></span>
                        </label>
                    </div>
                    <div class="sp-warning ${statistics.disabled ? 'is-visible' : ''}" id="spStatisticsWarning" role="note">
                        <i class="fas fa-triangle-exclamation" aria-hidden="true"></i>
                        <span>Turning this on disables optional server statistics and may make charts, trends, and analytics unavailable. Security logs and required moderation records may still be kept for safety and abuse prevention.</span>
                    </div>
                `)}
                ${this._section('Your data', 'Export or delete data using the protected account endpoints.', `
                    <div class="sp-row"><div><div class="sp-label">Export your data</div><div class="sp-desc">Download account data available to this dashboard.</div></div><a class="sp-btn sp-btn-secondary" href="/api/user/export">Export</a></div>
                    <div class="sp-row sp-danger-row"><div><div class="sp-label">Delete your data</div><div class="sp-desc">This cannot be undone and signs you out.</div></div><button class="sp-btn sp-btn-danger" type="button" data-action="delete-data" aria-expanded="${this.deleteConfirmationOpen}">Delete data</button></div>
                    ${deleteConfirmation}
                `)}
            </div>`;
        }

        _bindEvents() {
            this.modal.querySelectorAll('[data-tab]').forEach(button => button.addEventListener('click', () => this._showTab(button.dataset.tab)));
            this.modal.querySelectorAll('[data-theme]').forEach(button => button.addEventListener('click', () => {
                this.draft.theme = button.dataset.theme;
                this._render();
            }));
            this.modal.querySelectorAll('[data-accent]').forEach(button => button.addEventListener('click', () => {
                this.draft.accentColor = button.dataset.accent;
                this._render();
            }));
            this.modal.querySelectorAll('[data-setting]').forEach(control => control.addEventListener('change', async event => {
                const key = event.currentTarget.dataset.setting;
                const value = event.currentTarget.type === 'checkbox' ? event.currentTarget.checked : Number(event.currentTarget.value);
                if (key === 'desktopNotifications' && value && 'Notification' in window) {
                    const permission = await Notification.requestPermission();
                    this.draft[key] = permission === 'granted';
                    if (permission !== 'granted') this._toast('Browser permission was not granted.', 'error');
                    this._render();
                    return;
                }
                this.draft[key] = value;
            }));
            this.modal.querySelector('[data-statistics-disabled]')?.addEventListener('change', event => {
                this.guildStatistics.disabled = event.currentTarget.checked;
                this.guildStatistics.dirty = this.guildStatistics.disabled !== this.guildStatistics.savedDisabled;
                this.modal.querySelector('#spStatisticsWarning')?.classList.toggle('is-visible', this.guildStatistics.disabled);
                const status = this.modal.querySelector('#spStatisticsStatus');
                if (status) status.textContent = this.guildStatistics.disabled
                    ? 'Optional server statistics will be paused after you save.'
                    : 'Optional server statistics will be collected after you save.';
            });
            const deleteInput = this.modal.querySelector('[data-delete-confirm]');
            const deleteButton = this.modal.querySelector('[data-action="delete-confirm"]');
            deleteInput?.addEventListener('input', event => {
                if (deleteButton) deleteButton.disabled = event.currentTarget.value !== 'DELETE';
            });
            this.modal.querySelectorAll('[data-action]').forEach(button => button.addEventListener('click', () => this._handleAction(button.dataset.action)));
        }

        _handleAction(action) {
            if (action === 'close' || action === 'cancel') return this.close();
            if (action === 'reset') {
                this.draft = appearance ? appearance.defaults() : { ...DEFAULTS };
                this.guildStatistics.disabled = this.guildStatistics.savedDisabled;
                this.guildStatistics.dirty = false;
                this.deleteConfirmationOpen = false;
                return this._render();
            }
            if (action === 'save') return this.saveSettings();
            if (action === 'delete-data') {
                this.deleteConfirmationOpen = true;
                this._render();
                return window.requestAnimationFrame(() => this.modal.querySelector('[data-delete-confirm]')?.focus());
            }
            if (action === 'delete-cancel') {
                this.deleteConfirmationOpen = false;
                return this._render();
            }
            if (action === 'delete-confirm') return this._deleteData();
        }

        _showTab(tab) {
            this.activeTab = tab;
            this.modal.querySelectorAll('[data-tab]').forEach(button => {
                const selected = button.dataset.tab === tab;
                button.classList.toggle('is-active', selected);
                button.setAttribute('aria-current', selected ? 'page' : 'false');
            });
            this.modal.querySelectorAll('[data-panel]').forEach(panel => panel.classList.toggle('is-active', panel.dataset.panel === tab));
            if (tab === 'account') this._loadAccount();
            if (tab === 'privacy') this._loadStatisticsPreference();
        }

        open(trigger) {
            this.lastTrigger = trigger || document.activeElement;
            this.settings = appearance ? appearance.read() : { ...this.settings };
            this.draft = { ...this.settings };
            this.guildStatistics = this._emptyStatisticsState();
            this.deleteConfirmationOpen = false;
            this.activeTab = 'appearance';
            this._render();
            this.modal.classList.add('active');
            this.modal.setAttribute('aria-hidden', 'false');
            document.body.classList.add('sp-open');
            this.modal.querySelector('[data-action="close"]')?.focus();
        }

        close() {
            this.modal.classList.remove('active');
            this.modal.setAttribute('aria-hidden', 'true');
            document.body.classList.remove('sp-open');
            if (this.lastTrigger?.focus) this.lastTrigger.focus();
        }

        async saveSettings() {
            const button = this.modal.querySelector('[data-action="save"]');
            const status = this.modal.querySelector('.sp-save-status');
            const settings = appearance ? appearance.normalize(this.draft) : { ...this.draft };
            button.disabled = true;
            status.textContent = 'Saving...';
            try {
                const response = await this._protectedFetch('/api/user/settings', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(settings)
                });
                const payload = await response.json().catch(() => ({}));
                if (!response.ok || !payload.success) throw new Error(payload.error || 'Unable to save settings.');
                if (this.guildStatistics.dirty) await this._saveStatisticsPreference();
                this.settings = appearance ? appearance.normalize(payload.settings) : settings;
                this.draft = { ...this.settings };
                appearance?.write(this.settings);
                appearance?.apply(this.settings);
                status.textContent = 'Saved';
                this._toast('Settings saved.', 'success');
            } catch (error) {
                status.textContent = error.message || 'Save failed';
                this._toast(status.textContent, 'error');
            } finally {
                button.disabled = false;
            }
        }

        _selectedGuildId() {
            return window.CURRENT_GUILD_ID || localStorage.getItem('selectedGuildId') || '';
        }

        async _loadStatisticsPreference() {
            const guildId = this._selectedGuildId();
            if (!guildId) {
                if (this.guildStatistics.error && !this.guildStatistics.loading) return;
                this.guildStatistics = {
                    ...this._emptyStatisticsState(),
                    error: 'Select a server before changing statistics collection.'
                };
                this._render();
                return;
            }
            if (this.guildStatistics.loading ||
                (this.guildStatistics.loaded && this.guildStatistics.guildId === guildId)) return;

            this.guildStatistics = {
                ...this._emptyStatisticsState(),
                guildId,
                loading: true
            };
            this._render();

            try {
                const response = await fetch(`/api/guild/${encodeURIComponent(guildId)}/statistics-settings`, {
                    credentials: 'include'
                });
                const payload = await response.json().catch(() => ({}));
                if (!response.ok || payload.success === false) {
                    throw new Error(payload.error || 'Could not load statistics settings.');
                }
                this.guildStatistics = {
                    guildId,
                    loaded: true,
                    loading: false,
                    disabled: payload.disabled === true,
                    savedDisabled: payload.disabled === true,
                    dirty: false,
                    error: ''
                };
            } catch (error) {
                this.guildStatistics = {
                    ...this._emptyStatisticsState(),
                    guildId,
                    error: error.message || 'Could not load statistics settings.'
                };
            }
            this._render();
        }

        async _saveStatisticsPreference() {
            const state = this.guildStatistics;
            const guildId = this._selectedGuildId();
            if (!state.loaded || !guildId || state.guildId !== guildId) {
                throw new Error('Select a server and reload its statistics preference before saving.');
            }

            const response = await this._protectedFetch(`/api/guild/${encodeURIComponent(guildId)}/statistics-settings`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ disabled: state.disabled })
            });
            const payload = await response.json().catch(() => ({}));
            if (!response.ok || payload.success === false) {
                throw new Error(payload.error || 'Could not save statistics preference.');
            }

            state.disabled = payload.disabled === true;
            state.savedDisabled = state.disabled;
            state.dirty = false;
        }

        async _loadAccount() {
            try {
                const response = await fetch('/api/auth/me', { credentials: 'include' });
                if (!response.ok) throw new Error('Account request failed.');
                const user = await response.json();
                const linked = document.getElementById('spLinkedDiscord');
                if (linked) linked.textContent = user.globalName || user.username || 'Discord account linked';
            } catch (_) {
                const linked = document.getElementById('spLinkedDiscord');
                if (linked) linked.textContent = 'Account details unavailable';
                this._toast('Unable to load account details.', 'error');
            }
        }

        async _deleteData() {
            const confirmation = this.modal.querySelector('[data-delete-confirm]')?.value || '';
            const button = this.modal.querySelector('[data-action="delete-confirm"]');
            const status = this.modal.querySelector('[data-delete-status]');
            if (confirmation !== 'DELETE') {
                if (status) status.textContent = 'Type DELETE exactly to continue.';
                return;
            }
            if (button) button.disabled = true;
            if (status) status.textContent = 'Deleting dashboard data...';
            try {
                const response = await this._protectedFetch('/api/user/delete', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ confirm: 'DELETE' })
                });
                const payload = await response.json().catch(() => ({}));
                if (!response.ok || !payload.success) throw new Error(payload.error || 'Delete failed.');
                window.location.assign('/logout');
            } catch (error) {
                const message = error.message || 'Delete failed.';
                if (status) status.textContent = message;
                if (button) button.disabled = false;
                this._toast(message, 'error');
            }
        }

        _onKeydown(event) {
            if (!this.modal?.classList.contains('active')) return;
            if (event.key === 'Escape') {
                event.preventDefault();
                this.close();
                return;
            }
            if (event.key !== 'Tab') return;
            const focusable = [...this.modal.querySelectorAll('button:not([disabled]), a[href], input:not([disabled]), select:not([disabled])')];
            if (!focusable.length) return;
            const first = focusable[0];
            const last = focusable[focusable.length - 1];
            if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first.focus();
            }
        }

        async _protectedFetch(url, options = {}) {
            if (window.SecureAuth?.fetch) {
                return window.SecureAuth.fetch(url, options);
            }

            const csrfResponse = await fetch('/api/csrf-token', {
                method: 'GET',
                credentials: 'include',
                headers: { Accept: 'application/json' }
            });
            if (!csrfResponse.ok) throw new Error('Could not initialize a protected request.');
            const { csrfToken } = await csrfResponse.json();
            if (!csrfToken) throw new Error('Could not initialize a protected request.');

            return fetch(url, {
                ...options,
                credentials: 'include',
                headers: {
                    ...(options.headers || {}),
                    'X-CSRF-Token': csrfToken
                }
            });
        }

        _toast(message, type) {
            if (type !== 'error' && this.settings.dashboardAlerts === false) return;
            const toast = document.createElement('div');
            toast.className = `sp-toast sp-toast-${type || 'info'}`;
            toast.setAttribute('role', 'status');
            toast.textContent = message;
            document.body.appendChild(toast);
            window.setTimeout(() => toast.remove(), 3500);
        }
    }

    function init() {
        if (window.settingsPanel) return;
        window.settingsPanel = new SettingsPanel();
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
    else init();
}());
