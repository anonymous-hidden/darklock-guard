'use strict';

const {
    buildPublicBillingCatalog,
    getConfiguredPriceId,
    normalizeBillingInterval
} = require('../src/dashboard/billing-catalog');

describe('public billing catalog', () => {
    test('normalizes supported intervals and rejects unknown values', () => {
        expect(normalizeBillingInterval('monthly')).toBe('monthly');
        expect(normalizeBillingInterval('month')).toBe('monthly');
        expect(normalizeBillingInterval('annual')).toBe('yearly');
        expect(normalizeBillingInterval('YEARLY')).toBe('yearly');
        expect(normalizeBillingInterval('weekly')).toBeNull();
    });

    test('never falls back from a missing yearly price to monthly', () => {
        const config = { proPriceId: 'price_pro_monthly', proYearlyPriceId: '' };
        expect(getConfiguredPriceId(config, 'pro', 'monthly')).toBe('price_pro_monthly');
        expect(getConfiguredPriceId(config, 'pro', 'yearly')).toBe('');
    });

    test('returns normalized Stripe amounts without exposing configured price IDs', async () => {
        const stripe = {
            prices: {
                retrieve: jest.fn(async id => ({
                    id,
                    active: true,
                    livemode: true,
                    type: 'recurring',
                    unit_amount: id.includes('yearly') ? 5900 : 600,
                    currency: 'usd',
                    recurring: {
                        interval: id.includes('yearly') ? 'year' : 'month',
                        interval_count: 1,
                        usage_type: 'licensed'
                    }
                }))
            }
        };
        const catalog = await buildPublicBillingCatalog({
            stripe,
            requireLiveMode: true,
            billingConfig: {
                proPriceId: 'price_pro_monthly_secret',
                proYearlyPriceId: 'price_pro_yearly_secret'
            }
        });

        expect(catalog.billingAvailable).toBe(true);
        expect(catalog.plans.find(plan => plan.id === 'pro').prices).toEqual({
            monthly: {
                available: true,
                amountMinor: 600,
                currency: 'usd',
                interval: 'monthly',
                intervalCount: 1
            },
            yearly: {
                available: true,
                amountMinor: 5900,
                currency: 'usd',
                interval: 'yearly',
                intervalCount: 1
            }
        });
        expect(JSON.stringify(catalog)).not.toContain('price_pro_');
    });

    test.each([
        ['test-mode price in production', { livemode: false, active: true, type: 'recurring', unit_amount: 600, currency: 'usd', recurring: { interval: 'month' } }],
        ['inactive price', { livemode: true, active: false, type: 'recurring', unit_amount: 600, currency: 'usd', recurring: { interval: 'month' } }],
        ['wrong recurring interval', { livemode: true, active: true, type: 'recurring', unit_amount: 600, currency: 'usd', recurring: { interval: 'year' } }],
        ['metered price', { livemode: true, active: true, type: 'recurring', unit_amount: 600, currency: 'usd', recurring: { interval: 'month', usage_type: 'metered' } }],
        ['multi-interval price', { livemode: true, active: true, type: 'recurring', unit_amount: 600, currency: 'usd', recurring: { interval: 'month', interval_count: 3 } }]
    ])('fails closed for %s', async (_label, price) => {
        const catalog = await buildPublicBillingCatalog({
            stripe: { prices: { retrieve: jest.fn().mockResolvedValue(price) } },
            billingConfig: { proPriceId: 'price_configured' },
            requireLiveMode: true
        });

        expect(catalog.billingAvailable).toBe(false);
        expect(catalog.plans.find(plan => plan.id === 'pro').prices.monthly.available).toBe(false);
    });

    test('provider failures become a safe unavailable state', async () => {
        const catalog = await buildPublicBillingCatalog({
            stripe: { prices: { retrieve: jest.fn().mockRejectedValue(new Error('provider secret detail')) } },
            billingConfig: { enterprisePriceId: 'price_enterprise' }
        });

        expect(catalog.success).toBe(true);
        expect(catalog.billingAvailable).toBe(false);
        expect(JSON.stringify(catalog)).not.toContain('provider secret detail');
    });
});
