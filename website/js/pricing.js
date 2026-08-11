(function () {
    'use strict';

    var selectedInterval = 'monthly';
    var catalog = new Map();
    var status = document.getElementById('pricingStatus');

    function normalizeInterval(value) {
        var normalized = String(value || '').toLowerCase();
        return ['yearly', 'year', 'annual', 'annually'].includes(normalized) ? 'yearly' : 'monthly';
    }

    function normalizePrice(value, expectedInterval) {
        if (!value || value.available !== true) return null;
        if (!Number.isSafeInteger(value.amountMinor) || value.amountMinor < 0) return null;
        if (!/^[a-z]{3}$/.test(String(value.currency || ''))) return null;
        if (value.interval !== expectedInterval) return null;
        return {
            amountMinor: value.amountMinor,
            currency: String(value.currency).toLowerCase(),
            interval: expectedInterval,
            intervalCount: Number.isSafeInteger(value.intervalCount) && value.intervalCount > 0
                ? value.intervalCount
                : 1
        };
    }

    function formatAmount(price) {
        try {
            return new Intl.NumberFormat(undefined, {
                style: 'currency',
                currency: price.currency.toUpperCase(),
                maximumFractionDigits: price.amountMinor % 100 === 0 ? 0 : 2
            }).format(price.amountMinor / 100);
        } catch (_) {
            return (price.amountMinor / 100).toFixed(2) + ' ' + price.currency.toUpperCase();
        }
    }

    function periodLabel(plan, price) {
        var unit = price.interval === 'yearly' ? 'year' : 'month';
        var period = price.intervalCount > 1
            ? 'every ' + price.intervalCount + ' ' + unit + 's'
            : 'per ' + unit;
        return plan === 'pro' ? period + ' per server' : period + ' per account';
    }

    function savingsLabel(monthly, yearly) {
        if (!monthly || !yearly || monthly.currency !== yearly.currency) return '';
        if (monthly.intervalCount !== 1 || yearly.intervalCount !== 1) return '';
        var monthlyYear = monthly.amountMinor * 12;
        if (monthlyYear <= 0 || yearly.amountMinor >= monthlyYear) return '';
        var percent = Math.round((1 - (yearly.amountMinor / monthlyYear)) * 100);
        return percent > 0 ? 'Save ' + percent + '% compared with monthly billing' : '';
    }

    function priceFor(plan, interval) {
        var planPrices = catalog.get(plan);
        return planPrices ? planPrices[interval] || null : null;
    }

    function setCta(plan, available) {
        var cta = document.querySelector('[data-pricing-cta="' + plan + '"]');
        if (!cta) return;
        var defaultLabel = cta.getAttribute('data-default-label') || 'View plan';
        if (!available) {
            cta.removeAttribute('href');
            cta.setAttribute('aria-disabled', 'true');
            cta.textContent = 'Unavailable';
            return;
        }
        var destination = new URL('https://admin.darklock.net/payment.html');
        destination.searchParams.set('plan', plan);
        destination.searchParams.set('interval', selectedInterval);
        cta.href = destination.href;
        cta.removeAttribute('aria-disabled');
        cta.textContent = defaultLabel;
    }

    function renderPlan(plan) {
        var value = document.querySelector('[data-public-price="' + plan + '"]');
        var period = document.querySelector('[data-public-period="' + plan + '"]');
        var saving = document.querySelector('[data-public-saving="' + plan + '"]');
        var availability = document.querySelector('[data-public-availability="' + plan + '"]');
        var price = priceFor(plan, selectedInterval);
        if (price) {
            if (value) value.textContent = formatAmount(price);
            if (period) period.textContent = periodLabel(plan, price);
            if (availability) availability.textContent = '';
        } else {
            if (value) value.textContent = 'Unavailable';
            if (period) period.textContent = '';
            if (availability) availability.textContent = 'This interval is not configured.';
        }
        if (saving) {
            saving.textContent = selectedInterval === 'yearly'
                ? savingsLabel(priceFor(plan, 'monthly'), priceFor(plan, 'yearly'))
                : '';
        }
        setCta(plan, Boolean(price));
    }

    function render() {
        document.querySelectorAll('[data-pricing-interval]').forEach(function (button) {
            button.setAttribute('aria-pressed', String(button.getAttribute('data-pricing-interval') === selectedInterval));
        });
        renderPlan('pro');
        renderPlan('enterprise');
    }

    function selectInterval(interval) {
        selectedInterval = normalizeInterval(interval);
        render();
    }

    function setStatus(message, state) {
        if (!status) return;
        status.textContent = message;
        status.setAttribute('data-state', state || 'loading');
    }

    async function loadCatalog() {
        try {
            var response = await fetch('/api/public/billing/plans', { credentials: 'same-origin' });
            var payload = await response.json().catch(function () { return null; });
            if (!response.ok || !payload || !Array.isArray(payload.plans)) throw new Error('Catalog unavailable');

            payload.plans.forEach(function (plan) {
                if (!plan || !['pro', 'enterprise'].includes(plan.id)) return;
                catalog.set(plan.id, {
                    monthly: normalizePrice(plan.prices && plan.prices.monthly, 'monthly'),
                    yearly: normalizePrice(plan.prices && plan.prices.yearly, 'yearly')
                });
            });
            var paidOptionCount = ['pro', 'enterprise'].reduce(function (count, plan) {
                return count + (priceFor(plan, 'monthly') ? 1 : 0) + (priceFor(plan, 'yearly') ? 1 : 0);
            }, 0);
            if (!paidOptionCount) {
                setStatus('Paid checkout is currently unavailable. Free protection remains available.', 'warning');
            } else {
                setStatus('Prices verified from the active Stripe billing catalog.', 'ready');
            }
        } catch (_) {
            catalog.clear();
            setStatus('Live pricing could not be verified, so paid checkout links are paused.', 'warning');
        }
        render();
    }

    document.querySelectorAll('[data-pricing-interval]').forEach(function (button) {
        button.addEventListener('click', function () {
            selectInterval(button.getAttribute('data-pricing-interval'));
        });
    });
    document.querySelectorAll('[data-pricing-cta]').forEach(function (cta) {
        cta.addEventListener('click', function (event) {
            if (cta.getAttribute('aria-disabled') === 'true') event.preventDefault();
        });
    });

    selectedInterval = normalizeInterval(new URLSearchParams(window.location.search).get('interval'));
    render();
    loadCatalog();
})();
