const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadForceLogoutHandler({ kambusNotifyConfirm, windowConfirm }) {
    const adminJs = fs.readFileSync(
        path.join(__dirname, '..', 'app/src/main/assets/admin.js'),
        'utf-8'
    );

    const match = adminJs.match(
        /async function forceLogoutSession\(role, userId\)\s*\{[\s\S]*?\n    \}/
    );
    assert.ok(match, 'forceLogoutSession function must exist in admin.js');

    const apiCalls = [];
    const toasts = [];
    let reloadCount = 0;

    const sandbox = {
        KambusNotify: kambusNotifyConfirm ? { confirm: kambusNotifyConfirm } : undefined,
        confirm: windowConfirm,
        apiRequest: async (url, opts) => {
            apiCalls.push({ url, opts });
            return { ok: true };
        },
        showToast: (type, title, msg) => {
            toasts.push({ type, title, msg });
        },
        loadSessions: async () => {
            reloadCount += 1;
        },
        encodeURIComponent,
    };

    vm.runInNewContext(`${match[0]}\nthis.forceLogoutSession = forceLogoutSession;`, sandbox);

    return {
        forceLogoutSession: sandbox.forceLogoutSession,
        apiCalls,
        toasts,
        getReloadCount: () => reloadCount,
    };
}

test('forceLogoutSession does not fire without user confirmation (Cancel)', async () => {
    let confirmCalls = 0;
    const { forceLogoutSession, apiCalls, toasts, getReloadCount } = loadForceLogoutHandler({
        kambusNotifyConfirm: async (opts) => {
            confirmCalls += 1;
            assert.match(opts.message, /force log out this user/i);
            return false;
        },
    });

    await forceLogoutSession('student', 42);

    assert.equal(confirmCalls, 1, 'Confirmation dialog must be shown');
    assert.equal(apiCalls.length, 0, 'Force-logout API must NOT be called when cancelled');
    assert.equal(toasts.length, 0);
    assert.equal(getReloadCount(), 0);
});

test('forceLogoutSession does not fire while confirmation is pending (awaiting async confirm)', async () => {
    let resolveConfirm;
    const pendingPromise = new Promise((resolve) => {
        resolveConfirm = resolve;
    });

    const { forceLogoutSession, apiCalls } = loadForceLogoutHandler({
        kambusNotifyConfirm: () => pendingPromise,
    });

    const runPromise = forceLogoutSession('driver', 7);
    await Promise.resolve();

    assert.equal(apiCalls.length, 0, 'Force-logout API must NOT fire before confirmation resolves');

    resolveConfirm(false);
    await runPromise;
    assert.equal(apiCalls.length, 0, 'Force-logout API must NOT fire when resolved to false');
});

test('forceLogoutSession awaits async window.confirm fallback and aborts on false', async () => {
    const { forceLogoutSession, apiCalls } = loadForceLogoutHandler({
        kambusNotifyConfirm: undefined,
        windowConfirm: async () => false,
    });

    await forceLogoutSession('student', 99);
    assert.equal(apiCalls.length, 0, 'Fallback confirm must be awaited so false Promise resolution aborts');
});

test('forceLogoutSession executes force-logout API only after Confirm', async () => {
    const { forceLogoutSession, apiCalls, toasts, getReloadCount } = loadForceLogoutHandler({
        kambusNotifyConfirm: async () => true,
    });

    await forceLogoutSession('student', 42);

    assert.equal(apiCalls.length, 1);
    assert.equal(apiCalls[0].url, '/admin/sessions/student/42/force-logout');
    assert.equal(apiCalls[0].opts.method, 'POST');
    assert.equal(toasts.length, 1);
    assert.equal(getReloadCount(), 1);
});
