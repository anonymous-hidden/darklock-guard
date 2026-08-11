(function () {
    'use strict';

    var page = document.body ? document.body.getAttribute('data-payment-page') : '';

    function byId(id) {
        return document.getElementById(id);
    }

    function parseJson(response) {
        return response.json().catch(function () { return null; });
    }

    function request(url, options, timeoutMs) {
        var controller = typeof AbortController === 'function' ? new AbortController() : null;
        var timeout = controller ? window.setTimeout(function () { controller.abort(); }, timeoutMs || 15000) : null;
        var requestOptions = Object.assign({ credentials: 'include' }, options || {});
        if (controller) requestOptions.signal = controller.signal;
        return fetch(url, requestOptions).finally(function () {
            if (timeout) window.clearTimeout(timeout);
        });
    }

    function errorMessage(response, payload, fallback) {
        if (response && response.status >= 500) return fallback;
        var message = payload && typeof payload.error === 'string' ? payload.error.trim() : '';
        return message || fallback;
    }

    function safeStripeRedirect(value) {
        var destination;
        try {
            destination = new URL(String(value || ''));
        } catch (_) {
            throw new Error('The payment provider returned an invalid destination.');
        }
        var host = destination.hostname.toLowerCase();
        var trustedHost = host === 'stripe.com' || host.endsWith('.stripe.com');
        if (destination.protocol !== 'https:' || !trustedHost) {
            throw new Error('The payment provider returned an untrusted destination.');
        }
        window.location.assign(destination.href);
    }

    function normalizeInterval(value) {
        var normalized = String(value || '').toLowerCase();
        return ['yearly', 'year', 'annual', 'annually'].includes(normalized) ? 'yearly' : 'monthly';
    }

    function normalizePrice(value, expectedInterval) {
        if (!value || value.available !== true) return null;
        if (!Number.isSafeInteger(value.amountMinor) || value.amountMinor < 0) return null;
        if (!/^[a-z]{3}$/.test(String(value.currency || ''))) return null;
        if (value.interval !== expectedInterval) return null;
        var intervalCount = Number.isSafeInteger(value.intervalCount) && value.intervalCount > 0
            ? value.intervalCount
            : 1;
        return {
            available: true,
            amountMinor: value.amountMinor,
            currency: String(value.currency).toLowerCase(),
            interval: expectedInterval,
            intervalCount: intervalCount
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
        var count = price.intervalCount;
        var period = count > 1 ? 'every ' + count + ' ' + unit + 's' : 'per ' + unit;
        return plan === 'pro' ? period + ' per server' : period + ' per account';
    }

    function savingsLabel(monthly, yearly) {
        if (!monthly || !yearly || monthly.currency !== yearly.currency) return '';
        if (monthly.intervalCount !== 1 || yearly.intervalCount !== 1) return '';
        var annualMonthlyCost = monthly.amountMinor * 12;
        if (annualMonthlyCost <= 0 || yearly.amountMinor >= annualMonthlyCost) return '';
        var percentage = Math.round((1 - (yearly.amountMinor / annualMonthlyCost)) * 100);
        return percentage > 0 ? 'Save ' + percentage + '% compared with monthly billing' : '';
    }

    function initializeCheckout() {
        var state = {
            authenticated: false,
            billingInterval: 'monthly',
            busyPlan: null,
            catalog: new Map(),
            csrfToken: null,
            servers: []
        };

        var notice = byId('paymentNotice');
        var noticeText = byId('paymentNoticeText');
        var signInLink = byId('paymentSignInLink');
        var serverSelect = byId('serverSelectPro');
        var proButton = byId('checkoutButtonPro');
        var enterpriseButton = byId('checkoutButtonEnterprise');

        function showNotice(message, tone, showSignIn) {
            if (!notice || !noticeText) return;
            noticeText.textContent = message;
            notice.setAttribute('data-tone', tone || 'info');
            notice.hidden = false;
            if (signInLink) {
                signInLink.hidden = !showSignIn;
                if (showSignIn) {
                    signInLink.href = '/login?next=' + encodeURIComponent(window.location.pathname + window.location.search);
                }
            }
        }

        function hideNotice() {
            if (notice) notice.hidden = true;
            if (signInLink) signInLink.hidden = true;
        }

        function priceFor(plan, interval) {
            var catalogPlan = state.catalog.get(plan);
            return catalogPlan ? catalogPlan[interval] || null : null;
        }

        function renderPlanPrice(plan) {
            var value = document.querySelector('[data-price-value="' + plan + '"]');
            var period = document.querySelector('[data-price-period="' + plan + '"]');
            var saving = document.querySelector('[data-price-saving="' + plan + '"]');
            var availability = document.querySelector('[data-price-availability="' + plan + '"]');
            var selected = priceFor(plan, state.billingInterval);

            if (selected) {
                if (value) value.textContent = formatAmount(selected);
                if (period) period.textContent = periodLabel(plan, selected);
                if (availability) availability.textContent = '';
            } else {
                if (value) value.textContent = 'Unavailable';
                if (period) period.textContent = '';
                if (availability) availability.textContent = 'This billing interval is not configured.';
            }

            if (saving) {
                saving.textContent = state.billingInterval === 'yearly'
                    ? savingsLabel(priceFor(plan, 'monthly'), priceFor(plan, 'yearly'))
                    : '';
            }
        }

        function updateControls() {
            var proAvailable = Boolean(priceFor('pro', state.billingInterval));
            var enterpriseAvailable = Boolean(priceFor('enterprise', state.billingInterval));
            var hasServer = Boolean(serverSelect && serverSelect.value);
            var busy = Boolean(state.busyPlan);

            if (proButton) {
                proButton.disabled = busy || !state.authenticated || !proAvailable || !hasServer;
                proButton.textContent = state.busyPlan === 'pro' ? 'Opening Stripe...' : 'Continue to checkout';
            }
            if (enterpriseButton) {
                enterpriseButton.disabled = busy || !state.authenticated || !enterpriseAvailable;
                enterpriseButton.textContent = state.busyPlan === 'enterprise' ? 'Opening Stripe...' : 'Continue to checkout';
            }
        }

        function selectInterval(interval) {
            state.billingInterval = normalizeInterval(interval);
            document.querySelectorAll('[data-billing-interval]').forEach(function (button) {
                button.setAttribute('aria-pressed', String(button.getAttribute('data-billing-interval') === state.billingInterval));
            });
            renderPlanPrice('pro');
            renderPlanPrice('enterprise');
            updateControls();
        }

        function clearOptions() {
            if (!serverSelect) return;
            while (serverSelect.firstChild) serverSelect.removeChild(serverSelect.firstChild);
        }

        function addOption(value, label) {
            if (!serverSelect) return;
            var option = document.createElement('option');
            option.value = value;
            option.textContent = label;
            serverSelect.appendChild(option);
        }

        function renderServerSelect(servers) {
            if (!serverSelect) return;
            clearOptions();
            addOption('', servers.length ? 'Select a server' : 'No manageable servers found');
            servers.forEach(function (server) { addOption(server.id, server.name); });
            serverSelect.disabled = !servers.length;

            var requestedGuild = new URLSearchParams(window.location.search).get('guild')
                || new URLSearchParams(window.location.search).get('guildId')
                || '';
            if (!requestedGuild) {
                try { requestedGuild = localStorage.getItem('selectedGuildId') || ''; } catch (_) { requestedGuild = ''; }
            }
            if (servers.some(function (server) { return server.id === requestedGuild; })) {
                serverSelect.value = requestedGuild;
            }
            updateControls();
        }

        function normalizeServers(payload) {
            var values = Array.isArray(payload) ? payload : (Array.isArray(payload && payload.servers) ? payload.servers : []);
            return values.reduce(function (servers, value) {
                var id = String(value && value.id || '').trim();
                var name = String(value && value.name || '').trim();
                if (!/^\d{5,25}$/.test(id) || !name) return servers;
                servers.push({ id: id, name: name.slice(0, 100) });
                return servers;
            }, []);
        }

        async function loadCatalog() {
            try {
                var response = await request('/api/public/billing/plans', { credentials: 'same-origin' }, 12000);
                var payload = await parseJson(response);
                if (!response.ok || !payload || !Array.isArray(payload.plans)) throw new Error('Catalog unavailable');
                payload.plans.forEach(function (plan) {
                    if (!plan || !['pro', 'enterprise'].includes(plan.id)) return;
                    state.catalog.set(plan.id, {
                        monthly: normalizePrice(plan.prices && plan.prices.monthly, 'monthly'),
                        yearly: normalizePrice(plan.prices && plan.prices.yearly, 'yearly')
                    });
                });
            } catch (_) {
                showNotice('Live pricing is unavailable, so checkout has been paused. No charge can start.', 'warning', false);
            }
            renderPlanPrice('pro');
            renderPlanPrice('enterprise');
            updateControls();
        }

        async function loadAccount() {
            try {
                var meResponse = await request('/api/me', null, 12000);
                var me = await parseJson(meResponse);
                if (!meResponse.ok || !me || me.success !== true) throw new Error('Authentication required');
                state.authenticated = true;

                var serversResponse = await request('/api/servers/list', null, 12000);
                var serversPayload = await parseJson(serversResponse);
                if (serversResponse.status === 401 || serversResponse.status === 403) {
                    throw new Error('Authentication required');
                }
                if (!serversResponse.ok) {
                    showNotice('Your servers could not be loaded. Refresh the page before starting Pro checkout.', 'warning', false);
                    renderServerSelect([]);
                } else {
                    state.servers = normalizeServers(serversPayload);
                    renderServerSelect(state.servers);
                    if (!state.servers.length) {
                        showNotice('No Discord servers that you manage are available for Pro checkout.', 'warning', false);
                    }
                }

                request('/api/billing/entitlement', null, 12000)
                    .then(function (response) { return response.ok ? parseJson(response) : null; })
                    .then(function (entitlement) {
                        if (entitlement && entitlement.user && entitlement.user.source === 'stripe') {
                            var portalRow = byId('paymentPortalRow');
                            if (portalRow) portalRow.hidden = false;
                        }
                    })
                    .catch(function () {});
            } catch (_) {
                state.authenticated = false;
                if (serverSelect) {
                    clearOptions();
                    addOption('', 'Sign in to load your servers');
                    serverSelect.disabled = true;
                }
                showNotice('Sign in with Discord to verify your account and managed servers.', 'warning', true);
            }
            updateControls();
        }

        async function csrfToken(forceRefresh) {
            if (!forceRefresh && state.csrfToken) return state.csrfToken;
            var response = await request('/api/csrf-token', { credentials: 'include' }, 10000);
            var payload = await parseJson(response);
            var token = payload && typeof payload.csrfToken === 'string' ? payload.csrfToken : '';
            if (!response.ok || !/^[a-f0-9]{64}$/.test(token)) {
                throw new Error('A secure checkout token could not be created.');
            }
            state.csrfToken = token;
            return token;
        }

        async function protectedPost(url, body, retry) {
            var token = await csrfToken(false);
            var response = await request(url, {
                method: 'POST',
                credentials: 'include',
                headers: {
                    'Content-Type': 'application/json',
                    'X-CSRF-Token': token
                },
                body: JSON.stringify(body || {})
            }, 20000);
            if (response.status === 403 && retry !== false) {
                state.csrfToken = null;
                await csrfToken(true);
                return protectedPost(url, body, false);
            }
            return response;
        }

        async function startCheckout(plan) {
            if (!['pro', 'enterprise'].includes(plan) || state.busyPlan) return;
            var price = priceFor(plan, state.billingInterval);
            var guildId = plan === 'pro' && serverSelect ? serverSelect.value : '';
            if (!price) {
                showNotice('That billing interval is unavailable. Choose another interval before continuing.', 'warning', false);
                return;
            }
            if (plan === 'pro' && !/^\d{5,25}$/.test(guildId)) {
                showNotice('Choose the Discord server that should receive Pro.', 'warning', false);
                if (serverSelect) serverSelect.focus();
                return;
            }

            state.busyPlan = plan;
            updateControls();
            hideNotice();
            try {
                var body = { plan: plan, interval: state.billingInterval };
                if (guildId) body.guildId = guildId;
                var response = await protectedPost('/api/stripe/create-checkout-session', body, true);
                var payload = await parseJson(response);
                if (!response.ok) {
                    throw new Error(errorMessage(response, payload, 'Checkout could not be started. Try again shortly.'));
                }
                safeStripeRedirect(payload && payload.url);
            } catch (error) {
                showNotice(error && error.message ? error.message : 'Checkout could not be started. Try again shortly.', 'danger', false);
            } finally {
                state.busyPlan = null;
                updateControls();
            }
        }

        async function openPortal() {
            if (state.busyPlan) return;
            state.busyPlan = 'portal';
            updateControls();
            hideNotice();
            var portalButton = byId('paymentPortalButton');
            if (portalButton) portalButton.disabled = true;
            try {
                var response = await protectedPost('/billing/portal', {}, true);
                var payload = await parseJson(response);
                if (!response.ok) {
                    throw new Error(errorMessage(response, payload, 'The billing portal is temporarily unavailable.'));
                }
                safeStripeRedirect(payload && payload.url);
            } catch (error) {
                showNotice(error && error.message ? error.message : 'The billing portal is temporarily unavailable.', 'danger', false);
            } finally {
                state.busyPlan = null;
                if (portalButton) portalButton.disabled = false;
                updateControls();
            }
        }

        document.querySelectorAll('[data-billing-interval]').forEach(function (button) {
            button.addEventListener('click', function () { selectInterval(button.getAttribute('data-billing-interval')); });
        });
        document.querySelectorAll('[data-checkout-plan]').forEach(function (button) {
            button.addEventListener('click', function () { startCheckout(button.getAttribute('data-checkout-plan')); });
        });
        if (serverSelect) {
            serverSelect.addEventListener('change', function () {
                if (serverSelect.value) {
                    var selected = serverSelect.options[serverSelect.selectedIndex];
                    showNotice('Pro will activate for ' + (selected ? selected.textContent : 'the selected server') + '.', 'info', false);
                } else {
                    hideNotice();
                }
                updateControls();
            });
        }
        var portalButton = byId('paymentPortalButton');
        if (portalButton) portalButton.addEventListener('click', openPortal);

        var params = new URLSearchParams(window.location.search);
        selectInterval(params.get('interval') || params.get('billing') || 'monthly');
        var requestedPlan = String(params.get('plan') || '').toLowerCase();
        var requestedCard = ['pro', 'enterprise'].includes(requestedPlan)
            ? document.querySelector('[data-plan-card="' + requestedPlan + '"]')
            : null;
        if (requestedCard) requestedCard.classList.add('is-requested');

        Promise.all([loadCatalog(), loadAccount()]).then(function () {
            updateControls();
        });
    }

    function initializeSuccess() {
        var heading = byId('paymentResultHeading');
        var message = byId('paymentResultMessage');
        var mark = byId('paymentStatusMark');
        var details = byId('paymentResultDetails');
        var planName = byId('paymentPlanName');
        var activation = byId('paymentActivationStatus');
        var serverRow = byId('paymentServerRow');
        var note = byId('paymentPlanNote');
        var noteTitle = byId('paymentPlanNoteTitle');
        var noteText = byId('paymentPlanNoteText');
        var dashboardAction = byId('paymentDashboardAction');
        var billingAction = byId('paymentBillingAction');
        var loginAction = byId('paymentLoginAction');
        var sessionId = new URLSearchParams(window.location.search).get('session_id') || '';
        var attempts = 0;
        var targetPlan = 'pro';

        function setState(kind, title, description) {
            if (mark) mark.setAttribute('data-state', kind);
            if (heading) heading.textContent = title;
            if (message) message.textContent = description;
        }

        function setActivation(kind, label) {
            if (!activation) return;
            activation.setAttribute('data-state', kind);
            activation.textContent = label;
        }

        function showSignIn() {
            setState('pending', 'Sign in to view this payment', 'Your plan can continue activating in the background. Sign in with the account that completed checkout to view its status.');
            if (loginAction) {
                loginAction.href = '/login?next=' + encodeURIComponent(window.location.pathname + window.location.search);
                loginAction.hidden = false;
            }
            if (dashboardAction) dashboardAction.hidden = true;
            if (billingAction) billingAction.hidden = false;
        }

        function showPlan(plan, guildId) {
            targetPlan = plan === 'enterprise' ? 'enterprise' : 'pro';
            if (details) details.hidden = false;
            if (planName) planName.textContent = targetPlan === 'enterprise' ? 'Darklock Enterprise' : 'Darklock Pro';
            if (serverRow) serverRow.hidden = targetPlan === 'enterprise' || !guildId;
            if (note) note.hidden = false;
            if (targetPlan === 'enterprise') {
                if (noteTitle) noteTitle.textContent = 'Account-wide coverage';
                if (noteText) noteText.textContent = 'Eligible servers you own or manage receive Enterprise coverage automatically.';
            } else {
                if (noteTitle) noteTitle.textContent = 'One-server coverage';
                if (noteText) noteText.textContent = 'The server selected at checkout receives Pro after the entitlement is confirmed.';
            }
        }

        function showActive() {
            setActivation('active', 'Active');
            setState('active', 'Your plan is active', 'The verified entitlement is ready and paid features are now available.');
        }

        function entitlementIsActive(payload, guildId) {
            var checkoutStatus = String(payload && payload.checkout && payload.checkout.status || '').toLowerCase();
            if (payload && payload.checkout && payload.checkout.webhookConfirmed && ['active', 'trialing'].includes(checkoutStatus)) {
                return true;
            }
            if (targetPlan === 'enterprise') {
                return Boolean(payload && payload.user && payload.user.state === 'current' && payload.user.tier === 'enterprise');
            }
            if (!guildId) return false;
            return Boolean(payload && payload.guild && payload.guild.state === 'current' && ['pro', 'enterprise'].includes(payload.guild.tier));
        }

        async function pollEntitlement(guildId) {
            attempts += 1;
            if (attempts > 20) {
                setActivation('pending', 'Processing');
                setState('pending', 'Activation is still processing', 'No action is required. Check the dashboard shortly; the server continues confirming your entitlement.');
                return;
            }
            try {
                var url = '/api/billing/entitlement?session_id=' + encodeURIComponent(sessionId);
                if (guildId) url += '&guildId=' + encodeURIComponent(guildId);
                var response = await request(url, null, 12000);
                if (response.status === 401) {
                    showSignIn();
                    return;
                }
                var payload = await parseJson(response);
                if (response.ok && entitlementIsActive(payload, guildId)) {
                    showActive();
                    return;
                }
            } catch (_) {
                // A later poll can recover from a transient provider or network failure.
            }
            window.setTimeout(function () { pollEntitlement(guildId); }, 3000);
        }

        async function verifySession() {
            if (!/^cs_[A-Za-z0-9_-]+$/.test(sessionId)) {
                setActivation('error', 'Not verified');
                setState('error', 'Missing payment reference', 'This link does not contain a valid checkout reference. If you paid, check the dashboard before trying again.');
                return;
            }

            try {
                var response = await request('/api/stripe/session/' + encodeURIComponent(sessionId), null, 15000);
                if (response.status === 401) {
                    showSignIn();
                    return;
                }
                if (response.status === 403) {
                    setActivation('error', 'Unavailable');
                    setState('error', 'Payment reference unavailable', 'This payment reference does not belong to the signed-in account.');
                    return;
                }
                var payload = await parseJson(response);
                if (!response.ok) {
                    throw new Error(errorMessage(response, payload, 'Darklock could not verify this payment yet. Check the dashboard shortly.'));
                }

                showPlan(payload.plan, payload.guildId);
                var recordedStatus = String(payload.status || '').toLowerCase();
                if (['active', 'trialing'].includes(recordedStatus)) {
                    showActive();
                    return;
                }
                setActivation('pending', 'Processing');
                setState('pending', 'Payment received', 'Stripe confirmed the payment. Darklock is applying the entitlement now.');
                pollEntitlement(payload.guildId);
            } catch (error) {
                setActivation('pending', 'Pending');
                setState('pending', 'Verification is taking longer than expected', error && error.message ? error.message : 'Check the dashboard shortly. Activation continues automatically.');
            }
        }

        verifySession();
    }

    function initializeFailure() {
        var code = String(new URLSearchParams(window.location.search).get('error') || '').toLowerCase();
        var heading = byId('paymentFailureHeading');
        var reason = byId('paymentFailureReason');
        var messages = {
            cancelled: {
                heading: 'Checkout cancelled',
                reason: 'You left Stripe Checkout before confirming payment.'
            },
            declined: {
                heading: 'Payment was declined',
                reason: 'The payment provider did not approve the charge. Try another payment method or contact your card issuer.'
            },
            expired: {
                heading: 'Checkout session expired',
                reason: 'Start a new checkout session when you are ready.'
            }
        };
        var state = messages[code];
        if (!state) return;
        if (heading) heading.textContent = state.heading;
        if (reason) {
            reason.textContent = state.reason;
            reason.hidden = false;
        }
    }

    if (page === 'checkout') initializeCheckout();
    if (page === 'success') initializeSuccess();
    if (page === 'failure') initializeFailure();
})();
