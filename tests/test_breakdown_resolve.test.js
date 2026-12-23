const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('path');
const vm = require('node:vm');

function loadAdminJs() {
    return fs.readFileSync(path.join(__dirname, '..', 'app/src/main/assets/admin.js'), 'utf-8');
}

function loadAdminHtml() {
    return fs.readFileSync(path.join(__dirname, '..', 'app/src/main/assets/admin.html'), 'utf-8');
}

function extractFunction(src, name) {
    const startIdx = src.indexOf(`function ${name}(`);
    const asyncIdx = src.indexOf(`async function ${name}(`);
    const idx = asyncIdx !== -1 && (startIdx === -1 || asyncIdx < startIdx) ? asyncIdx : startIdx;
    assert.ok(idx !== -1, `Function ${name} not found in admin.js`);
    let depth = 0;
    let inBody = false;
    const bodyStart = src.indexOf(') {', idx);
    assert.ok(bodyStart !== -1, `Body start not found for ${name}`);
    for (let i = bodyStart + 2; i < src.length; i++) {
        if (src[i] === '{') {
            depth += 1;
            inBody = true;
        } else if (src[i] === '}') {
            depth -= 1;
            if (inBody && depth === 0) {
                return src.slice(idx, i + 1);
            }
        }
    }
    throw new Error(`Unbalanced braces extracting ${name}`);
}

test('resolveBreakdownIncident posts to resolve endpoint and refreshes alerts and dashboard', async () => {
    const src = loadAdminJs();
    const fnSrc = extractFunction(src, 'resolveBreakdownIncident');
    const calls = [];
    const toasts = [];
    let alertsLoaded = 0;
    let dashboardLoaded = 0;

    const sandbox = {
        apiRequest: async (url, opts) => {
            calls.push({ url, opts });
            return { message: 'Bus marked back in service', reverted_count: 2 };
        },
        showToast: (kind, title, msg) => toasts.push({ kind, msg }),
        loadAlerts: () => { alertsLoaded += 1; },
        loadDashboard: () => { dashboardLoaded += 1; },
    };
    vm.runInNewContext(`${fnSrc}\nthis.resolveBreakdownIncident = resolveBreakdownIncident;`, sandbox);

    await sandbox.resolveBreakdownIncident(42);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/admin/bus-breakdown/42/resolve');
    assert.equal(calls[0].opts.method, 'POST');
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0].kind, 'success');
    assert.equal(toasts[0].msg, 'Bus marked back in service');
    assert.equal(alertsLoaded, 1);
    assert.equal(dashboardLoaded, 1);
    await sandbox.resolveBreakdownIncident(42, true);
    assert.equal(calls[1].url, '/admin/bus-breakdown/42/under-repair');
});

test('Alert Center renders Mark Bus Back in Service button for unresolved breakdowns and badge when resolved', () => {
    const js = loadAdminJs();
    const html = loadAdminHtml();
    assert.ok(html.includes('id="section-alerts"'), 'Alert Center section missing in admin.html');
    assert.ok(html.includes('id="alertsList"'), 'alertsList container missing in admin.html');
    assert.ok(js.includes('window.KambusAdmin.resolveBreakdownIncident(${idArg(a.incident_id)})'));
    assert.ok(js.includes('Mark Bus Back in Service'));
    assert.ok(js.includes('Back in Service'));
});
