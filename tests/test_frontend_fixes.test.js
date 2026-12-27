// Start-up and admin fixes: the driver page checks the trip with the server
// on every start, "Unlink child" asks before unlinking, and admin live alerts
// keep reconnecting with a keep-alive.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ASSETS = path.join(__dirname, '..', 'app/src/main/assets');
const driverJs = fs.readFileSync(path.join(ASSETS, 'driver.js'), 'utf8');
// Pages load kambus-auth.js (KambusAuth) before driver.js / admin.js.
const authJs = fs.readFileSync(path.join(ASSETS, 'kambus-auth.js'), 'utf8');
const adminJs = fs.readFileSync(path.join(ASSETS, 'admin.js'), 'utf8');

// ---------------------------------------------------------------- driver
function createDriver({ storage = {}, fetchRoutes = {} } = {}) {
    storage.kambus_token = 'jwt';
    const elements = {};
    const el = (id) => {
        if (!elements[id]) {
            const classes = new Set();
            elements[id] = {
                id, textContent: '', innerHTML: '', className: '', style: {}, disabled: false,
                classList: {
                    add: (...c) => c.forEach(x => classes.add(x)),
                    remove: (...c) => c.forEach(x => classes.delete(x)),
                    toggle: (c, on) => { (on === undefined ? !classes.has(c) : on) ? classes.add(c) : classes.delete(c); },
                    contains: (c) => classes.has(c),
                },
                setAttribute() {}, querySelector() { return null; }, focus() {}, addEventListener() {},
            };
        }
        return elements[id];
    };
    const notifications = [];
    const native = { started: [], stopped: 0 };
    const requests = [];
    const fetch = async (url, opts = {}) => {
        requests.push(url);
        const key = Object.keys(fetchRoutes).find(k => url.includes(k));
        const r = key ? fetchRoutes[key] : { status: 200, body: {} };
        if (r === 'offline') throw new TypeError('Failed to fetch');
        return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body };
    };
    const KambusNotify = { notify: (n) => notifications.push(n), confirm: async () => true };
    const layer = () => ({ addTo() { return this; }, clearLayers() { return this; }, addLayer() { return this; }, eachLayer() {}, addData() {} });
    const window = {
        fetch, location: { replace() {} }, addEventListener() {},
        AndroidTrip: {
            startTracking: (busId) => { native.started.push(busId); return true; },
            stopTracking: () => { native.stopped++; },
        },
        KambusNotify,
    };
    const context = vm.createContext({
        window, KambusNotify, console, fetch,
        document: { getElementById: el, body: el('__body'), addEventListener() {}, querySelectorAll: () => [], querySelector: () => null, documentElement: {} },
        localStorage: {
            getItem: (k) => (k in storage ? storage[k] : null),
            setItem: (k, v) => { storage[k] = String(v); },
            removeItem: (k) => { delete storage[k]; },
        },
        sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        navigator: { geolocation: { watchPosition: () => 7, clearWatch() {} } },
        module: { exports: {} }, exports: {},
        L: { map: () => ({ setView() { return this; }, on() {}, fitBounds() {}, removeLayer() {}, invalidateSize() {} }), tileLayer: () => layer(),
             geoJSON: () => layer(), layerGroup: () => layer(), divIcon: (o) => o, polyline: () => layer(),
             marker: () => ({ bindPopup() { return this; }, addTo() { return this; }, setLatLng() { return this; }, setIcon() {}, openPopup() {} }), latLngBounds: () => ({}) },
        VoiceAnnouncer: { checkProximityAnnouncement() {}, checkWaitRequestAnnouncement() {}, resetWaitDedup() {} },
        setTimeout: () => 0, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
    });
    const harness = `
;module.exports = { restoreDriverDashboardState, get: (k) => eval(k) };`;
    vm.runInContext(authJs, context);
    vm.runInContext(driverJs + harness, context);
    return { driver: context.module.exports, notifications, native, requests };
}

const STOPS = { trip_type: 'morning', stops: [{ stop_id: 1, name: 'S1', stop_order: 1, latitude: 17, longitude: 78, student_count: 1 }] };
const cachedLogin = (tripStatus) => JSON.stringify({
    bus_id: 9, bus_number: '12', route_stops: STOPS, trip_status: tripStatus,
});
const BUS = { status: 200, body: { bus_id: 9, bus_number: '12' } };
const ROUTE = { status: 200, body: STOPS };

describe('driver start-up uses the trip status on the server', () => {
    test('a trip ended since sign-in is not shown as running', async () => {
        const env = createDriver({
            storage: { kambus_driver_dashboard: cachedLogin({ active: true, trip_id: 55, trip_type: 'morning' }) },
            fetchRoutes: { '/driver/trip-status': { status: 200, body: { active: false } }, '/driver/my-bus': BUS, '/driver/route-stops': ROUTE },
        });
        await env.driver.restoreDriverDashboardState();
        assert.ok(env.requests.some(u => u.includes('/driver/trip-status')));
        assert.equal(env.driver.get('isTripActive'), false);
        assert.ok(env.native.stopped >= 1, 'background tracking is stopped');
    });

    test('a trip started since sign-in is resumed, with tracking', async () => {
        const env = createDriver({
            storage: { kambus_driver_dashboard: cachedLogin({ active: false }) },
            fetchRoutes: { '/driver/trip-status': { status: 200, body: { active: true, trip_id: 77, trip_type: 'morning' } }, '/driver/my-bus': BUS, '/driver/route-stops': ROUTE },
        });
        await env.driver.restoreDriverDashboardState();
        assert.equal(env.driver.get('isTripActive'), true);
        assert.equal(env.driver.get('currentTripId'), 77);
        assert.deepEqual([...env.native.started], [9], 'background tracking is started for the bus');
    });

    test('a different trip than the cached one replaces it', async () => {
        const env = createDriver({
            storage: { kambus_driver_dashboard: cachedLogin({ active: true, trip_id: 55, trip_type: 'morning' }) },
            fetchRoutes: { '/driver/trip-status': { status: 200, body: { active: true, trip_id: 56, trip_type: 'morning' } }, '/driver/my-bus': BUS, '/driver/route-stops': ROUTE },
        });
        await env.driver.restoreDriverDashboardState();
        assert.equal(env.driver.get('isTripActive'), true);
        assert.equal(env.driver.get('currentTripId'), 56);
    });

    test('offline, the cached trip is kept', async () => {
        const env = createDriver({
            storage: { kambus_driver_dashboard: cachedLogin({ active: true, trip_id: 55, trip_type: 'morning' }) },
            fetchRoutes: { '/driver/trip-status': 'offline', '/driver/my-bus': 'offline', '/driver/route-stops': 'offline' },
        });
        await env.driver.restoreDriverDashboardState();
        assert.equal(env.driver.get('isTripActive'), true);
        assert.equal(env.driver.get('currentTripId'), 55);
    });
});

// ---------------------------------------------------------------- admin
function createAdmin({ confirmAnswer = false } = {}) {
    const sockets = [];
    const timers = [];
    const intervals = [];
    const requests = [];
    class FakeWebSocket {
        constructor(url) { this.url = url; this.readyState = 0; this.sent = []; this.listeners = []; sockets.push(this); }
        addEventListener(type, fn) { if (type === 'open') this.listeners.push(fn); }
        send(m) { this.sent.push(m); }
        open() { this.readyState = 1; this.listeners.forEach(fn => fn()); this.onopen && this.onopen(); }
        drop() { this.readyState = 3; this.onclose && this.onclose(); }
    }
    FakeWebSocket.CONNECTING = 0; FakeWebSocket.OPEN = 1; FakeWebSocket.CLOSED = 3;
    const el = () => ({ classList: { add() {}, remove() {}, contains: () => false }, style: {}, innerHTML: '', textContent: '', value: '', appendChild() {}, querySelectorAll: () => [], addEventListener() {} });
    const window = {
        confirm: async () => confirmAnswer,   // kambus-ui.js: a Promise, as on the device
        addEventListener() {},
    };
    const storage = { kambus_token: 'jwt', kambus_role: 'admin' };
    const context = vm.createContext({
        window, console, WebSocket: FakeWebSocket,
        document: { getElementById: el, querySelectorAll: () => [], querySelector: () => null, addEventListener() {}, createElement: el, body: el(), visibilityState: 'visible' },
        FormData,
        localStorage: { getItem: k => (k in storage ? storage[k] : null), setItem: (k, v) => { storage[k] = String(v); }, removeItem: k => { delete storage[k]; } },
        fetch: async (url, opts = {}) => { requests.push({ url, method: opts.method || 'GET' }); return { ok: true, status: 200, json: async () => ({}) }; },
        setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
        clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].cleared = true; },
        setInterval: (fn, ms) => { intervals.push({ fn, ms }); return 1000 + intervals.length; },
        clearInterval: (id) => { if (intervals[id - 1001]) intervals[id - 1001].cleared = true; },
        atob: (s) => Buffer.from(s, 'base64').toString('binary'),
        L: {}, navigator: {},
    });
    const src = adminJs.replace(/\}\)\(\);\s*$/, `
    window.__test = { initAdminWebSocket, unlinkChild };
})();`);
    vm.runInContext(authJs, context);
    vm.runInContext(src, context);
    const runTimers = () => {
        const due = timers.filter(t => !t.cleared && !t.ran);
        due.forEach(t => { t.ran = true; t.fn(); });
        return due.length;
    };
    return { admin: window.__test, sockets, timers, intervals, requests, runTimers };
}

describe('admin panel', () => {
    test('"Unlink child" does nothing when the admin answers No', async () => {
        const env = createAdmin({ confirmAnswer: false });
        await env.admin.unlinkChild(3, 4, 'Asha', 'Ravi');
        assert.equal(env.requests.filter(r => r.method === 'DELETE').length, 0);
    });

    test('"Unlink child" unlinks when the admin answers Yes', async () => {
        const env = createAdmin({ confirmAnswer: true });
        await env.admin.unlinkChild(3, 4, 'Asha', 'Ravi');
        const del = env.requests.filter(r => r.method === 'DELETE');
        assert.equal(del.length, 1);
        assert.match(del[0].url, /unlink-child\?parent_id=3&student_id=4/);
    });

    test('live alerts reconnect after every drop, not only the first', () => {
        const env = createAdmin();
        env.admin.initAdminWebSocket();
        for (let i = 1; i <= 4; i++) {
            env.sockets[env.sockets.length - 1].open();
            env.sockets[env.sockets.length - 1].drop();
            assert.equal(env.runTimers(), 1, `a reconnect is scheduled after drop ${i}`);
            assert.equal(env.sockets.length, i + 1, `a new connection is opened after drop ${i}`);
        }
    });

    test('reconnect waits grow, up to 30 s, and reset once connected', () => {
        const env = createAdmin();
        env.admin.initAdminWebSocket();
        const waits = [];
        for (let i = 0; i < 5; i++) {
            env.sockets[env.sockets.length - 1].drop();
            waits.push(env.timers[env.timers.length - 1].ms);
            env.runTimers();
        }
        assert.deepEqual(waits, [4000, 8000, 16000, 30000, 30000]);
        env.sockets[env.sockets.length - 1].open();
        env.sockets[env.sockets.length - 1].drop();
        assert.equal(env.timers[env.timers.length - 1].ms, 4000);
    });

    test('an open connection sends a keep-alive ping, and stops when it closes', () => {
        const env = createAdmin();
        env.admin.initAdminWebSocket();
        const s = env.sockets[0];
        s.open();
        const ping = env.intervals.find(i => !i.cleared && i.ms <= 30000 && i.ms >= 10000);
        assert.ok(ping, 'a ping interval is running');
        assert.equal(s.url, 'wss://kambus-backend.onrender.com/ws/notifications', 'no token in the socket URL');
        ping.fn();
        assert.deepEqual([...s.sent], [JSON.stringify({ type: 'auth', token: 'jwt' }), 'ping'],
            'the socket logs in with its first frame, then pings');
        s.drop();
        assert.ok(ping.cleared, 'the ping stops with the connection');
    });
});
