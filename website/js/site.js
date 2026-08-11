/* Shared behavior for the public Darklock site. */
(function () {
    'use strict';

    var supportedLanguages = [
        { code: 'en', label: 'English' },
        { code: 'es', label: 'Español' },
        { code: 'fr', label: 'Français' },
        { code: 'de', label: 'Deutsch' },
        { code: 'pt', label: 'Português' }
    ];
    var languageStorageKey = 'darklock-public-language';
    var activeTranslations = null;

    document.querySelectorAll('.js-invite').forEach(function (link) {
        link.setAttribute('href', '/invite');
    });

    var nav = document.getElementById('siteNav');
    var toggle = document.getElementById('navToggle');
    var links = document.getElementById('navLinks');
    var lastFocused = null;

    function isMobileNav() {
        return window.matchMedia('(max-width: 720px)').matches;
    }

    function setMenu(open) {
        if (!toggle || !links) return;
        var wasOpen = toggle.getAttribute('aria-expanded') === 'true';
        links.classList.toggle('open', open);
        toggle.setAttribute('aria-expanded', String(open));
        toggle.setAttribute('aria-label', open
            ? localizedText('publicContent.accessibility.closeNavigation', 'Close navigation menu')
            : localizedText('publicContent.accessibility.openNavigation', 'Open navigation menu'));
        document.body.classList.toggle('nav-open', open && isMobileNav());
        if (open) {
            lastFocused = document.activeElement;
            var first = links.querySelector('a, button');
            if (first) first.focus();
        } else if (wasOpen && lastFocused && typeof lastFocused.focus === 'function') {
            lastFocused.focus();
        }
    }

    if (toggle && links) {
        toggle.addEventListener('click', function () {
            setMenu(toggle.getAttribute('aria-expanded') !== 'true');
        });
        links.addEventListener('click', function (event) {
            if (event.target.closest('a') && isMobileNav()) setMenu(false);
        });
        document.addEventListener('keydown', function (event) {
            if (event.key === 'Escape' && toggle.getAttribute('aria-expanded') === 'true') {
                setMenu(false);
                return;
            }
            if (event.key !== 'Tab' || toggle.getAttribute('aria-expanded') !== 'true' || !isMobileNav()) return;
            var focusable = Array.from(links.querySelectorAll('a[href], button:not([disabled])')).filter(function (el) {
                return !el.hidden && el.offsetParent !== null;
            });
            if (!focusable.length) return;
            var first = focusable[0];
            var last = focusable[focusable.length - 1];
            if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first.focus();
            }
        });
        window.addEventListener('resize', function () {
            if (!isMobileNav()) setMenu(false);
        }, { passive: true });
    }

    function onScroll() {
        if (nav) nav.classList.toggle('scrolled', window.scrollY > 8);
    }
    window.addEventListener('scroll', onScroll, { passive: true });
    onScroll();

    function getStoredLanguage() {
        var stored = localStorage.getItem(languageStorageKey);
        return supportedLanguages.some(function (item) { return item.code === stored; }) ? stored : 'en';
    }

    function getNested(object, path) {
        return path.split('.').reduce(function (value, key) {
            return value && typeof value === 'object' ? value[key] : undefined;
        }, object);
    }

    function localizedText(key, fallback) {
        var value = activeTranslations ? getNested(activeTranslations, key) : null;
        return typeof value === 'string' && value.trim() ? value : fallback;
    }

    function applyPublicNavigation(translations) {
        activeTranslations = translations;
        var routeKeys = {
            '/site/features': 'features',
            '/site/security': 'security',
            '/site/pricing': 'pricing',
            '/site/support': 'support',
            '/platform/status': 'status',
            '/dashboard': 'dashboard',
            '/invite': 'addDarklock'
        };
        document.querySelectorAll('#navLinks a').forEach(function (element) {
            if (element.hasAttribute('data-public-i18n')) return;
            var key;
            try { key = routeKeys[new URL(element.href, window.location.origin).pathname]; } catch (_) { key = null; }
            var value = key ? getNested(translations, 'publicNav.' + key) : null;
            if (typeof value === 'string' && value.trim()) element.textContent = value;
        });
        document.querySelectorAll('[data-public-i18n]').forEach(function (element) {
            var value = getNested(translations, 'publicNav.' + element.getAttribute('data-public-i18n'));
            if (typeof value === 'string' && value.trim()) element.textContent = value;
        });
        document.querySelectorAll('[data-i18n]').forEach(function (element) {
            var value = getNested(translations, element.getAttribute('data-i18n'));
            if (typeof value === 'string' && value.trim()) element.textContent = value;
        });
        document.querySelectorAll('[data-i18n-content]').forEach(function (element) {
            var value = getNested(translations, element.getAttribute('data-i18n-content'));
            if (typeof value === 'string' && value.trim()) element.setAttribute('content', value);
        });
        document.querySelectorAll('[data-i18n-aria-label]').forEach(function (element) {
            var value = getNested(translations, element.getAttribute('data-i18n-aria-label'));
            if (typeof value === 'string' && value.trim()) element.setAttribute('aria-label', value);
        });
        document.querySelectorAll('[data-i18n-placeholder]').forEach(function (element) {
            var value = getNested(translations, element.getAttribute('data-i18n-placeholder'));
            if (typeof value === 'string' && value.trim()) element.setAttribute('placeholder', value);
        });
    }

    function loadLanguage(code) {
        return fetch('/platform/static/locales/' + encodeURIComponent(code) + '.json', { credentials: 'same-origin' })
            .then(function (response) {
                if (!response.ok) throw new Error('Language file unavailable');
                return response.json();
            })
            .then(function (translations) {
                applyPublicNavigation(translations);
                document.documentElement.lang = code;
                localStorage.setItem(languageStorageKey, code);
                return code;
            })
            .catch(function () {
                if (code !== 'en') return loadLanguage('en');
                return 'en';
            });
    }

    function buildLanguageControl() {
        var slot = document.querySelector('[data-language-slot]');
        if (!slot && links) {
            slot = document.createElement('div');
            slot.className = 'language-slot';
            slot.setAttribute('data-language-slot', '');
            var action = links.querySelector('.nav-cta');
            links.insertBefore(slot, action || null);
        }
        if (!slot) return;
        var current = getStoredLanguage();
        var wrapper = document.createElement('div');
        wrapper.className = 'language-control';

        var trigger = document.createElement('button');
        trigger.type = 'button';
        trigger.className = 'language-trigger';
        trigger.id = 'public-language-trigger';
        trigger.setAttribute('aria-haspopup', 'menu');
        trigger.setAttribute('aria-expanded', 'false');
        trigger.setAttribute('aria-controls', 'public-language-menu');
        trigger.setAttribute('aria-label', 'Choose language');
        trigger.setAttribute('data-i18n-aria-label', 'publicContent.accessibility.chooseLanguage');

        var globe = document.createElement('span');
        globe.className = 'globe';
        globe.setAttribute('aria-hidden', 'true');
        globe.textContent = '\u25ce';
        var currentLabel = document.createElement('span');
        currentLabel.textContent = current.toUpperCase();
        trigger.append(globe, currentLabel);

        var menu = document.createElement('div');
        menu.className = 'language-menu';
        menu.id = 'public-language-menu';
        menu.setAttribute('role', 'menu');
        menu.setAttribute('aria-labelledby', trigger.id);
        menu.hidden = true;

        function closeLanguageMenu(restoreFocus) {
            menu.hidden = true;
            trigger.setAttribute('aria-expanded', 'false');
            if (restoreFocus) trigger.focus();
        }

        supportedLanguages.forEach(function (language) {
            var option = document.createElement('button');
            option.type = 'button';
            option.className = 'language-option';
            option.setAttribute('role', 'menuitemradio');
            option.setAttribute('aria-checked', String(language.code === current));
            option.dataset.language = language.code;
            var label = document.createElement('span');
            label.textContent = language.label;
            var code = document.createElement('span');
            code.textContent = language.code.toUpperCase();
            option.append(label, code);
            option.addEventListener('click', function () {
                loadLanguage(language.code).then(function (activeCode) {
                    current = activeCode;
                    currentLabel.textContent = activeCode.toUpperCase();
                    menu.querySelectorAll('.language-option').forEach(function (item) {
                        item.setAttribute('aria-checked', String(item.dataset.language === activeCode));
                    });
                    closeLanguageMenu(true);
                });
            });
            menu.appendChild(option);
        });

        trigger.addEventListener('click', function () {
            var open = menu.hidden;
            menu.hidden = !open;
            trigger.setAttribute('aria-expanded', String(open));
            if (open) {
                var checked = menu.querySelector('[aria-checked="true"]');
                if (checked) checked.focus();
            }
        });
        trigger.addEventListener('keydown', function (event) {
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
            event.preventDefault();
            menu.hidden = false;
            trigger.setAttribute('aria-expanded', 'true');
            var options = Array.from(menu.querySelectorAll('.language-option'));
            var destination = event.key === 'ArrowUp' ? options[options.length - 1] : options[0];
            if (destination) destination.focus();
        });
        wrapper.addEventListener('keydown', function (event) {
            if (event.key === 'Escape' && !menu.hidden) {
                event.preventDefault();
                closeLanguageMenu(true);
                return;
            }
            if (menu.hidden || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
            var options = Array.from(menu.querySelectorAll('.language-option'));
            if (!options.length) return;
            event.preventDefault();
            var currentIndex = options.indexOf(document.activeElement);
            var nextIndex;
            if (event.key === 'Home') nextIndex = 0;
            else if (event.key === 'End') nextIndex = options.length - 1;
            else if (event.key === 'ArrowDown') nextIndex = (currentIndex + 1 + options.length) % options.length;
            else nextIndex = (currentIndex - 1 + options.length) % options.length;
            options[nextIndex].focus();
        });
        document.addEventListener('pointerdown', function (event) {
            if (!wrapper.contains(event.target)) closeLanguageMenu(false);
        });

        wrapper.append(trigger, menu);
        slot.appendChild(wrapper);
        loadLanguage(current).then(function (activeCode) { currentLabel.textContent = activeCode.toUpperCase(); });
    }
    buildLanguageControl();

    var reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    var revealElements = document.querySelectorAll('.reveal');
    if (!reduced && 'IntersectionObserver' in window) {
        var observer = new IntersectionObserver(function (entries) {
            entries.forEach(function (entry) {
                if (entry.isIntersecting) {
                    entry.target.classList.add('visible');
                    observer.unobserve(entry.target);
                }
            });
        }, { threshold: 0.1, rootMargin: '0px 0px -24px 0px' });
        revealElements.forEach(function (element) { observer.observe(element); });
    } else {
        revealElements.forEach(function (element) { element.classList.add('visible'); });
    }

    var year = document.getElementById('siteYear');
    if (year) year.textContent = String(new Date().getFullYear());
})();
