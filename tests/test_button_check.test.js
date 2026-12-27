// The pressed button turns into a ring, and into a check mark only when the server said yes.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ASSETS = path.join(__dirname, '..', 'app/src/main/assets');
const CODE = fs.readFileSync(path.join(ASSETS, 'kambus-button.js'), 'utf8');
const API = 'https://kambus-backend.onrender.com';

function page() {
    const listeners = {}, marks = [], timers = [];
    let now = 0;
    const classes = () => { const s = new Set(); return { add: c => s.add(c), remove: c => s.delete(c), has: c => s.has(c) }; };
    const button = (id = '', inside = '') => {
        const attrs = {};
        return { id, attrs, isConnected: true, setAttribute: (k, v) => { attrs[k] = v; }, removeAttribute: k => { delete attrs[k]; },
            getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 44 }),
            closest(s) { return s.startsWith('button') ? this : s === inside ? this : null; } };
    };
    const window = {};
    const pending = [];
    window.fetch = () => new Promise((ok, no) => pending.push({ ok: status => ok({ ok: status < 400, status }), no }));
    const ctx = vm.createContext({ window, console, requestAnimationFrame: () => 1, cancelAnimationFrame() {},
        setTimeout: (fn, ms) => timers.push({ fn, at: now + ms }), clearTimeout: id => { if (timers[id - 1]) timers[id - 1].fn = null; },
        Date: { now: () => now },
        getComputedStyle: () => ({ backgroundColor: 'rgb(23, 53, 65)', color: '#fff', borderTopLeftRadius: '12px' }),
        document: { addEventListener: (n, fn) => { listeners[n] = fn; }, getElementById: () => null, head: { appendChild() {} },
            body: { appendChild: m => marks.push(m) },
            createElement: () => ({ style: {}, classList: classes(), setAttribute() {}, remove() { this.removed = true; },
                firstChild: { style: {}, getBoundingClientRect() {} } }) } });
    vm.runInContext(CODE, ctx);
    const wait = async ms => {
        const end = now + ms;
        for (;;) {
            await new Promise(setImmediate);
            const next = timers.filter(t => t.fn && t.at <= end).sort((a, b) => a.at - b.at)[0];
            if (!next) break;
            now = next.at; const fn = next.fn; next.fn = null; fn();
        }
        now = end;
    };
    return { marks, pending, wait, button, press: b => listeners.click({ target: b }), change: () => listeners.change({ target: button() }),
        send: (url, method = 'POST') => { window.fetch(API + url, { method }).catch(() => {}); return pending.at(-1); } };
}

test('every page with buttons has it, and it is loaded once', () => {
    for (const f of ['admin.html', 'driver.html', 'index.html'])
        assert.equal(fs.readFileSync(path.join(ASSETS, f), 'utf8').match(/src="kambus-button\.js"/g).length, 1, f);
});

test('yes: ring, then check, then the button is back', async () => {
    const p = page(), b = p.button();
    p.press(b);
    assert.equal(p.marks.length, 0);
    const request = p.send('/admin/buses');
    assert.equal(b.attrs['aria-busy'], 'true');
    await p.wait(2000);
    assert.equal(p.marks[0].classList.has('kb-done'), false);
    request.ok(200);
    await p.wait(300);
    assert.equal(p.marks[0].classList.has('kb-done'), true);
    await p.wait(1500);
    assert.deepEqual([b.attrs, p.marks[0].removed], [{}, true]);
});

test('refused or no internet: never a check, and the button is back', async () => {
    for (const end of [r => r.ok(400), r => r.ok(500), r => r.no(new TypeError('offline'))]) {
        const p = page(), b = p.button();
        p.press(b);
        end(p.send('/admin/buses'));
        await p.wait(2000);
        assert.equal(p.marks[0].classList.has('kb-done'), false);
        assert.deepEqual([b.attrs, p.marks[0].removed], [{}, true]);
    }
});

test('reading, checking and what the app sends by itself show nothing', async () => {
    const p = page();
    p.press(p.button());
    p.send('/admin/buses', 'GET');
    for (const url of ['/buses/3/location', '/parent/device-token', '/notifications/4/read', '/admin/ai/query', '/admin/students/import?dry_run=true',
        '/student/temporary-stop-change/check-route', '/student/temporary-stop-change/preview', '/driver/scan-pass']) p.send(url);
    assert.equal(p.marks.length, 0);
    p.send('/admin/students/import?dry_run=false');
    assert.equal(p.marks.length, 1);
});

test('"Are you sure?" belongs to the button that asked; Cancel does not', async () => {
    let p = page(), b = p.button();
    p.press(b);
    await p.wait(30000);
    p.press(p.button('kambusConfirmOk', '#kambusSheet'));
    p.send('/admin/buses/1', 'DELETE');
    assert.equal(b.attrs['aria-busy'], 'true');
    p = page(); b = p.button();
    p.press(b);
    p.press(p.button('kambusConfirmCancel', '#kambusSheet'));
    p.send('/admin/buses/1', 'DELETE');
    assert.equal(p.marks.length, 0);
});

test('an old press, or a list that saves by itself, marks no button', async () => {
    let p = page();
    p.press(p.button());
    await p.wait(9000);
    p.send('/driver/end-trip');
    assert.equal(p.marks.length, 0);
    p = page();
    p.press(p.button());
    p.change();
    p.send('/super-admin/enquiries/1', 'PATCH');
    assert.equal(p.marks.length, 0);
});

test('two requests of one press: one mark, and both must work', async () => {
    const p = page();
    p.press(p.button());
    const one = p.send('/admin/a'), two = p.send('/admin/b');
    one.ok(500); await p.wait(1000); two.ok(200); await p.wait(400);
    assert.equal(p.marks.length, 1);
    assert.equal(p.marks[0].classList.has('kb-done'), false);
});

test('sign-in tries a second address: the last answer counts', async () => {
    const p = page();
    p.press(p.button());
    p.send('/auth/login/ops').ok(404); await p.wait(50);
    p.send('/auth/login').ok(200); await p.wait(600);
    assert.equal(p.marks[0].classList.has('kb-done'), true);
});
