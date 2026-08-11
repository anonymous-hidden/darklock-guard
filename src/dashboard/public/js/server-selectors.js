(function () {
    'use strict';

    var MARKER = '[data-darklock-selector]';
    var ENHANCED_ATTRIBUTE = 'data-darklock-selector-enhanced';
    var VALID_TYPES = new Set(['role', 'channel', 'member']);
    var instances = new WeakMap();
    var liveInstances = new Set();
    var activeInstance = null;
    var observer = null;
    var nextId = 0;

    var CHANNEL_TYPES = {
        0: 'Text channel',
        1: 'Direct message',
        2: 'Voice channel',
        3: 'Group direct message',
        4: 'Category',
        5: 'Announcement channel',
        10: 'Announcement thread',
        11: 'Public thread',
        12: 'Private thread',
        13: 'Stage channel',
        14: 'Directory',
        15: 'Forum channel',
        16: 'Media channel',
        GUILD_TEXT: 'Text channel',
        DM: 'Direct message',
        GUILD_VOICE: 'Voice channel',
        GROUP_DM: 'Group direct message',
        GUILD_CATEGORY: 'Category',
        GUILD_ANNOUNCEMENT: 'Announcement channel',
        ANNOUNCEMENT_THREAD: 'Announcement thread',
        PUBLIC_THREAD: 'Public thread',
        PRIVATE_THREAD: 'Private thread',
        GUILD_STAGE_VOICE: 'Stage channel',
        GUILD_DIRECTORY: 'Directory',
        GUILD_FORUM: 'Forum channel',
        GUILD_MEDIA: 'Media channel'
    };

    function injectStyles() {
        if (document.getElementById('darklock-selector-styles')) return;

        var style = document.createElement('style');
        style.id = 'darklock-selector-styles';
        style.textContent = [
            '.darklock-selector{position:relative;display:inline-block;width:100%;max-width:100%;font:inherit;color:inherit}',
            '.darklock-selector__native{position:absolute!important;width:1px!important;height:1px!important;padding:0!important;margin:-1px!important;overflow:hidden!important;clip:rect(0 0 0 0)!important;white-space:nowrap!important;border:0!important;opacity:0!important;pointer-events:none!important}',
            '.darklock-selector__field{position:relative;display:block;width:100%}',
            '.darklock-selector__input{box-sizing:border-box;width:100%;min-width:0;min-height:2.5rem;padding:.55rem 4.6rem .55rem .7rem;border:1px solid var(--darklock-selector-border,GrayText);border-radius:6px;background:var(--darklock-selector-surface,Canvas);color:var(--darklock-selector-text,CanvasText);font:inherit;letter-spacing:0}',
            '.darklock-selector__input:focus{outline:2px solid var(--darklock-selector-focus,Highlight);outline-offset:2px}',
            '.darklock-selector__input[aria-invalid="true"]{border-color:var(--darklock-selector-error,#b42318)}',
            '.darklock-selector__actions{position:absolute;top:0;right:.25rem;bottom:0;display:flex;align-items:center;gap:.1rem}',
            '.darklock-selector__button{display:inline-grid;width:2rem;height:2rem;padding:0;border:0;border-radius:4px;background:transparent;color:inherit;font:inherit;line-height:1;place-items:center;cursor:pointer}',
            '.darklock-selector__button:hover,.darklock-selector__button:focus-visible{background:var(--darklock-selector-hover,ButtonFace);outline:1px solid var(--darklock-selector-border,GrayText)}',
            '.darklock-selector__button:disabled{cursor:not-allowed;opacity:.55}',
            '.darklock-selector__list{position:absolute;z-index:1000;top:calc(100% + 4px);right:0;left:0;box-sizing:border-box;max-height:min(20rem,50vh);overflow:auto;border:1px solid var(--darklock-selector-border,GrayText);border-radius:6px;background:var(--darklock-selector-surface,Canvas);color:var(--darklock-selector-text,CanvasText);box-shadow:0 10px 24px rgba(0,0,0,.22)}',
            '.darklock-selector__list[hidden],.darklock-selector__button[hidden],.darklock-selector__status[hidden]{display:none}',
            '.darklock-selector__option{box-sizing:border-box;width:100%;padding:.55rem .7rem;border:0;border-bottom:1px solid color-mix(in srgb,var(--darklock-selector-border,GrayText) 35%,transparent);cursor:pointer;overflow-wrap:anywhere}',
            '.darklock-selector__option:last-child{border-bottom:0}',
            '.darklock-selector__option[data-active="true"]{background:var(--darklock-selector-active,Highlight);color:var(--darklock-selector-active-text,HighlightText)}',
            '.darklock-selector__option[aria-disabled="true"]{cursor:not-allowed;opacity:.62}',
            '.darklock-selector__primary{display:flex;min-width:0;align-items:center;gap:.5rem}',
            '.darklock-selector__swatch{flex:0 0 .75rem;width:.75rem;height:.75rem;border:1px solid currentColor;border-radius:50%}',
            '.darklock-selector__name{min-width:0;font-weight:600;overflow-wrap:anywhere}',
            '.darklock-selector__meta{margin-top:.15rem;font-size:.82em;opacity:.75;overflow-wrap:anywhere}',
            '.darklock-selector__warning{margin-top:.2rem;color:var(--darklock-selector-warning,#a16207);font-size:.82em;font-weight:600;overflow-wrap:anywhere}',
            '.darklock-selector__option[data-active="true"] .darklock-selector__warning{color:inherit}',
            '.darklock-selector__state{padding:.75rem;color:inherit;opacity:.8;overflow-wrap:anywhere}',
            '.darklock-selector__state--error{color:var(--darklock-selector-error,#b42318);opacity:1}',
            '.darklock-selector__status{display:block;margin-top:.35rem;font-size:.82em;line-height:1.35;overflow-wrap:anywhere}',
            '.darklock-selector__status--error{color:var(--darklock-selector-error,#b42318)}',
            '.darklock-selector__status--warning{color:var(--darklock-selector-warning,#a16207)}',
            '.darklock-selector-fallback{display:block;margin-top:.35rem;color:var(--darklock-selector-error,#b42318);font-size:.82em;line-height:1.35;overflow-wrap:anywhere}',
            '@media (forced-colors:active){.darklock-selector__swatch{forced-color-adjust:none}.darklock-selector__list{box-shadow:none}}'
        ].join('\n');
        document.head.appendChild(style);
    }

    function text(value) {
        return value === null || value === undefined ? '' : String(value).trim();
    }

    function firstText() {
        for (var i = 0; i < arguments.length; i += 1) {
            var value = text(arguments[i]);
            if (value) return value;
        }
        return '';
    }

    function firstDefined() {
        for (var i = 0; i < arguments.length; i += 1) {
            if (arguments[i] !== undefined && arguments[i] !== null) return arguments[i];
        }
        return undefined;
    }

    function isFalse(value) {
        return value === false || value === 0 || value === 'false' || value === '0';
    }

    function isTrue(value) {
        return value === true || value === 1 || value === 'true' || value === '1';
    }

    function clampInteger(value, fallback, minimum, maximum) {
        var number = parseInt(value, 10);
        if (!Number.isFinite(number)) number = fallback;
        return Math.max(minimum, Math.min(maximum, number));
    }

    function appendDescribedBy(element, id) {
        var ids = text(element.getAttribute('aria-describedby')).split(/\s+/).filter(Boolean);
        if (ids.indexOf(id) === -1) ids.push(id);
        if (ids.length) element.setAttribute('aria-describedby', ids.join(' '));
    }

    function extractList(payload, key) {
        if (Array.isArray(payload)) return payload;
        if (payload && Array.isArray(payload[key])) return payload[key];
        if (payload && payload.data && Array.isArray(payload.data[key])) return payload.data[key];
        return [];
    }

    function addWarning(target, value) {
        if (Array.isArray(value)) {
            value.forEach(function (entry) { addWarning(target, entry); });
            return;
        }

        if (value && typeof value === 'object') {
            Object.keys(value).forEach(function (key) {
                if (value[key]) addWarning(target, key.replace(/[_-]+/g, ' '));
            });
            return;
        }

        var message = text(value);
        if (message && target.indexOf(message) === -1) target.push(message);
    }

    function collectWarnings(raw, fields) {
        var warnings = [];
        fields.forEach(function (field) { addWarning(warnings, raw && raw[field]); });
        return warnings;
    }

    function normalizeColor(value) {
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 0xffffff) {
            return '#' + Math.round(value).toString(16).padStart(6, '0');
        }

        var candidate = text(value);
        if (/^#[0-9a-f]{6}$/i.test(candidate)) return candidate.toUpperCase();
        if (/^#[0-9a-f]{3}$/i.test(candidate)) {
            return ('#' + candidate.slice(1).split('').map(function (character) {
                return character + character;
            }).join('')).toUpperCase();
        }
        if (/^[0-9]+$/.test(candidate)) {
            var number = Number(candidate);
            if (number >= 0 && number <= 0xffffff) {
                return '#' + Math.round(number).toString(16).padStart(6, '0');
            }
        }
        return '';
    }

    function rolePositionLimit(payload) {
        var meta = payload && (payload.meta || payload.metadata || payload.pagination) || {};
        var value = firstDefined(
            payload && payload.botHighestRolePosition,
            payload && payload.botRolePosition,
            meta.botHighestRolePosition,
            meta.botRolePosition
        );
        var number = Number(value);
        return Number.isFinite(number) ? number : null;
    }

    function normalizeRoles(payload, allowUnmanageable) {
        var limit = rolePositionLimit(payload);
        return extractList(payload, 'roles').map(function (raw) {
            if (!raw || typeof raw !== 'object') return null;

            var id = firstText(raw.id, raw.roleId);
            if (!id) return null;

            var warnings = collectWarnings(raw, [
                'warning', 'warnings', 'manageabilityWarning', 'manageabilityWarnings',
                'permissionWarning', 'permissionWarnings'
            ]);
            var managed = isTrue(firstDefined(raw.managed, raw.isManaged));
            var manageableValue = firstDefined(raw.manageable, raw.canManage, raw.editable, raw.assignable);
            var inferredUnmanageable = limit !== null && Number.isFinite(Number(raw.position)) && Number(raw.position) >= limit;
            var unmanageable = managed || isFalse(manageableValue) || inferredUnmanageable;

            if (managed) addWarning(warnings, 'Managed by Discord or an integration and cannot be assigned.');
            if (!managed && unmanageable) {
                addWarning(warnings, 'The bot cannot manage this role because of the role hierarchy.');
            }

            var disabled = isTrue(raw.disabled) || isFalse(raw.selectable) || isFalse(raw.available);
            if (!allowUnmanageable && unmanageable) disabled = true;

            return {
                id: id,
                label: firstText(raw.name, raw.label, id),
                color: normalizeColor(firstDefined(raw.color, raw.hexColor, raw.colorValue)),
                meta: Number.isFinite(Number(raw.position)) ? 'Role position ' + Number(raw.position) : '',
                warnings: warnings,
                disabled: disabled,
                raw: raw
            };
        }).filter(Boolean);
    }

    function channelTypeKey(value) {
        var candidate = text(value);
        if (/^\d+$/.test(candidate)) return Number(candidate);
        return candidate.toUpperCase();
    }

    function channelTypeLabel(value) {
        var key = channelTypeKey(value);
        return CHANNEL_TYPES[key] || firstText(value, 'Channel');
    }

    function permissionValue(raw, permissions, names) {
        for (var i = 0; i < names.length; i += 1) {
            if (raw[names[i]] !== undefined) return raw[names[i]];
            if (permissions && permissions[names[i]] !== undefined) return permissions[names[i]];
        }
        return undefined;
    }

    function normalizeChannels(payload, requiredPermissions) {
        var channels = extractList(payload, 'channels');
        var categoryNames = new Map();

        channels.forEach(function (channel) {
            if (!channel || channelTypeKey(channel.type) !== 4) return;
            var categoryId = firstText(channel.id, channel.channelId);
            if (categoryId) categoryNames.set(categoryId, firstText(channel.name, channel.label, categoryId));
        });

        return channels.map(function (raw) {
            if (!raw || typeof raw !== 'object') return null;

            var id = firstText(raw.id, raw.channelId);
            if (!id) return null;

            var permissions = raw.permissions && typeof raw.permissions === 'object' && !Array.isArray(raw.permissions)
                ? raw.permissions
                : null;
            var canView = permissionValue(raw, permissions, ['canView', 'viewable', 'viewChannel', 'VIEW_CHANNEL']);
            var canSend = permissionValue(raw, permissions, ['canSend', 'sendable', 'sendMessages', 'SEND_MESSAGES']);
            var canConnect = permissionValue(raw, permissions, ['canConnect', 'connectable', 'connect', 'CONNECT']);
            var warnings = collectWarnings(raw, [
                'warning', 'warnings', 'permissionWarning', 'permissionWarnings', 'missingPermissions'
            ]);

            if (isFalse(canView)) addWarning(warnings, 'The bot cannot view this channel.');
            if (isFalse(canSend)) addWarning(warnings, 'The bot cannot send messages in this channel.');
            if (isFalse(canConnect)) addWarning(warnings, 'The bot cannot connect to this channel.');

            var parentId = firstText(raw.parentId, raw.categoryId, raw.parent && raw.parent.id);
            var categoryName = firstText(
                raw.categoryName,
                raw.parentName,
                raw.category && raw.category.name,
                raw.parent && raw.parent.name,
                categoryNames.get(parentId)
            );
            var metaParts = [channelTypeLabel(raw.type)];
            if (categoryName) metaParts.push('Category: ' + categoryName);
            else if (parentId) metaParts.push('Category ID: ' + parentId);

            var disabled = isTrue(raw.disabled) || isFalse(raw.selectable) || isFalse(raw.available) ||
                isTrue(raw.permissionDenied) || isFalse(raw.usable) || isFalse(canView);
            if (requiredPermissions.has('send') && isFalse(canSend)) disabled = true;
            if (requiredPermissions.has('connect') && isFalse(canConnect)) disabled = true;
            if (requiredPermissions.has('view') && isFalse(canView)) disabled = true;

            return {
                id: id,
                label: firstText(raw.name, raw.label, id),
                color: '',
                meta: metaParts.join(' - '),
                warnings: warnings,
                disabled: disabled,
                raw: raw
            };
        }).filter(Boolean);
    }

    function normalizeMembers(payload) {
        return extractList(payload, 'members').map(function (raw) {
            if (!raw || typeof raw !== 'object') return null;

            var user = raw.user && typeof raw.user === 'object' ? raw.user : {};
            var id = firstText(raw.id, raw.userId, user.id);
            if (!id) return null;

            var username = firstText(raw.username, user.username);
            var label = firstText(raw.displayName, raw.globalName, raw.nickname, user.globalName, username, id);
            var metaParts = [];
            if (username && username.toLowerCase() !== label.toLowerCase()) metaParts.push('@' + username);
            if (raw.discriminator && raw.discriminator !== '0') metaParts.push('#' + raw.discriminator);
            metaParts.push('ID: ' + id);

            return {
                id: id,
                label: label,
                color: '',
                meta: metaParts.join(' - '),
                warnings: collectWarnings(raw, ['warning', 'warnings', 'permissionWarning', 'permissionWarnings']),
                disabled: isTrue(raw.disabled) || isFalse(raw.selectable) || isFalse(raw.available),
                raw: raw
            };
        }).filter(Boolean);
    }

    function normalizeMemberMeta(payload, requestedLimit, requestCursor) {
        var meta = payload && (payload.meta || payload.metadata || payload.pagination) || {};
        var nextCursor = firstText(
            meta.nextCursor,
            meta.next_cursor,
            payload && payload.nextCursor,
            payload && payload.next_cursor
        );
        var hasMoreValue = firstDefined(
            meta.hasMore,
            meta.has_more,
            payload && payload.hasMore,
            payload && payload.has_more
        );
        var totalValue = firstDefined(meta.total, meta.totalCount, payload && payload.total, payload && payload.totalCount);
        var total = Number(totalValue);

        return {
            limit: clampInteger(firstDefined(meta.limit, payload && payload.limit), requestedLimit, 1, 50),
            cursor: firstText(meta.cursor, payload && payload.cursor, requestCursor),
            nextCursor: nextCursor,
            hasMore: isTrue(hasMoreValue) || Boolean(nextCursor),
            total: Number.isFinite(total) && total >= 0 ? total : null
        };
    }

    function resolveGuildId(control) {
        var direct = text(control.getAttribute('data-guild-id'));
        if (direct) return direct;

        var container = control.parentElement && control.parentElement.closest('[data-guild-id]');
        var inherited = container ? text(container.getAttribute('data-guild-id')) : '';
        if (inherited) return inherited;

        try {
            var queryId = text(new URL(window.location.href).searchParams.get('guildId'));
            if (queryId) return queryId;
        } catch (error) {
            // Keep the native field when URL parsing is unavailable.
        }

        try {
            return text(window.localStorage.getItem('selectedGuildId'));
        } catch (error) {
            return '';
        }
    }

    async function requestJson(url, guildId, signal) {
        var options = {
            method: 'GET',
            credentials: 'include',
            headers: {
                Accept: 'application/json',
                'X-Guild-Id': guildId
            }
        };
        if (signal) options.signal = signal;

        var response;
        if (window.SecureAuth && typeof window.SecureAuth.fetch === 'function') {
            response = await window.SecureAuth.fetch(url, options);
        } else {
            response = await window.fetch(url, options);
        }

        if (!response || typeof response.ok !== 'boolean') return response;

        var payload;
        try {
            payload = await response.json();
        } catch (error) {
            if (!response.ok) throw new Error('The selector request failed with status ' + response.status + '.');
            throw new Error('The selector endpoint returned invalid JSON.');
        }

        if (!response.ok) {
            var message = payload && firstText(payload.error, payload.message);
            throw new Error(message || 'The selector request failed with status ' + response.status + '.');
        }
        return payload;
    }

    function dispatchControlEvents(control) {
        control.dispatchEvent(new Event('input', { bubbles: true }));
        control.dispatchEvent(new Event('change', { bubbles: true }));
    }

    function createElement(tagName, className, value) {
        var element = document.createElement(tagName);
        if (className) element.className = className;
        if (value !== undefined) element.textContent = value;
        return element;
    }

    function defaultPlaceholder(type) {
        if (type === 'role') return 'Select a server role';
        if (type === 'channel') return 'Select a server channel';
        return 'Search server members';
    }

    function endpointFor(type, guildId) {
        var base = '/api/guild/' + encodeURIComponent(guildId);
        if (type === 'role') return base + '/roles';
        if (type === 'channel') return base + '/channels';
        return base + '/members/search';
    }

    class DarklockSelector {
        constructor(control, type) {
            this.control = control;
            this.type = type;
            this.guildId = '';
            this.uid = 'darklock-selector-' + (++nextId);
            this.items = [];
            this.renderedItems = [];
            this.selectedItem = null;
            this.query = '';
            this.loadedQuery = null;
            this.memberMeta = null;
            this.memberError = '';
            this.hasSuccessfulMemberSearch = false;
            this.memberLimit = clampInteger(control.getAttribute('data-limit'), 20, 1, 50);
            this.memberDebounce = clampInteger(control.getAttribute('data-debounce'), 280, 0, 2000);
            this.memberMinQuery = clampInteger(control.getAttribute('data-min-query'), 2, 0, 100);
            this.allowUnmanageable = control.getAttribute('data-allow-unmanageable') === 'true';
            this.allowClear = control.getAttribute('data-allow-clear') !== 'false';
            this.requiredPermissions = new Set(
                firstText(
                    control.getAttribute('data-required-permissions'),
                    control.getAttribute('data-require-permissions')
                ).toLowerCase().split(/[\s,]+/).filter(Boolean)
            );
            this.placeholder = this.resolvePlaceholder();
            this.originalHidden = control.hidden;
            this.originalHadNativeClass = control.classList.contains('darklock-selector__native');
            this.originalAriaDescribedBy = control.getAttribute('aria-describedby');
            this.originalAriaHidden = control.getAttribute('aria-hidden');
            this.originalTabIndex = control.getAttribute('tabindex');
            this.originalLabelTargets = [];
            this.activeNode = null;
            this.searchTimer = null;
            this.abortController = null;
            this.requestSerial = 0;
            this.mounted = false;
            this.loaded = false;
            this.failed = false;
            this.busy = false;
            this.internalUpdate = false;
            this.ready = Promise.resolve(this);
        }

        resolvePlaceholder() {
            var configured = firstText(this.control.getAttribute('data-placeholder'), this.control.getAttribute('placeholder'));
            if (configured) return configured;

            if (this.control.tagName === 'SELECT') {
                var options = Array.from(this.control.options || []);
                var emptyOption = options.find(function (option) { return option.value === ''; });
                if (emptyOption && text(emptyOption.textContent)) return text(emptyOption.textContent);
            }
            return defaultPlaceholder(this.type);
        }

        async initialize() {
            this.guildId = resolveGuildId(this.control);
            injectStyles();
            if (!this.guildId) {
                this.showNativeFallback('Select a server before using this field.');
                return this;
            }

            this.build();
            if (this.type === 'member') {
                this.renderMemberPrompt();
                this.announce('Member search is ready.');
                this.dispatchLifecycle('darklock-selector-ready');
                return this;
            }

            await this.loadStatic(true);
            return this;
        }

        build() {
            if (this.mounted) return;

            this.removeNativeFallback();
            this.wrapper = createElement('div', 'darklock-selector darklock-selector--' + this.type);
            this.wrapper.setAttribute('data-selector-type', this.type);

            var field = createElement('div', 'darklock-selector__field');
            this.display = createElement('input', 'darklock-selector__input');
            this.display.type = 'text';
            this.display.id = this.uid + '-input';
            this.display.autocomplete = 'off';
            this.display.spellcheck = false;
            this.display.placeholder = this.placeholder;
            this.display.setAttribute('role', 'combobox');
            this.display.setAttribute('aria-autocomplete', 'list');
            this.display.setAttribute('aria-haspopup', 'listbox');
            this.display.setAttribute('aria-expanded', 'false');
            this.display.setAttribute('aria-controls', this.uid + '-listbox');

            ['aria-label', 'aria-labelledby', 'aria-invalid'].forEach(function (attribute) {
                var value = this.control.getAttribute(attribute);
                if (value !== null) this.display.setAttribute(attribute, value);
            }, this);

            this.clearButton = createElement('button', 'darklock-selector__button', '\u00d7');
            this.clearButton.type = 'button';
            this.clearButton.setAttribute('aria-label', 'Clear selection');
            this.clearButton.title = 'Clear selection';

            this.toggleButton = createElement('button', 'darklock-selector__button', '\u25be');
            this.toggleButton.type = 'button';
            this.toggleButton.setAttribute('aria-label', 'Toggle options');
            this.toggleButton.title = 'Toggle options';
            this.toggleButton.setAttribute('aria-controls', this.uid + '-listbox');
            this.toggleButton.setAttribute('aria-expanded', 'false');

            var actions = createElement('div', 'darklock-selector__actions');
            actions.appendChild(this.clearButton);
            actions.appendChild(this.toggleButton);
            field.appendChild(this.display);
            field.appendChild(actions);

            this.status = createElement('span', 'darklock-selector__status');
            this.status.id = this.uid + '-status';
            this.status.setAttribute('role', 'status');
            this.status.setAttribute('aria-live', 'polite');
            this.status.hidden = true;
            appendDescribedBy(this.display, this.status.id);

            this.listbox = createElement('div', 'darklock-selector__list');
            this.listbox.id = this.uid + '-listbox';
            this.listbox.setAttribute('role', 'listbox');
            this.listbox.hidden = true;

            this.wrapper.appendChild(field);
            this.wrapper.appendChild(this.status);
            this.wrapper.appendChild(this.listbox);
            this.control.insertAdjacentElement('afterend', this.wrapper);

            this.retargetLabels();
            if (!this.originalHidden) this.control.classList.add('darklock-selector__native');
            this.control.setAttribute('aria-hidden', 'true');
            this.control.setAttribute('tabindex', '-1');
            this.control.setAttribute(ENHANCED_ATTRIBUTE, 'true');
            this.bindEvents();
            this.syncFromControl();
            this.syncDisabledState();
            this.mounted = true;
        }

        retargetLabels() {
            if (!this.control.id || !this.control.labels) return;
            Array.from(this.control.labels).forEach(function (label) {
                if (label.htmlFor !== this.control.id) return;
                this.originalLabelTargets.push({ label: label, htmlFor: label.htmlFor });
                label.htmlFor = this.display.id;
            }, this);
        }

        bindEvents() {
            this.onDisplayFocus = this.handleDisplayFocus.bind(this);
            this.onDisplayInput = this.handleDisplayInput.bind(this);
            this.onDisplayKeyDown = this.handleDisplayKeyDown.bind(this);
            this.onToggleClick = this.handleToggleClick.bind(this);
            this.onClearClick = this.handleClearClick.bind(this);
            this.onListMouseDown = this.handleListMouseDown.bind(this);
            this.onListClick = this.handleListClick.bind(this);
            this.onControlChange = this.handleControlChange.bind(this);
            this.onControlInvalid = this.handleControlInvalid.bind(this);
            this.onFormReset = this.handleFormReset.bind(this);

            this.display.addEventListener('focus', this.onDisplayFocus);
            this.display.addEventListener('input', this.onDisplayInput);
            this.display.addEventListener('keydown', this.onDisplayKeyDown);
            this.toggleButton.addEventListener('click', this.onToggleClick);
            this.clearButton.addEventListener('click', this.onClearClick);
            this.listbox.addEventListener('mousedown', this.onListMouseDown);
            this.listbox.addEventListener('click', this.onListClick);
            this.control.addEventListener('input', this.onControlChange);
            this.control.addEventListener('change', this.onControlChange);
            this.control.addEventListener('invalid', this.onControlInvalid, true);
            if (this.control.form) this.control.form.addEventListener('reset', this.onFormReset);

            if (window.MutationObserver) {
                this.attributeObserver = new MutationObserver(function (mutations) {
                    var guildChanged = mutations.some(function (mutation) {
                        return mutation.attributeName === 'data-guild-id';
                    });
                    this.syncDisabledState();
                    this.display.setAttribute('aria-invalid', this.control.getAttribute('aria-invalid') || 'false');
                    if (guildChanged) this.refresh();
                }.bind(this));
                this.attributeObserver.observe(this.control, {
                    attributes: true,
                    attributeFilter: ['disabled', 'readonly', 'required', 'aria-invalid', 'data-guild-id']
                });
            }
        }

        unbindEvents() {
            if (!this.display) return;
            this.display.removeEventListener('focus', this.onDisplayFocus);
            this.display.removeEventListener('input', this.onDisplayInput);
            this.display.removeEventListener('keydown', this.onDisplayKeyDown);
            this.toggleButton.removeEventListener('click', this.onToggleClick);
            this.clearButton.removeEventListener('click', this.onClearClick);
            this.listbox.removeEventListener('mousedown', this.onListMouseDown);
            this.listbox.removeEventListener('click', this.onListClick);
            this.control.removeEventListener('input', this.onControlChange);
            this.control.removeEventListener('change', this.onControlChange);
            this.control.removeEventListener('invalid', this.onControlInvalid, true);
            if (this.control.form) this.control.form.removeEventListener('reset', this.onFormReset);
            if (this.attributeObserver) this.attributeObserver.disconnect();
        }

        syncDisabledState() {
            if (!this.mounted && !this.display) return;
            var disabled = Boolean(this.control.disabled || this.control.readOnly);
            this.display.disabled = disabled;
            this.toggleButton.disabled = disabled;
            this.clearButton.disabled = disabled;
            this.wrapper.setAttribute('aria-disabled', disabled ? 'true' : 'false');
            if (disabled) this.close(true);
        }

        currentControlLabel() {
            var id = text(this.control.value);
            if (!id) return '';
            var item = this.items.find(function (entry) { return entry.id === id; });
            if (item) return item.label;
            var configured = text(this.control.getAttribute('data-selected-label'));
            if (configured) return configured;
            if (this.control.tagName === 'SELECT' && this.control.selectedOptions && this.control.selectedOptions[0]) {
                return text(this.control.selectedOptions[0].textContent) || id;
            }
            return id;
        }

        syncFromControl() {
            if (!this.display) return;
            var id = text(this.control.value);
            this.selectedItem = this.items.find(function (item) { return item.id === id; }) || null;
            this.display.value = this.currentControlLabel();
            this.query = '';
            this.updateClearButton();
        }

        handleControlChange() {
            if (this.internalUpdate) return;
            this.syncFromControl();
            if (this.isOpen()) this.renderCurrentList();
        }

        handleControlInvalid(event) {
            if (!this.mounted || !this.display) return;
            event.preventDefault();
            this.display.setAttribute('aria-invalid', 'true');
            this.announce(this.control.validationMessage || 'Choose a valid option.', 'error');
            this.display.focus();
        }

        handleFormReset() {
            window.setTimeout(function () { this.syncFromControl(); }.bind(this), 0);
        }

        handleDisplayFocus() {
            this.open();
            if (this.control.value && !this.query) this.display.select();
            if (this.type === 'member' && this.memberMinQuery === 0 && this.loadedQuery === null) {
                this.scheduleMemberSearch();
            }
        }

        handleDisplayInput() {
            this.query = this.display.value.trim();
            if (this.control.value) this.setControlValue('', null, true, true);
            this.open();

            if (this.type === 'member') this.scheduleMemberSearch();
            else this.renderStaticList();
        }

        handleDisplayKeyDown(event) {
            if (event.key === 'ArrowDown') {
                event.preventDefault();
                this.open();
                this.moveActive(1);
            } else if (event.key === 'ArrowUp') {
                event.preventDefault();
                this.open();
                this.moveActive(-1);
            } else if (event.key === 'Home' && this.isOpen()) {
                event.preventDefault();
                this.moveActive('first');
            } else if (event.key === 'End' && this.isOpen()) {
                event.preventDefault();
                this.moveActive('last');
            } else if (event.key === 'Enter' && this.isOpen() && this.activeNode) {
                event.preventDefault();
                this.activateNode(this.activeNode);
            } else if (event.key === 'Escape' && this.isOpen()) {
                event.preventDefault();
                event.stopPropagation();
                this.close(true);
            } else if (event.key === 'Tab') {
                this.close(true);
            }
        }

        handleToggleClick() {
            if (this.isOpen()) {
                this.close(true);
                return;
            }
            this.display.focus();
            this.open();
        }

        handleClearClick() {
            this.setControlValue('', null, true, false);
            this.query = '';
            this.display.focus();
            this.open();
            this.renderCurrentList();
        }

        handleListMouseDown(event) {
            var option = event.target.closest('[role="option"]');
            if (option && this.listbox.contains(option)) event.preventDefault();
        }

        handleListClick(event) {
            var option = event.target.closest('[role="option"]');
            if (!option || !this.listbox.contains(option)) return;
            this.activateNode(option);
        }

        isOpen() {
            return Boolean(this.listbox && !this.listbox.hidden);
        }

        open() {
            if (!this.mounted || this.display.disabled) return;
            if (activeInstance && activeInstance !== this) activeInstance.close(true);
            activeInstance = this;
            this.listbox.hidden = false;
            this.display.setAttribute('aria-expanded', 'true');
            this.toggleButton.setAttribute('aria-expanded', 'true');
            this.renderCurrentList();
        }

        close(restoreLabel) {
            if (!this.listbox) return;
            this.listbox.hidden = true;
            this.display.setAttribute('aria-expanded', 'false');
            this.toggleButton.setAttribute('aria-expanded', 'false');
            this.setActiveNode(null);
            if (restoreLabel) {
                this.query = '';
                this.display.value = this.currentControlLabel();
            }
            if (activeInstance === this) activeInstance = null;
        }

        updateClearButton() {
            if (!this.clearButton) return;
            this.clearButton.hidden = !this.allowClear || !text(this.control.value);
        }

        setControlValue(id, item, emitEvents, preserveDisplay) {
            var value = text(id);
            var changed = this.control.value !== value;

            if (this.control.tagName === 'SELECT' && value) {
                var existing = Array.from(this.control.options).find(function (option) {
                    return option.value === value;
                });
                if (!existing) {
                    existing = document.createElement('option');
                    existing.value = value;
                    existing.textContent = item ? item.label : value;
                    this.control.appendChild(existing);
                }
            }

            this.internalUpdate = true;
            this.control.value = value;
            this.internalUpdate = false;
            this.selectedItem = item || null;
            if (!preserveDisplay) this.display.value = item ? item.label : '';
            if (value && this.control.getAttribute('aria-invalid') !== 'true') {
                this.display.setAttribute('aria-invalid', 'false');
            }
            this.updateClearButton();

            if (emitEvents && changed) {
                this.internalUpdate = true;
                dispatchControlEvents(this.control);
                this.internalUpdate = false;
            }
        }

        selectItem(item) {
            if (!item || item.disabled) return;
            this.setControlValue(item.id, item, true, false);
            this.query = '';
            this.close(false);
            this.display.focus();
        }

        activateNode(node) {
            if (!node || node.getAttribute('aria-disabled') === 'true') return;
            if (node.getAttribute('data-action') === 'load-more') {
                this.loadMoreMembers();
                return;
            }
            var index = Number(node.getAttribute('data-item-index'));
            if (Number.isInteger(index)) this.selectItem(this.renderedItems[index]);
        }

        renderCurrentList() {
            if (this.type === 'member') this.renderMemberResults();
            else this.renderStaticList();
        }

        clearList() {
            while (this.listbox.firstChild) this.listbox.removeChild(this.listbox.firstChild);
            this.renderedItems = [];
            this.setActiveNode(null);
        }

        renderState(message, tone) {
            this.clearList();
            var state = createElement('div', 'darklock-selector__state', message);
            state.setAttribute('role', 'option');
            state.setAttribute('aria-selected', 'false');
            state.setAttribute('aria-disabled', 'true');
            if (tone === 'error') state.classList.add('darklock-selector__state--error');
            this.listbox.appendChild(state);
        }

        createOption(item, index) {
            var option = createElement('div', 'darklock-selector__option');
            option.id = this.uid + '-option-' + index;
            option.setAttribute('role', 'option');
            option.setAttribute('aria-selected', this.control.value === item.id ? 'true' : 'false');
            option.setAttribute('aria-disabled', item.disabled ? 'true' : 'false');
            option.setAttribute('data-item-index', String(index));

            var primary = createElement('div', 'darklock-selector__primary');
            if (item.color) {
                var swatch = createElement('span', 'darklock-selector__swatch');
                swatch.style.backgroundColor = item.color;
                swatch.title = 'Role color ' + item.color;
                swatch.setAttribute('aria-hidden', 'true');
                primary.appendChild(swatch);
            }
            primary.appendChild(createElement('span', 'darklock-selector__name', item.label));
            option.appendChild(primary);

            if (item.meta) option.appendChild(createElement('div', 'darklock-selector__meta', item.meta));
            if (item.warnings.length) {
                option.appendChild(createElement('div', 'darklock-selector__warning', item.warnings.join(' ')));
            }
            return option;
        }

        renderOptions(items) {
            this.clearList();
            this.renderedItems = items;
            items.forEach(function (item, index) {
                this.listbox.appendChild(this.createOption(item, index));
            }, this);
        }

        renderStaticList() {
            if (this.busy && !this.loaded) {
                this.renderState('Loading server ' + this.type + 's...');
                return;
            }
            if (!this.loaded) {
                this.renderState('Server ' + this.type + 's are unavailable.', 'error');
                return;
            }

            var query = this.query.toLowerCase();
            var filtered = this.items.filter(function (item) {
                if (!query) return true;
                return [item.label, item.meta, item.warnings.join(' ')].join(' ').toLowerCase().includes(query);
            });
            if (!filtered.length) {
                this.renderState(query ? 'No matching ' + this.type + 's found.' : 'No ' + this.type + 's are available.');
                return;
            }
            this.renderOptions(filtered);
            this.setInitialActiveNode();
        }

        renderMemberPrompt() {
            var message = this.memberMinQuery > 0
                ? 'Type at least ' + this.memberMinQuery + ' characters to search members.'
                : 'Type a name or username to search members.';
            this.renderState(message);
        }

        renderMemberResults() {
            if (this.busy && this.loadedQuery === null) {
                this.renderState('Searching members...');
                return;
            }
            if (this.loadedQuery === null) {
                this.renderMemberPrompt();
                return;
            }
            if (this.memberError && !this.items.length) {
                this.renderState(this.memberError, 'error');
                return;
            }
            if (!this.items.length) {
                this.renderState('No members found.');
                return;
            }

            this.renderOptions(this.items);
            if (this.memberError) {
                var errorState = createElement('div', 'darklock-selector__state darklock-selector__state--error', this.memberError);
                errorState.setAttribute('role', 'presentation');
                this.listbox.appendChild(errorState);
            }
            if (this.memberMeta) {
                var summary = this.items.length + (this.items.length === 1 ? ' member' : ' members');
                if (this.memberMeta.total !== null) summary += ' of ' + this.memberMeta.total;
                if (this.memberMeta.hasMore) summary += '. More results available.';
                var summaryState = createElement('div', 'darklock-selector__state', summary);
                summaryState.setAttribute('role', 'presentation');
                this.listbox.appendChild(summaryState);

                if (this.memberMeta.hasMore && this.memberMeta.nextCursor) {
                    var loadMore = createElement('div', 'darklock-selector__option', this.busy ? 'Loading more members...' : 'Load more members');
                    loadMore.id = this.uid + '-load-more';
                    loadMore.setAttribute('role', 'option');
                    loadMore.setAttribute('aria-selected', 'false');
                    loadMore.setAttribute('aria-disabled', this.busy ? 'true' : 'false');
                    loadMore.setAttribute('data-action', 'load-more');
                    this.listbox.appendChild(loadMore);
                }
            }
            this.setInitialActiveNode();
        }

        navigableNodes() {
            return Array.from(this.listbox.querySelectorAll('[role="option"]')).filter(function (node) {
                return node.getAttribute('aria-disabled') !== 'true';
            });
        }

        setInitialActiveNode() {
            var nodes = this.navigableNodes();
            if (!nodes.length) return;
            var selected = nodes.find(function (node) { return node.getAttribute('aria-selected') === 'true'; });
            this.setActiveNode(selected || null);
        }

        setActiveNode(node) {
            if (this.activeNode) this.activeNode.removeAttribute('data-active');
            this.activeNode = node || null;
            if (!this.activeNode) {
                if (this.display) this.display.removeAttribute('aria-activedescendant');
                return;
            }
            this.activeNode.setAttribute('data-active', 'true');
            this.display.setAttribute('aria-activedescendant', this.activeNode.id);
            if (typeof this.activeNode.scrollIntoView === 'function') {
                try {
                    this.activeNode.scrollIntoView({ block: 'nearest' });
                } catch (error) {
                    this.activeNode.scrollIntoView(false);
                }
            }
        }

        moveActive(direction) {
            var nodes = this.navigableNodes();
            if (!nodes.length) return;
            var index = nodes.indexOf(this.activeNode);
            if (direction === 'first') index = 0;
            else if (direction === 'last') index = nodes.length - 1;
            else if (index === -1) index = direction < 0 ? nodes.length - 1 : 0;
            else index = (index + direction + nodes.length) % nodes.length;
            this.setActiveNode(nodes[index]);
        }

        announce(message, tone) {
            if (!this.status) return;
            this.status.textContent = message || '';
            this.status.hidden = !message;
            this.status.setAttribute('role', tone === 'error' ? 'alert' : 'status');
            this.status.setAttribute('aria-live', tone === 'error' ? 'assertive' : 'polite');
            this.status.classList.toggle('darklock-selector__status--error', tone === 'error');
            this.status.classList.toggle('darklock-selector__status--warning', tone === 'warning');
        }

        async loadStatic(initialLoad) {
            var requestId = ++this.requestSerial;
            this.busy = true;
            this.syncDisabledState();
            this.announce('Loading server ' + this.type + 's...');
            if (this.isOpen()) this.renderStaticList();

            try {
                var payload = await requestJson(endpointFor(this.type, this.guildId), this.guildId);
                if (requestId !== this.requestSerial) return;

                this.items = this.type === 'role'
                    ? normalizeRoles(payload, this.allowUnmanageable)
                    : normalizeChannels(payload, this.requiredPermissions);
                this.loaded = true;
                this.failed = false;
                this.syncFromControl();
                this.announce(this.items.length + ' server ' + this.type + (this.items.length === 1 ? '' : 's') + ' loaded.');
                if (this.isOpen()) this.renderStaticList();
                this.dispatchLifecycle('darklock-selector-ready', { count: this.items.length });
            } catch (error) {
                if (requestId !== this.requestSerial) return;
                this.failed = true;
                if (initialLoad) {
                    this.teardownUi();
                    this.showNativeFallback('Could not load server ' + this.type + 's. ' + firstText(error && error.message));
                } else {
                    this.announce('Could not refresh server ' + this.type + 's. The previous options are still available.', 'error');
                    if (this.isOpen()) this.renderStaticList();
                    this.dispatchLifecycle('darklock-selector-error', { error: error });
                }
            } finally {
                if (requestId === this.requestSerial) {
                    this.busy = false;
                    this.syncDisabledState();
                }
            }
        }

        scheduleMemberSearch() {
            window.clearTimeout(this.searchTimer);
            this.cancelRequest();
            this.requestSerial += 1;
            var query = this.query;
            this.memberError = '';
            if (query.length < this.memberMinQuery) {
                this.loadedQuery = null;
                this.items = [];
                this.memberMeta = null;
                this.busy = false;
                this.announce('');
                this.renderMemberPrompt();
                return;
            }

            this.busy = true;
            this.loadedQuery = null;
            this.listbox.setAttribute('aria-busy', 'true');
            this.renderState('Searching members...');
            this.announce('Searching members...');
            this.searchTimer = window.setTimeout(function () {
                this.searchMembers(query, false, '');
            }.bind(this), this.memberDebounce);
        }

        async searchMembers(query, append, cursor) {
            this.cancelRequest();
            var requestId = ++this.requestSerial;
            var fallBackToNative = false;
            if (window.AbortController) this.abortController = new AbortController();
            this.busy = true;
            this.listbox.setAttribute('aria-busy', 'true');
            if (append) this.renderMemberResults();

            var parameters = new URLSearchParams();
            parameters.set('q', query);
            parameters.set('limit', String(this.memberLimit));
            if (cursor) parameters.set('cursor', cursor);
            var url = endpointFor('member', this.guildId) + '?' + parameters.toString();

            try {
                var payload = await requestJson(
                    url,
                    this.guildId,
                    this.abortController ? this.abortController.signal : undefined
                );
                if (requestId !== this.requestSerial || query !== this.query) return;

                var members = normalizeMembers(payload);
                if (append) {
                    var existingIds = new Set(this.items.map(function (item) { return item.id; }));
                    members.forEach(function (item) {
                        if (!existingIds.has(item.id)) {
                            existingIds.add(item.id);
                            this.items.push(item);
                        }
                    }, this);
                } else {
                    this.items = members;
                }
                this.loadedQuery = query;
                this.memberMeta = normalizeMemberMeta(payload, this.memberLimit, cursor);
                this.memberError = '';
                this.hasSuccessfulMemberSearch = true;
                this.announce(this.items.length ? this.items.length + ' members found.' : 'No members found.');
                this.dispatchLifecycle('darklock-selector-results', {
                    count: this.items.length,
                    meta: this.memberMeta
                });
            } catch (error) {
                if (error && error.name === 'AbortError') return;
                if (requestId !== this.requestSerial) return;
                if (!append) {
                    this.items = [];
                    this.loadedQuery = query;
                    this.memberMeta = null;
                }
                this.memberError = 'Could not search members. Try again.';
                fallBackToNative = !append && !this.hasSuccessfulMemberSearch;
                this.announce('Member search failed. The existing selection has been preserved.', 'error');
                this.renderMemberResults();
                if (!fallBackToNative) this.dispatchLifecycle('darklock-selector-error', { error: error });
                return;
            } finally {
                if (requestId === this.requestSerial) {
                    this.busy = false;
                    if (this.listbox) this.listbox.removeAttribute('aria-busy');
                    this.abortController = null;
                    if (fallBackToNative) {
                        this.teardownUi();
                        this.showNativeFallback('Member search is unavailable.');
                    } else if (this.isOpen() && this.loadedQuery !== null) {
                        this.renderMemberResults();
                    }
                }
            }
        }

        loadMoreMembers() {
            if (this.busy || !this.memberMeta || !this.memberMeta.nextCursor || this.loadedQuery === null) return;
            this.searchMembers(this.loadedQuery, true, this.memberMeta.nextCursor);
        }

        cancelRequest() {
            if (this.abortController) {
                this.abortController.abort();
                this.abortController = null;
            }
        }

        async refresh() {
            window.clearTimeout(this.searchTimer);
            this.cancelRequest();
            this.requestSerial += 1;
            var previousGuildId = this.guildId;
            this.guildId = resolveGuildId(this.control);
            var guildChanged = Boolean(previousGuildId && previousGuildId !== this.guildId);
            this.removeNativeFallback();

            if (!this.guildId) {
                if (this.mounted) this.teardownUi();
                this.showNativeFallback('Select a server before using this field.');
                return this;
            }
            if (!this.mounted) this.build();

            this.query = '';
            this.loadedQuery = null;
            this.memberMeta = null;
            this.memberError = '';
            if (this.type === 'member') {
                this.items = [];
                this.loaded = true;
                this.failed = false;
                this.hasSuccessfulMemberSearch = false;
                this.syncFromControl();
                this.renderMemberPrompt();
                this.announce('Member search is ready.');
                return this;
            }

            if (guildChanged) {
                this.items = [];
                this.loaded = false;
            }
            await this.loadStatic(!this.loaded);
            return this;
        }

        showNativeFallback(message) {
            this.failed = true;
            this.removeNativeFallback();
            this.nativeFallback = createElement(
                'span',
                'darklock-selector-fallback',
                message + ' The original form control and its value are preserved.'
            );
            this.nativeFallback.id = this.uid + '-fallback';
            this.nativeFallback.setAttribute('role', 'alert');
            this.control.insertAdjacentElement('afterend', this.nativeFallback);
            appendDescribedBy(this.control, this.nativeFallback.id);
            this.dispatchLifecycle('darklock-selector-error', { message: message });
        }

        removeNativeFallback() {
            if (this.nativeFallback) this.nativeFallback.remove();
            this.nativeFallback = null;
            if (this.originalAriaDescribedBy === null) this.control.removeAttribute('aria-describedby');
            else this.control.setAttribute('aria-describedby', this.originalAriaDescribedBy);
        }

        dispatchLifecycle(name, detail) {
            var event;
            try {
                event = new CustomEvent(name, {
                    bubbles: true,
                    detail: Object.assign({ selector: this, type: this.type, guildId: this.guildId }, detail || {})
                });
            } catch (error) {
                return;
            }
            this.control.dispatchEvent(event);
        }

        teardownUi() {
            if (!this.mounted && !this.wrapper) return;
            window.clearTimeout(this.searchTimer);
            this.cancelRequest();
            this.close(false);
            this.unbindEvents();
            this.originalLabelTargets.forEach(function (entry) { entry.label.htmlFor = entry.htmlFor; });
            this.originalLabelTargets = [];
            if (this.wrapper) this.wrapper.remove();
            this.wrapper = null;
            this.display = null;
            this.listbox = null;
            this.status = null;
            this.clearButton = null;
            this.toggleButton = null;
            this.control.hidden = this.originalHidden;
            if (!this.originalHadNativeClass) this.control.classList.remove('darklock-selector__native');
            if (this.originalAriaHidden === null) this.control.removeAttribute('aria-hidden');
            else this.control.setAttribute('aria-hidden', this.originalAriaHidden);
            if (this.originalTabIndex === null) this.control.removeAttribute('tabindex');
            else this.control.setAttribute('tabindex', this.originalTabIndex);
            this.control.removeAttribute(ENHANCED_ATTRIBUTE);
            this.mounted = false;
        }

        destroy() {
            this.requestSerial += 1;
            this.teardownUi();
            this.removeNativeFallback();
            instances.delete(this.control);
            liveInstances.delete(this);
        }
    }

    function isSupportedControl(control) {
        if (!control || control.nodeType !== 1) return false;
        if (control.tagName !== 'SELECT' && control.tagName !== 'INPUT') return false;
        if (control.tagName === 'SELECT' && control.multiple) return false;
        if (control.tagName === 'INPUT') {
            var unsupported = ['button', 'checkbox', 'file', 'image', 'radio', 'range', 'reset', 'submit'];
            if (unsupported.indexOf((control.type || 'text').toLowerCase()) !== -1) return false;
        }
        return VALID_TYPES.has(text(control.getAttribute('data-darklock-selector')).toLowerCase());
    }

    function enhance(control) {
        if (!isSupportedControl(control)) return null;
        if (instances.has(control)) return instances.get(control);
        if (control.getAttribute(ENHANCED_ATTRIBUTE) === 'true') return null;

        var type = text(control.getAttribute('data-darklock-selector')).toLowerCase();
        var instance = new DarklockSelector(control, type);
        instances.set(control, instance);
        liveInstances.add(instance);
        instance.ready = instance.initialize().catch(function (error) {
            instance.teardownUi();
            instance.showNativeFallback('The enhanced selector could not start. ' + firstText(error && error.message));
            return instance;
        });
        return instance;
    }

    function scan(root) {
        var controls = [];
        if (root && root.nodeType === 1 && root.matches(MARKER)) controls.push(root);
        if (root && typeof root.querySelectorAll === 'function') {
            controls = controls.concat(Array.from(root.querySelectorAll(MARKER)));
        }
        return controls.map(enhance).filter(Boolean);
    }

    function init(root) {
        return scan(root || document);
    }

    function refreshAll() {
        return Promise.all(Array.from(liveInstances).map(function (instance) {
            return instance.refresh();
        }));
    }

    function start() {
        init(document);
        if (!window.MutationObserver || !document.body || observer) return;
        observer = new MutationObserver(function (mutations) {
            mutations.forEach(function (mutation) {
                Array.from(mutation.addedNodes).forEach(function (node) {
                    if (node.nodeType === 1) scan(node);
                });
            });
        });
        observer.observe(document.body, { childList: true, subtree: true });
    }

    document.addEventListener('pointerdown', function (event) {
        if (!activeInstance || !activeInstance.wrapper) return;
        if (!activeInstance.wrapper.contains(event.target)) activeInstance.close(true);
    });

    document.addEventListener('keydown', function (event) {
        if (event.key !== 'Escape' || !activeInstance) return;
        var instance = activeInstance;
        var focusSelector = Boolean(instance.wrapper && instance.wrapper.contains(event.target));
        instance.close(true);
        if (focusSelector && instance.display) instance.display.focus();
    }, true);

    window.addEventListener('storage', function (event) {
        if (event.key === 'selectedGuildId' && event.newValue !== event.oldValue) refreshAll();
    });

    window.DarklockSelectors = Object.freeze({
        init: init,
        enhance: enhance,
        get: function (control) { return instances.get(control) || null; },
        refresh: function (control) {
            var instance = instances.get(control) || enhance(control);
            return instance ? instance.refresh() : Promise.resolve(null);
        },
        refreshAll: refreshAll,
        destroy: function (control) {
            var instance = instances.get(control);
            if (instance) instance.destroy();
        },
        version: '1.0.0'
    });

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
    else start();
})();
