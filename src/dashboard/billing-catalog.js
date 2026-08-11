'use strict';

const PUBLIC_PLAN_DEFINITIONS = Object.freeze([
    Object.freeze({ id: 'free', name: 'Free', scope: 'server' }),
    Object.freeze({ id: 'pro', name: 'Pro', scope: 'server' }),
    Object.freeze({ id: 'enterprise', name: 'Enterprise', scope: 'account' })
]);

const PRICE_SLOTS = Object.freeze([
    Object.freeze({ plan: 'pro', interval: 'monthly', stripeInterval: 'month', configKey: 'proPriceId' }),
    Object.freeze({ plan: 'pro', interval: 'yearly', stripeInterval: 'year', configKey: 'proYearlyPriceId' }),
    Object.freeze({ plan: 'enterprise', interval: 'monthly', stripeInterval: 'month', configKey: 'enterprisePriceId' }),
    Object.freeze({ plan: 'enterprise', interval: 'yearly', stripeInterval: 'year', configKey: 'enterpriseYearlyPriceId' })
]);

function normalizeBillingInterval(value) {
    const normalized = String(value || 'monthly').trim().toLowerCase();
    if (['monthly', 'month'].includes(normalized)) return 'monthly';
    if (['yearly', 'year', 'annual', 'annually'].includes(normalized)) return 'yearly';
    return null;
}

function getConfiguredPriceId(config, plan, interval) {
    const normalizedPlan = String(plan || '').trim().toLowerCase();
    const normalizedInterval = normalizeBillingInterval(interval);
    const slot = PRICE_SLOTS.find(candidate => (
        candidate.plan === normalizedPlan && candidate.interval === normalizedInterval
    ));
    if (!slot) return '';
    return String(config?.[slot.configKey] || '').trim();
}

function unavailablePrice(interval) {
    return {
        available: false,
        amountMinor: null,
        currency: null,
        interval,
        intervalCount: 1
    };
}

function normalizeStripePrice(price, slot, requireLiveMode) {
    if (!price || price.active === false) return unavailablePrice(slot.interval);
    if (requireLiveMode && price.livemode !== true) return unavailablePrice(slot.interval);
    if (price.type && price.type !== 'recurring') return unavailablePrice(slot.interval);
    if (!price.recurring || price.recurring.interval !== slot.stripeInterval) {
        return unavailablePrice(slot.interval);
    }
    if (price.recurring.usage_type === 'metered') return unavailablePrice(slot.interval);
    const intervalCount = price.recurring.interval_count ?? 1;
    if (!Number.isSafeInteger(intervalCount) || intervalCount !== 1) {
        return unavailablePrice(slot.interval);
    }
    if (!Number.isSafeInteger(price.unit_amount) || price.unit_amount < 0) {
        return unavailablePrice(slot.interval);
    }

    const currency = String(price.currency || '').trim().toLowerCase();
    if (!/^[a-z]{3}$/.test(currency)) return unavailablePrice(slot.interval);

    return {
        available: true,
        amountMinor: price.unit_amount,
        currency,
        interval: slot.interval,
        intervalCount: 1
    };
}

async function buildPublicBillingCatalog({ stripe, billingConfig = {}, requireLiveMode = false } = {}) {
    const plans = PUBLIC_PLAN_DEFINITIONS.map(plan => ({
        ...plan,
        prices: plan.id === 'free'
            ? {
                monthly: {
                    available: true,
                    amountMinor: 0,
                    currency: null,
                    interval: 'monthly',
                    intervalCount: 1
                },
                yearly: unavailablePrice('yearly')
            }
            : {
                monthly: unavailablePrice('monthly'),
                yearly: unavailablePrice('yearly')
            }
    }));
    const byId = new Map(plans.map(plan => [plan.id, plan]));

    if (stripe?.prices?.retrieve) {
        await Promise.all(PRICE_SLOTS.map(async slot => {
            const priceId = String(billingConfig[slot.configKey] || '').trim();
            if (!priceId) return;
            try {
                const price = await stripe.prices.retrieve(priceId);
                byId.get(slot.plan).prices[slot.interval] = normalizeStripePrice(
                    price,
                    slot,
                    requireLiveMode
                );
            } catch {
                // Public callers receive an unavailable state; provider errors stay private.
            }
        }));
    }

    const billingAvailable = plans.some(plan => (
        plan.id !== 'free' && Object.values(plan.prices).some(price => price.available)
    ));

    return {
        success: true,
        billingAvailable,
        generatedAt: new Date().toISOString(),
        plans
    };
}

module.exports = {
    PUBLIC_PLAN_DEFINITIONS,
    PRICE_SLOTS,
    buildPublicBillingCatalog,
    getConfiguredPriceId,
    normalizeBillingInterval,
    normalizeStripePrice
};
