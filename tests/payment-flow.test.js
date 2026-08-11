'use strict';

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = relativePath => fs.readFileSync(path.join(root, relativePath), 'utf8');

const paymentPages = [
    'src/dashboard/public/payment.html',
    'src/dashboard/public/payment-success.html',
    'src/dashboard/public/payment-failed.html'
];

describe('payment flow browser contract', () => {
    test.each(paymentPages)('%s uses semantic externalized markup', relativePath => {
        const source = read(relativePath);
        expect(source.toLowerCase().startsWith('<!doctype html>')).toBe(true);
        expect((source.match(/<main\b/gi) || [])).toHaveLength(1);
        expect(source).toMatch(/class="payment-skip-link"/);
        expect(source).toMatch(/\/css\/payment-flow\.css/);
        expect(source).toMatch(/\/js\/payment-flow\.js/);
        expect(source).not.toMatch(/<style\b/i);
        expect(source).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
        expect(source).not.toMatch(/\son(?:click|change|submit|load|error)=/i);
    });

    test('checkout exposes recoverable controls and live status regions', () => {
        const source = read('src/dashboard/public/payment.html');
        expect(source).toMatch(/id="paymentNotice"[^>]*role="status"[^>]*aria-live="polite"/);
        expect(source).toMatch(/data-billing-interval="monthly"[^>]*aria-pressed="true"/);
        expect(source).toMatch(/id="serverSelectPro"/);
        expect(source).toMatch(/data-checkout-plan="pro"/);
        expect(source).toMatch(/data-checkout-plan="enterprise"/);
        expect(source).toMatch(/id="paymentPortalButton"/);
    });

    test('browser posts carry CSRF and redirect only to Stripe', () => {
        const source = read('src/dashboard/public/js/payment-flow.js');
        expect(source).toContain("request('/api/csrf-token'");
        expect(source).toContain("'X-CSRF-Token': token");
        expect(source).toContain("protectedPost('/api/stripe/create-checkout-session'");
        expect(source).toContain("protectedPost('/billing/portal'");
        expect(source).toContain("host.endsWith('.stripe.com')");
        expect(source).not.toMatch(/\.innerHTML\s*=/);
        expect(source).not.toMatch(/\balert\s*\(/);
    });

    test('success state never expects legacy activation codes', () => {
        const source = read('src/dashboard/public/js/payment-flow.js');
        const html = read('src/dashboard/public/payment-success.html');
        expect(source).not.toMatch(/\bdata\.code\b/);
        expect(html).not.toMatch(/activation.?code/i);
        expect(html).toMatch(/id="paymentResultMessage"[^>]*role="status"[^>]*aria-live="polite"/);
    });

    test('public pricing uses the verified catalog without hardcoded paid amounts', () => {
        const html = read('src/dashboard/views/site/pricing.html');
        const script = read('website/js/pricing.js');
        expect(html).toMatch(/\/site\/js\/pricing\.js/);
        expect(html).toMatch(/<caption class="sr-only">/);
        expect(html).toMatch(/scope="col"/);
        expect(html).not.toMatch(/\$(?:6\.99|19\.99|59\.99|179\.99)/);
        expect(html).not.toMatch(/<style\b/i);
        expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
        expect(html).not.toMatch(/\son(?:click|change|submit)=/i);
        expect(script).toContain("fetch('/api/public/billing/plans'");
        expect(script).not.toMatch(/\.innerHTML\s*=/);
    });

    test('shared payment styles include focus, mobile and reduced-motion protections', () => {
        const source = read('src/dashboard/public/css/payment-flow.css');
        expect(source).toMatch(/:focus-visible/);
        expect(source).toMatch(/@media \(max-width: 390px\)/);
        expect(source).toMatch(/@media \(prefers-reduced-motion: reduce\)/);
        expect(source).toMatch(/width: min\(1120px, calc\(100% - 40px\)\)/);
    });
});
