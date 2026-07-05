/* Darklock public site — shared behavior for every /site page.
   Keep this file dependency-free. Dashboard code must not import it. */
(function () {
    'use strict';

    // All invite buttons go through the backend redirect so the OAuth URL
    // lives in one place (env-configured client id).
    document.querySelectorAll('.js-invite').forEach(function (el) {
        el.setAttribute('href', '/invite');
        el.setAttribute('rel', 'noopener');
    });

    // Sticky nav border once scrolled
    var nav = document.getElementById('siteNav');
    function onScroll() {
        if (nav) nav.classList.toggle('scrolled', window.scrollY > 8);
    }
    window.addEventListener('scroll', onScroll, { passive: true });
    onScroll();

    // Mobile nav
    var toggle = document.getElementById('navToggle');
    var links = document.getElementById('navLinks');
    if (toggle && links) {
        toggle.addEventListener('click', function () {
            var open = links.classList.toggle('open');
            toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
        });
        links.addEventListener('click', function (e) {
            if (e.target.tagName === 'A') {
                links.classList.remove('open');
                toggle.setAttribute('aria-expanded', 'false');
            }
        });
    }

    // Reveal-on-scroll (skipped entirely for reduced motion)
    var reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    var revealEls = document.querySelectorAll('.reveal');
    if (!reduced && 'IntersectionObserver' in window && revealEls.length) {
        var io = new IntersectionObserver(function (entries) {
            entries.forEach(function (entry) {
                if (entry.isIntersecting) {
                    entry.target.classList.add('visible');
                    io.unobserve(entry.target);
                }
            });
        }, { threshold: 0.12, rootMargin: '0px 0px -32px 0px' });
        revealEls.forEach(function (el) { io.observe(el); });
    } else {
        revealEls.forEach(function (el) { el.classList.add('visible'); });
    }

    // Footer year
    var year = document.getElementById('siteYear');
    if (year) year.textContent = String(new Date().getFullYear());

    // Live stats (home page only; fails silently)
    var statsRow = document.getElementById('liveStats');
    if (statsRow && window.fetch) {
        fetch('/api/public/stats')
            .then(function (r) { return r.ok ? r.json() : null; })
            .then(function (data) {
                if (!data || !data.success) return;
                var fmt = function (n) {
                    n = Number(n) || 0;
                    return n >= 1000 ? n.toLocaleString('en-US') : String(n);
                };
                var set = function (id, value) {
                    var el = document.getElementById(id);
                    if (el && value) el.textContent = value;
                };
                if (data.guildsProtected > 0) set('statServers', fmt(data.guildsProtected) + ' servers protected');
                if (data.totalMembers > 0) set('statMembers', fmt(data.totalMembers) + ' members covered');
                if (data.threatsBlocked > 0) set('statThreats', fmt(data.threatsBlocked) + ' actions logged');
            })
            .catch(function () { /* leave static copy in place */ });
    }
})();
