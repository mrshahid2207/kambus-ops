// kambus-auth.js is the only place the login token is read, stored or put in a URL.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const assets = path.join(__dirname, '..', 'app/src/main/assets');
const authJs = fs.readFileSync(path.join(assets, 'kambus-auth.js'), 'utf8');

function load({ storage = {}, nativeToken = null } = {}) {
    const window = {
        localStorage: {
            getItem: k => (k in storage ? storage[k] : null),
            setItem: (k, v) => { storage[k] = String(v); },
            removeItem: k => { delete storage[k]; },
        },
    };
    if (nativeToken !== undefined) window.AndroidSession = { getToken: () => nativeToken };
    vm.runInNewContext(authJs, { window });
    return { auth: window.KambusAuth, storage };
}

test('reads kambus_token, then the legacy key, then the native session', () => {
    assert.strictEqual(load({ storage: { kambus_token: 'a', token: 'b' } }).auth.getToken(), 'a');
    assert.strictEqual(load({ storage: { token: 'b' } }).auth.getToken(), 'b');
    const { auth, storage } = load({ nativeToken: 'n' });
    assert.strictEqual(auth.getToken(), 'n');
    assert.strictEqual(storage.kambus_token, 'n', 'a token recovered from the native session is kept in web storage');
    assert.strictEqual(load({ nativeToken: null }).auth.getToken(), null);
});

test('a throwing bridge is treated as no token', () => {
    const window = { localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        AndroidSession: { getToken() { throw new Error('bridge gone'); } } };
    vm.runInNewContext(authJs, { window });
    assert.strictEqual(window.KambusAuth.getToken(), null);
});

test('setToken and clearToken', () => {
    const { auth, storage } = load({ storage: { token: 'old', kambus_role: 'driver' } });
    auth.setToken('new');
    assert.strictEqual(storage.kambus_token, 'new');
    auth.clearToken();
    assert.deepStrictEqual(storage, { kambus_role: 'driver' });
});

test('the socket URL carries no token', () => {
    const { auth } = load({ storage: { kambus_token: 'a.b+c/d' } });
    assert.strictEqual(auth.notificationSocketUrl('wss://x'), 'wss://x/ws/notifications');
});

test('openNotificationSocket logs in with its first frame, not the URL', () => {
    const { auth } = load({ storage: { kambus_token: 'stored' } });
    const made = [];
    class FakeSocket {
        constructor(url) { this.url = url; this.sent = []; this.listeners = {}; made.push(this); }
        addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
        send(data) { this.sent.push(data); }
        fireOpen() {
            for (const fn of this.listeners.open || []) fn();
            if (this.onopen) this.onopen();
        }
    }
    const s1 = auth.openNotificationSocket('wss://x', undefined, FakeSocket);
    assert.strictEqual(s1.url, 'wss://x/ws/notifications');
    assert.deepStrictEqual(s1.sent, [], 'nothing is sent before the socket opens');
    s1.onopen = () => s1.send('ping');
    s1.fireOpen();
    assert.deepStrictEqual(s1.sent.map(String), [JSON.stringify({ type: 'auth', token: 'stored' }), 'ping'],
        'the auth frame goes first, before anything the page sends on open');

    const s2 = auth.openNotificationSocket('wss://x', 'given', FakeSocket);
    s2.fireOpen();
    assert.deepStrictEqual(JSON.parse(s2.sent[0]), { type: 'auth', token: 'given' });
    assert.ok(made.every(s => !/token/.test(s.url)));
});

test('no other script reads the token key, the bridge token or builds the socket URL', () => {
    const files = fs.readdirSync(assets).filter(f => /\.(js|html)$/.test(f) && f !== 'kambus-auth.js');
    for (const f of files) {
        const src = fs.readFileSync(path.join(assets, f), 'utf8');
        assert.ok(!/["']kambus_token["']/.test(src), `${f} touches "kambus_token" directly`);
        assert.ok(!/AndroidSession\.getToken\(/.test(src), `${f} reads AndroidSession.getToken() directly`);
        assert.ok(!/\/ws\/notifications/.test(src), `${f} builds the socket URL itself`);
        assert.ok(!/new WebSocket\(/.test(src), `${f} opens a socket without KambusAuth.openNotificationSocket`);
    }
});

test('every page that runs app scripts loads kambus-auth.js first', () => {
    const pages = fs.readdirSync(assets).filter(f => f.endsWith('.html'));
    for (const page of pages) {
        const html = fs.readFileSync(path.join(assets, page), 'utf8');
        if (!/KambusAuth|getToken\(/.test(html) && !/src="(admin|driver|student|parent)\.js"/.test(html)) continue;
        const at = html.indexOf('src="kambus-auth.js"');
        assert.ok(at !== -1, `${page} does not load kambus-auth.js`);
        const firstApp = html.search(/src="(?!vendor\/|kambus-auth\.js)[^"]+\.js"/);
        assert.ok(firstApp === -1 || at < firstApp, `${page} loads an app script before kambus-auth.js`);
    }
});
