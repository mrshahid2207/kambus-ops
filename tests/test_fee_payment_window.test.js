// The payment window: a QR code is never left behind, and only the server says "paid".
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const assets = path.join(__dirname, '..', 'app/src/main/assets');
const ADMIN = fs.readFileSync(path.join(assets, 'admin.js'), 'utf8');
const HTML = fs.readFileSync(path.join(assets, 'admin.html'), 'utf8');
const cut = (from, to) => ADMIN.slice(ADMIN.indexOf(from), ADMIN.indexOf(to, ADMIN.indexOf(from)));
const settled = () => new Promise(done => setImmediate(done));

function world(answers) {
    const elements = {}, calls = [], timers = [], toasts = [];
    const element = () => {
        const classes = new Set();
        return { textContent: '', innerHTML: '', value: '', disabled: false, part: { value: '' }, focus() {},
            classList: { add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c), toggle: (c, on) => on ? classes.add(c) : classes.delete(c) } };
    };
    const ctx = vm.createContext({
        document: { getElementById: id => elements[id] ||= element() },
        setInterval: () => 1, clearInterval() {}, setTimeout: done => timers.push(done), Date, console,
        API_BASE: 'https://server', feesById: new Map([[1, { id: 1, amount: 6000, paid_amount: 0, student_name: '<b>' }]]),
        escapeHtml: v => String(v ?? '').replace(/</g, '&lt;'), rupees: v => `₹${v}`, emptyLine: t => t,
        lockScroll() {}, unlockScroll() {}, refreshFees() {}, showToast: (...t) => toasts.push(t), openQuickForm: form => { ctx.form = form; },
        apiRequest: async (url, options = {}) => {
            calls.push(`${options.method || 'GET'} ${url}`);
            const answer = answers[url];
            if (answer instanceof Error) throw answer;
            return typeof answer === 'function' ? answer(options) : answer;
        },
    });
    vm.runInContext(cut('let feePay = null;', '// ── Online payments, for the KAMBUS team'), ctx);
    return { ctx, elements, calls, toasts, body: () => elements.feePayBody.innerHTML, tick: async () => { timers.splice(0).forEach(run => run()); await settled(); await settled(); } };
}

const fee = { id: 1, amount: 6000, paid_amount: 0, student_name: 'A' };
const waiting = { id: 9, status: 'waiting', amount: 6000, qr_image_url: 'https://rzp.io/i/x', seconds_left: 1200, fee };
const paid = { ...waiting, status: 'paid', receipt_number: 'BUS-1', receipt_path: '/receipts/t', fee: { ...fee, paid_amount: 6000 } };
const READY = { '/admin/payment-settings': { ready: true }, '/admin/student-fees/1/qr': waiting };

test('the QR code turns into the receipt once the server says paid', async () => {
    let answer = waiting;
    const w = world({ ...READY, '/admin/fee-payments/9': () => answer });
    await w.ctx.openFeePayment(1);
    assert.match(w.body(), /Show QR code/);
    await w.ctx.showFeeQr(6000);
    assert.match(w.body(), /https:\/\/rzp\.io\/i\/x/);
    await w.tick();
    assert.match(w.body(), /rzp\.io/);
    answer = paid;
    await w.tick();
    assert.match(w.body(), /https:\/\/server\/receipts\/t/);
    assert.match(w.body(), /fully paid/);
    w.ctx.closeFeePayment();
    assert.ok(!w.calls.some(c => c.includes('cancel')));
});

test('a lost connection keeps waiting', async () => {
    const w = world({ ...READY, '/admin/fee-payments/9': new Error('offline') });
    await w.ctx.openFeePayment(1);
    await w.ctx.showFeeQr(6000);
    await w.tick();
    assert.match(w.elements.feePayError.textContent, /Trying again/);
    await w.tick();
    assert.equal(w.calls.filter(c => c === 'GET /admin/fee-payments/9').length, 2);
});

test('closing the window ends the code, and says so if the money had just come', async () => {
    const w = world({ ...READY, '/admin/fee-payments/9/cancel': paid });
    await w.ctx.openFeePayment(1);
    await w.ctx.showFeeQr(6000);
    w.ctx.closeFeePayment();
    await settled();
    assert.ok(w.calls.includes('POST /admin/fee-payments/9/cancel'));
    assert.equal(w.toasts[0][1], 'Payment received');
});

test('a code that arrives after the window was closed is ended too', async () => {
    let send;
    const w = world({ ...READY, '/admin/student-fees/1/qr': () => new Promise(done => { send = done; }), '/admin/fee-payments/9/cancel': waiting });
    await w.ctx.openFeePayment(1);
    const making = w.ctx.showFeeQr(6000);
    w.ctx.closeFeePayment();
    send(waiting);
    await making;
    assert.ok(w.calls.includes('POST /admin/fee-payments/9/cancel'));
});

test('a college without QR payments can still take cash', async () => {
    const w = world({ '/admin/payment-settings': { ready: false } });
    await w.ctx.openFeePayment(1);
    assert.doesNotMatch(w.body(), /Show QR code/);
    assert.match(w.body(), /Cash or other/);
    w.ctx.recordOpenFeePayment();
    assert.equal(w.ctx.form.fields[0].value, 6000);
});

test('the cash form opens above the payment window', () => {
    assert.ok(HTML.indexOf('id="studentFeesModal"') < HTML.indexOf('id="feePayModal"'));
    assert.ok(HTML.indexOf('id="feePayModal"') < HTML.indexOf('id="quickFormModal"'));
});

test('only the KAMBUS team sees the account and the shares', () => {
    assert.match(HTML, /class="[^"]*\bhidden\b[^"]*" data-ftab="online"/);
    for (const superAdmin of [true, false]) {
        let hidden;
        const none = { classList: { add() {}, remove() {} } };
        const ctx = vm.createContext({
            isPlatformSuperAdmin: () => superAdmin, loadFeeRecords() {},
            document: { querySelectorAll: () => [], getElementById: () => none,
                querySelector: q => q.includes('online') ? { classList: { toggle: (_, on) => { hidden = on; } } } : none },
        });
        vm.runInContext(cut('function showFeeTab', 'function reloadFees'), ctx);
        ctx.showFeeTab('records');
        assert.equal(hidden, !superAdmin);
    }
});
