/**
 * DarkLock dashboard widget layout and picker.
 */
class WidgetSystem {
    constructor(opts = {}) {
        this.storageKey = opts.storageKey || 'dl_widget_layout';
        this.gridSelector = opts.gridSelector || '.widget-grid';
        this.allWidgets = Array.isArray(opts.widgets) ? opts.widgets : [];
        this.renderFn = opts.renderWidget;
        this.layout = [];
        this.grid = null;
        this._dragSrc = null;
        this._openSwitcher = null;
        this._activePicker = null;
        this._pickerTrigger = null;
        this._pickerKeyHandler = null;
        this._documentClickHandler = null;
    }

    init() {
        this.grid = document.querySelector(this.gridSelector);
        if (!this.grid) return this;

        this.layout = this._load();
        this._build();

        if (!this._documentClickHandler) {
            this._documentClickHandler = (event) => {
                if (this._openSwitcher
                    && !event.target.closest('.ws-sw-menu')
                    && !event.target.closest('.ws-switch-btn')) {
                    this._closeSw();
                }
            };
            document.addEventListener('click', this._documentClickHandler);
        }

        return this;
    }

    refresh() {
        this._build();
    }

    toggleEditMode() { /* Kept for compatibility with existing dashboard controls. */ }

    resetLayout() {
        try {
            localStorage.removeItem(this.storageKey);
        } catch (_) {
            // The dashboard remains usable when storage is unavailable.
        }
        this.layout = this.allWidgets.map((widget) => this._def(widget));
        this._save();
        this._build();
    }

    _def(widget) {
        const defaultView = widget.defaultView || widget.views?.[0]?.id || 'default';
        return {
            id: widget.id,
            viewId: defaultView,
            colSpan: widget.colSpan === 2 ? 2 : 1,
            visible: true
        };
    }

    _load() {
        const defaults = this.allWidgets.map((widget) => this._def(widget));

        try {
            const raw = localStorage.getItem(this.storageKey);
            if (!raw) return defaults;

            const saved = JSON.parse(raw);
            if (!Array.isArray(saved)) return defaults;

            const definitions = new Map(this.allWidgets.map((widget) => [widget.id, widget]));
            const seen = new Set();
            const layout = [];

            for (const candidate of saved) {
                if (!candidate || typeof candidate !== 'object') continue;
                if (typeof candidate.id !== 'string' || seen.has(candidate.id)) continue;

                const definition = definitions.get(candidate.id);
                if (!definition) continue;

                const availableViews = Array.isArray(definition.views)
                    ? definition.views.map((view) => view.id)
                    : [];
                const fallback = this._def(definition);

                layout.push({
                    id: candidate.id,
                    viewId: availableViews.includes(candidate.viewId)
                        ? candidate.viewId
                        : fallback.viewId,
                    colSpan: candidate.colSpan === 2 ? 2 : 1,
                    visible: typeof candidate.visible === 'boolean' ? candidate.visible : true
                });
                seen.add(candidate.id);
            }

            for (const item of defaults) {
                if (!seen.has(item.id)) layout.push(item);
            }

            return layout;
        } catch (_) {
            return defaults;
        }
    }

    _save() {
        try {
            localStorage.setItem(this.storageKey, JSON.stringify(this.layout));
        } catch (_) {
            // Layout persistence is optional; rendering should not fail with it.
        }
    }

    _build() {
        if (!this.grid) return;

        this._closeSw();
        this.grid.replaceChildren();

        const visible = this.layout.filter((item) => item.visible);
        const hidden = this.layout.filter((item) => !item.visible);
        const renderTargets = new Map();

        for (const item of visible) {
            const definition = this.allWidgets.find((widget) => widget.id === item.id);
            if (!definition) continue;

            const cell = this._cell(item, definition);
            renderTargets.set(item.id, cell.querySelector('.ws-body'));
            this.grid.appendChild(cell);
        }

        const addButton = document.createElement('button');
        addButton.type = 'button';
        addButton.className = 'ws-add-btn';
        const canCreateChart = Boolean(window._dlChartBuilder?.open);
        const addLabel = hidden.length > 0
            ? 'Add widget'
            : (canCreateChart ? 'Create chart' : 'Manage widgets');
        addButton.setAttribute('aria-label', addLabel);
        addButton.append(
            this._icon(hidden.length > 0 ? 'plus-circle' : (canCreateChart ? 'palette' : 'sliders-h')),
            this._textElement('small', addLabel)
        );
        addButton.addEventListener('click', () => this._picker(addButton));
        this.grid.appendChild(addButton);

        if (typeof this.renderFn !== 'function') return;

        for (const item of visible) {
            const body = renderTargets.get(item.id);
            if (!body) continue;

            try {
                this.renderFn(item.id, item.viewId, body);
            } catch (_) {
                const message = this._textElement('p', 'This widget could not be displayed.');
                message.className = 'ws-error';
                message.setAttribute('role', 'alert');
                body.replaceChildren(message);
            }
        }
    }

    _cell(item, definition) {
        const cell = document.createElement('div');
        cell.className = 'ws-cell';
        cell.dataset.wid = item.id;
        if (item.colSpan > 1) cell.style.gridColumn = 'span 2';

        const card = document.createElement('div');
        card.className = 'chart-container ws-card';

        const header = document.createElement('div');
        header.className = 'ws-card-header';

        const currentView = definition.views?.find((view) => view.id === item.viewId)
            || definition.views?.[0]
            || {};
        const titleText = currentView.label || definition.title || item.id;
        const title = document.createElement('div');
        title.className = 'chart-title ws-card-title';
        title.append(
            this._icon(currentView.icon || definition.icon || 'chart-bar'),
            this._textElement('span', titleText)
        );
        header.appendChild(title);

        const controls = document.createElement('div');
        controls.className = 'ws-controls';

        const drag = this._controlButton(`Drag ${titleText} to reorder`, 'grip-vertical');
        drag.style.cursor = 'grab';
        drag.addEventListener('mousedown', () => {
            cell.draggable = true;
        });
        controls.appendChild(drag);

        if (definition.views && definition.views.length > 1) {
            const switcherWrapper = document.createElement('span');
            switcherWrapper.className = 'ws-switch-wrap';
            const switcher = this._controlButton(`Change ${titleText} view`, 'layer-group');
            switcher.classList.add('ws-switch-btn');
            switcher.setAttribute('aria-haspopup', 'menu');
            switcher.setAttribute('aria-expanded', 'false');
            switcher.addEventListener('click', (event) => {
                event.stopPropagation();
                if (this._openSwitcher) {
                    this._closeSw();
                } else {
                    this._openSw(switcher, item, definition);
                }
            });
            switcherWrapper.appendChild(switcher);
            controls.appendChild(switcherWrapper);
        }

        const remove = this._controlButton(`Remove ${titleText}`, 'times');
        remove.classList.add('ws-remove-btn');
        remove.addEventListener('click', (event) => {
            event.stopPropagation();
            item.visible = false;
            this._save();
            this._build();
        });
        controls.appendChild(remove);

        header.appendChild(controls);
        card.appendChild(header);

        const body = document.createElement('div');
        body.className = 'ws-body chart-wrapper';
        body.setAttribute('aria-live', 'polite');
        card.appendChild(body);
        cell.appendChild(card);

        cell.draggable = false;
        cell.addEventListener('dragstart', (event) => {
            this._dragSrc = cell;
            event.dataTransfer.setData('text/plain', item.id);
            cell.classList.add('ws-dragging');
        });
        cell.addEventListener('dragend', () => {
            this._dragSrc = null;
            cell.draggable = false;
            cell.classList.remove('ws-dragging');
            this.grid?.querySelectorAll('.ws-over').forEach((candidate) => candidate.classList.remove('ws-over'));
        });
        cell.addEventListener('dragover', (event) => {
            event.preventDefault();
            if (cell !== this._dragSrc) cell.classList.add('ws-over');
        });
        cell.addEventListener('dragleave', (event) => {
            if (!cell.contains(event.relatedTarget)) cell.classList.remove('ws-over');
        });
        cell.addEventListener('drop', (event) => {
            event.preventDefault();
            event.stopPropagation();
            cell.classList.remove('ws-over');
            if (!this._dragSrc || this._dragSrc === cell) return;

            const sourceIndex = this.layout.findIndex((entry) => entry.id === this._dragSrc.dataset.wid);
            const targetIndex = this.layout.findIndex((entry) => entry.id === item.id);
            if (sourceIndex === -1 || targetIndex === -1) return;

            [this.layout[sourceIndex], this.layout[targetIndex]] = [this.layout[targetIndex], this.layout[sourceIndex]];
            this._save();
            this._build();
        });

        return cell;
    }

    _openSw(anchorButton, item, definition) {
        this._closeSw();

        const menu = document.createElement('div');
        menu.className = 'ws-sw-menu';
        menu.setAttribute('role', 'menu');
        menu.setAttribute('aria-label', 'Widget views');

        for (const view of definition.views) {
            const option = document.createElement('button');
            option.type = 'button';
            option.className = `ws-sw-opt${view.id === item.viewId ? ' active' : ''}`;
            option.setAttribute('role', 'menuitemradio');
            option.setAttribute('aria-checked', String(view.id === item.viewId));
            option.append(
                this._icon(view.icon || 'chart-bar'),
                document.createTextNode(view.label || view.id)
            );
            option.addEventListener('click', (event) => {
                event.stopPropagation();
                item.viewId = view.id;
                this._save();
                this._closeSw();
                this._build();
            });
            menu.appendChild(option);
        }

        menu.addEventListener('keydown', (event) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            this._closeSw();
            anchorButton.focus();
        });

        anchorButton.setAttribute('aria-expanded', 'true');
        const wrapper = anchorButton.closest('.ws-switch-wrap');
        if (!wrapper) return;
        wrapper.appendChild(menu);
        this._openSwitcher = menu;
        requestAnimationFrame(() => {
            menu.classList.add('open');
            menu.querySelector('button')?.focus();
        });
    }

    _closeSw() {
        if (!this._openSwitcher) return;
        const anchor = this._openSwitcher.closest('.ws-switch-wrap')?.querySelector('.ws-switch-btn');
        anchor?.setAttribute('aria-expanded', 'false');
        this._openSwitcher.remove();
        this._openSwitcher = null;
    }

    _picker(trigger) {
        this._closePicker(false);
        this._pickerTrigger = trigger || document.activeElement;

        const hidden = this.layout.filter((item) => !item.visible);
        const overlay = document.createElement('div');
        overlay.className = 'ws-picker-overlay';

        const box = document.createElement('section');
        box.className = 'ws-picker-box';
        box.setAttribute('role', 'dialog');
        box.setAttribute('aria-modal', 'true');
        box.setAttribute('aria-labelledby', 'ws-picker-title');

        const title = document.createElement('h2');
        title.id = 'ws-picker-title';
        title.className = 'ws-picker-title';
        title.append(this._icon('th-large'), document.createTextNode('Add a dashboard widget'));
        box.appendChild(title);

        const closeButton = this._controlButton('Close widget picker', 'times');
        closeButton.classList.add('ws-picker-close');
        closeButton.addEventListener('click', () => this._closePicker());
        box.appendChild(closeButton);

        const grid = document.createElement('div');
        grid.className = 'ws-picker-grid';

        for (const item of hidden) {
            const definition = this.allWidgets.find((widget) => widget.id === item.id);
            if (!definition) continue;

            const tile = document.createElement('button');
            tile.type = 'button';
            tile.className = 'ws-picker-tile';
            const icon = document.createElement('span');
            icon.className = 'ws-picker-tile-icon';
            icon.appendChild(this._icon(definition.icon || 'chart-bar'));
            tile.append(
                icon,
                this._textElement('strong', definition.title || definition.id),
                this._textElement('small', definition.description || 'Add this widget to the dashboard.')
            );
            tile.addEventListener('click', () => {
                item.visible = true;
                this._save();
                this._closePicker(false);
                this._build();
                const addedCell = [...(this.grid?.querySelectorAll('.ws-cell') || [])]
                    .find((candidate) => candidate.dataset.wid === item.id);
                addedCell?.querySelector('.ws-remove-btn')?.focus();
                this._pickerTrigger = null;
            });
            grid.appendChild(tile);
        }

        if (window._dlChartBuilder?.open) {
            const createTile = document.createElement('button');
            createTile.type = 'button';
            createTile.className = 'ws-picker-create';
            createTile.append(
                this._icon('palette'),
                this._textElement('strong', 'Create custom chart'),
                this._textElement('small', 'Build a chart with custom data, type, and colors.')
            );
            createTile.addEventListener('click', () => {
                this._closePicker(false);
                window._dlChartBuilder.open();
            });
            grid.appendChild(createTile);
        }

        if (!grid.children.length) {
            const empty = this._textElement('p', 'All available widgets are already on this dashboard.');
            empty.className = 'ws-picker-empty';
            grid.appendChild(empty);
        }

        box.appendChild(grid);
        overlay.appendChild(box);
        overlay.addEventListener('click', (event) => {
            if (event.target === overlay) this._closePicker();
        });

        this._pickerKeyHandler = (event) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                this._closePicker();
                return;
            }

            if (event.key !== 'Tab' || !this._activePicker) return;
            const focusable = [...this._activePicker.querySelectorAll('button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])')];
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
        };

        this._activePicker = overlay;
        document.body.appendChild(overlay);
        document.addEventListener('keydown', this._pickerKeyHandler);
        requestAnimationFrame(() => {
            overlay.classList.add('open');
            const initialFocus = grid.querySelector('button') || closeButton;
            initialFocus.focus();
        });
    }

    _closePicker(restoreFocus = true) {
        if (this._pickerKeyHandler) {
            document.removeEventListener('keydown', this._pickerKeyHandler);
            this._pickerKeyHandler = null;
        }
        this._activePicker?.remove();
        this._activePicker = null;

        if (restoreFocus
            && typeof HTMLElement !== 'undefined'
            && this._pickerTrigger instanceof HTMLElement) {
            this._pickerTrigger.focus();
        }
        if (restoreFocus) this._pickerTrigger = null;
    }

    _controlButton(label, iconName) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'ws-btn';
        button.title = label;
        button.setAttribute('aria-label', label);
        button.appendChild(this._icon(iconName));
        return button;
    }

    _icon(name) {
        const icon = document.createElement('i');
        const safeName = /^[a-z0-9-]+$/i.test(String(name)) ? String(name) : 'chart-bar';
        icon.className = `fas fa-${safeName}`;
        icon.setAttribute('aria-hidden', 'true');
        return icon;
    }

    _textElement(tagName, value) {
        const element = document.createElement(tagName);
        element.textContent = String(value ?? '');
        return element;
    }

}

window.WidgetSystem = WidgetSystem;
