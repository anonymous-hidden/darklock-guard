'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const WIDGET_SOURCE_PATH = path.join(ROOT, 'src/dashboard/public/js/widget-system.js');
const WIDGET_STYLE_PATH = path.join(ROOT, 'src/dashboard/public/css/widget-system.css');
const DASHBOARD_VIEW_PATH = path.join(ROOT, 'src/dashboard/views/index-modern.html');
const ANALYTICS_VIEW_PATH = path.join(ROOT, 'src/dashboard/views/analytics-modern.html');

const widgetSource = fs.readFileSync(WIDGET_SOURCE_PATH, 'utf8');

function createWidgetSystem(savedValue, widgets) {
    const storage = new Map();
    if (savedValue !== undefined) storage.set('test-layout', savedValue);

    const context = {
        window: {},
        localStorage: {
            getItem: (key) => storage.get(key) ?? null,
            setItem: (key, value) => storage.set(key, value),
            removeItem: (key) => storage.delete(key)
        }
    };
    context.window.window = context.window;
    vm.runInNewContext(widgetSource, context, { filename: WIDGET_SOURCE_PATH });

    return new context.window.WidgetSystem({
        storageKey: 'test-layout',
        widgets
    });
}

describe('dashboard widget system', () => {
    const widgets = [
        {
            id: 'threats',
            title: 'Threats',
            defaultView: 'bar',
            colSpan: 2,
            views: [{ id: 'bar' }, { id: 'line' }]
        },
        {
            id: 'members',
            title: 'Members',
            views: [{ id: 'total' }]
        }
    ];

    test('falls back to defaults when persisted layout JSON is invalid', () => {
        const system = createWidgetSystem('{not-json', widgets);

        expect(JSON.parse(JSON.stringify(system._load()))).toEqual([
            { id: 'threats', viewId: 'bar', colSpan: 2, visible: true },
            { id: 'members', viewId: 'total', colSpan: 1, visible: true }
        ]);
    });

    test('normalizes stale, duplicate, and invalid persisted layout entries', () => {
        const saved = JSON.stringify([
            { id: 'threats', viewId: 'unknown', colSpan: 99, visible: false },
            { id: 'threats', viewId: 'line', colSpan: 2, visible: true },
            { id: 'removed-widget', viewId: 'default', colSpan: 2, visible: true },
            null
        ]);
        const system = createWidgetSystem(saved, widgets);

        expect(JSON.parse(JSON.stringify(system._load()))).toEqual([
            { id: 'threats', viewId: 'bar', colSpan: 1, visible: false },
            { id: 'members', viewId: 'total', colSpan: 1, visible: true }
        ]);
    });

    test.each([DASHBOARD_VIEW_PATH, ANALYTICS_VIEW_PATH])(
        'loads the shared widget engine without an inline duplicate: %s',
        (viewPath) => {
            const html = fs.readFileSync(viewPath, 'utf8');

            expect(html).toContain('<script src="/js/widget-system.js?v=4"></script>');
            expect(html).not.toContain('widget-system-inline');
            expect(html).not.toContain('class WidgetSystem');
        }
    );

    test('uses semantic controls and an accessible modal picker', () => {
        expect(widgetSource).toContain("document.createElement('button')");
        expect(widgetSource).toContain("box.setAttribute('role', 'dialog')");
        expect(widgetSource).toContain("box.setAttribute('aria-modal', 'true')");
        expect(widgetSource).toContain("if (event.key === 'Escape')");
        expect(widgetSource).toContain("button.setAttribute('aria-label', label)");
        expect(widgetSource).toContain("wrapper.appendChild(menu)");
        expect(widgetSource).not.toContain("anchorButton.appendChild(menu)");
        expect(widgetSource).toContain('textContent =');
        expect(widgetSource).not.toMatch(/console\.(?:log|debug|warn|error)/);
        expect(widgetSource).not.toContain('.innerHTML =');
    });

    test('provides visible keyboard focus and responsive picker framing', () => {
        const css = fs.readFileSync(WIDGET_STYLE_PATH, 'utf8');

        expect(css).toContain('.ws-picker-tile:focus-visible');
        expect(css).toContain('.ws-picker-create:focus-visible');
        expect(css).toContain('@media (max-width: 520px)');
        expect(css).toContain('width: min(480px, 100%);');
    });
});
