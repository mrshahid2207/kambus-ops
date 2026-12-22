// Taps answer at once and lists open at once: the driver's trip type, stops
// and road line, and the admin's preloaded sections.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ASSETS = path.join(__dirname, '..', 'app/src/main/assets');
const read = (name) => fs.readFileSync(path.join(ASSETS, name), 'utf8');
const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

function deferred() {
    let resolve, reject;
    const promise = new Promise((a, b) => { resolve = a; reject = b; });
    return { promise, resolve, reject };
}

function createDriver() {
    const elements = {};
    const el = (id) => elements[id] ||= (() => {
        const classes = new Set(), attrs = {};
        let html = '', writes = 0;
        return {
            id, textContent: '', className: '', style: {}, disabled: false,
            get innerHTML() { return html; }, set innerHTML(v) { html = v; writes++; }, writes: () => writes,
            classList: {
                add: (...c) => c.forEach(x => classes.add(x)), remove: (...c) => c.forEach(x => classes.delete(x)),
                toggle: (c, on) => { (on ?? !classes.has(c)) ? classes.add(c) : classes.delete(c); }, contains: c => classes.has(c),
            },
            setAttribute: (k, v) => { attrs[k] = v; }, getAttribute: k => attrs[k] ?? null, querySelector: () => null,
        };
    })();
    const storage = { kambus_token: 'jwt' };
    const calls = [], timers = [];
    const fetch = (url) => { const d = deferred(); calls.push({ url, ...d }); return d.promise; };
    const clock = { now: 1_000_000 };
    const KambusNotify = { notify() {}, confirm: async () => true };
    const layer = () => ({ addTo() { return this; }, clearLayers() {}, addLayer() {}, eachLayer() {}, addData() {} });
    const context = vm.createContext({
        window: { fetch, location: { replace() {} }, addEventListener() {}, KambusNotify }, KambusNotify, fetch,
        console: { ...console, warn() {}, error() {}, info() {} },
        document: { getElementById: el, addEventListener() {}, querySelectorAll: () => [], querySelector: () => null, documentElement: {} },
        localStorage: { getItem: k => storage[k] ?? null, setItem: (k, v) => { storage[k] = String(v); }, removeItem: k => { delete storage[k]; } },
        navigator: {}, module: { exports: {} }, Date: { now: () => clock.now, parse: Date.parse },
        L: { map: () => ({ setView() { return this; }, on() {}, fitBounds() {} }), tileLayer: layer, geoJSON: layer, layerGroup: layer, divIcon: o => o, latLngBounds: () => ({}), marker: () => ({ bindPopup() { return this; } }) },
        VoiceAnnouncer: { checkProximityAnnouncement() {}, resetWaitDedup() {} },
        setTimeout: (fn) => { timers.push(fn); return timers.length; }, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
    });
    vm.runInContext(read('kambus-auth.js'), context);
    vm.runInContext(read('driver.js') + `;Object.assign(module.exports, {
        selectTripType, loadDriverRouteStops, showRouteStops, triggerRoadRouteFetchIfNeeded, renderRouteStopList, shouldMoveCamera,
        saveDriverDashboard, set: (k, v) => { eval(k + ' = v'); }, get: k => eval(k) });`, context);
    const reply = (call, body, status = 200) => { call.resolve({ ok: status < 300, status, json: async () => body }); return settle(); };
    return { d: context.module.exports, el, calls, clock, storage, reply, runTimers: () => timers.splice(0).forEach(fn => fn()) };
}

const stops = (type, first = 'A') => ({
    trip_type: type,
    stops: [
        { stop_id: 1, name: first, stop_order: 1, latitude: 17, longitude: 78, student_count: 2, passed: true },
        { stop_id: 2, name: 'B', stop_order: 2, latitude: 17.1, longitude: 78, student_count: 1 },
    ],
});

describe('driver', () => {
    test('Morning/Evening is highlighted before the server is even asked', () => {
        const { d, el, calls } = createDriver();
        d.selectTripType('evening');
        assert.equal(el('eveningTripTypeBtn').getAttribute('aria-pressed'), 'true');
        assert.equal(el('startTripBtn').disabled, false);
        assert.equal(calls.length, 0);
    });

    test('a late answer for the other trip type does not replace the chosen one', async () => {
        const { d, calls, reply, runTimers } = createDriver();
        d.selectTripType('morning'); runTimers();
        d.selectTripType('evening'); runTimers();
        await reply(calls[1], stops('evening', 'Evening stop'));
        await reply(calls[0], stops('morning', 'Morning stop'));
        assert.equal(d.get('activeTripType'), 'evening');
        assert.ok(d.get('driverRouteStops').some(s => s.name === 'Evening stop'));
    });

    test('stops passed on an earlier trip are never kept for the next one', async () => {
        const { d, calls, reply, runTimers, storage } = createDriver();
        storage.kambus_driver_dashboard = JSON.stringify({ bus_id: 9 });
        d.selectTripType('morning'); runTimers();
        await reply(calls[0], stops('morning'));
        assert.ok(d.get('routeStopsByTripType').morning.stops.every(s => s.passed === false));
        assert.ok(JSON.parse(storage.kambus_driver_dashboard).route_stops.stops.every(s => s.passed === false));
    });

    test('nothing is saved on the phone after logout', () => {
        const { d, storage } = createDriver();
        d.saveDriverDashboard({ bus_id: 9 });
        assert.equal(storage.kambus_driver_dashboard, undefined);
    });

    test('an unchanged stop list is not rebuilt on every GPS update', () => {
        const { d, el } = createDriver();
        d.showRouteStops(stops('morning'), 'morning');
        const before = el('driverRouteStopList').writes();
        for (let i = 0; i < 20; i++) d.renderRouteStopList();
        assert.equal(el('driverRouteStopList').writes(), before);
    });

    test('a failing road server is retried after a pause, not on every GPS update', async () => {
        const { d, calls, clock } = createDriver();
        d.showRouteStops(stops('morning'), 'morning');
        d.set('isTripActive', true);
        const fix = { latitude: 17, longitude: 78 };
        for (let second = 0; second < 60; second++) {
            const sent = calls.length;
            d.triggerRoadRouteFetchIfNeeded(fix);
            if (calls.length > sent) calls.at(-1).reject(new TypeError('offline'));
            await settle();
            clock.now += 1000;
        }
        assert.equal(calls.length, 3); // at 0 s, 15 s and 45 s
    });

    test('the map stays where the driver dragged it, and ignores GPS jitter', () => {
        const { d, clock } = createDriver();
        assert.equal(d.shouldMoveCamera(17, 78, 0), true);
        assert.equal(d.shouldMoveCamera(17.00001, 78, 1), false);   // ~1 m
        assert.equal(d.shouldMoveCamera(17.001, 78, 0), true);
        d.set('mapTouchedAt', clock.now);
        assert.equal(d.shouldMoveCamera(17.01, 78, 0), false);
        clock.now += 9000;
        assert.equal(d.shouldMoveCamera(17.01, 78, 0), true);
    });

    test('every choice in the road problem and SOS dialogs has a picture and translated words', () => {
        const html = read('driver.html');
        const { d } = createDriver();
        const tiles = html.match(/<button[^>]*choice-tile[\s\S]*?<\/button>/g);
        assert.equal(tiles.length, 8);
        for (const tile of tiles) {
            assert.match(tile, /<svg class="choice-icon"/);
            const key = tile.match(/data-i18n="(\w+)"/)[1];
            for (const lang of ['en', 'hi', 'te']) assert.ok(d.TRANSLATIONS[lang][key], `${lang}.${key}`);
        }
    });
});

function createStore() {
    const src = read('admin.js');
    const start = src.indexOf('const CACHE_FRESH_MS'), end = src.indexOf('// CAMPUS PLAN ENTITLEMENTS');
    assert.ok(start > 0 && end > start);
    const calls = [], clock = { now: 1_000_000 };
    const context = vm.createContext({
        Date: { now: () => clock.now }, clearTimeout() {}, setTimeout: () => 1,
        applyCampusScope: e => e, getSelectedCampusId: () => 1, isPlatformSuperAdmin: () => false, isSuperAdmin: () => false,
        hasAdminEntitlement: () => true, getToken: () => 'jwt',
        document: { visibilityState: 'visible', activeElement: null, getElementById: () => null },
        apiRequest: (endpoint) => { const d = deferred(); calls.push({ endpoint, ...d }); return d.promise; },
    });
    vm.runInContext(src.slice(start, end) + ';this.api = { cachedGet, loadList, clearResponseCache, preloadSections, preloadEndpoints };', context);
    const container = (fields = []) => ({
        innerHTML: '', dataset: {}, querySelectorAll: () => fields,
        classList: { s: new Set(), add(c) { this.s.add(c); }, remove(c) { this.s.delete(c); }, contains(c) { return this.s.has(c); } },
    });
    const answer = async (i, body) => { calls[i].resolve(body); await settle(); };
    return { ...context.api, calls, clock, container, answer };
}

describe('admin', () => {
    test('a preloaded section opens without "Loading" and redraws only if the data changed', async () => {
        const s = createStore();
        s.cachedGet('/admin/drivers'); await s.answer(0, { drivers: ['A'] });
        s.clock.now += 60000;
        const box = s.container(); let redraws = 0;
        const data = await s.loadList(box, '/admin/drivers', 'Loading', () => redraws++);
        assert.deepEqual(data, { drivers: ['A'] });
        assert.equal(box.innerHTML, '');
        await s.answer(1, { drivers: ['A'] });
        assert.equal(redraws, 0);

        s.clock.now += 60000;
        await s.loadList(box, '/admin/drivers', 'Loading', () => redraws++);
        await s.answer(2, { drivers: ['A', 'B'] });
        assert.equal(redraws, 1);
    });

    test('after an edit old data is gone, and an answer read before the edit is not kept', async () => {
        const s = createStore();
        s.cachedGet('/admin/buses');
        s.clearResponseCache();
        await s.answer(0, { buses: ['old'] });
        const next = s.cachedGet('/admin/buses');
        assert.equal(s.calls.length, 2);
        await s.answer(1, { buses: ['new'] });
        assert.deepEqual(await next, { buses: ['new'] });
    });

    test('when filters change quickly the newest one wins', async () => {
        const s = createStore();
        const box = s.container();
        const first = s.loadList(box, '/admin/students?search=a', null, () => {});
        const second = s.loadList(box, '/admin/students?search=ab', null, () => {});
        await s.answer(1, 'ab'); await s.answer(0, 'a');
        assert.equal(await first, 'ab');
        assert.equal(await second, 'ab');
    });

    test('a refresh does not wipe a half-written reply', async () => {
        const s = createStore();
        s.cachedGet('/admin/messages'); await s.answer(0, 1);
        s.clock.now += 60000;
        let redraws = 0;
        await s.loadList(s.container([{ value: 'We will che', defaultValue: '' }]), '/admin/messages', null, () => redraws++);
        await s.answer(1, 2);
        assert.equal(redraws, 0);
    });

    test('sections are preloaded three at a time, all of them', async () => {
        const s = createStore();
        s.preloadSections(); await settle();
        assert.equal(s.calls.length, 3);
        for (let i = 0; i < s.preloadEndpoints().length; i++) await s.answer(i, {});
        assert.deepEqual(s.calls.map(c => c.endpoint).sort(), [...s.preloadEndpoints()].sort());
    });

    test('every edit goes through apiRequest or empties the store itself', () => {
        const src = read('admin.js');
        assert.match(src, /if \(changesData\) clearResponseCache\(\);/);
        const ai = src.slice(src.indexOf('"/admin/ai/confirm-action"'));
        assert.ok(ai.indexOf('clearResponseCache()') > 0 && ai.indexOf('clearResponseCache()') < 1200);
    });
});

describe('admin wording', () => {
    const src = read('admin.js');
    const grab = (name) => {
        const start = src.indexOf(`function ${name}(`);
        return vm.runInNewContext(`(${src.slice(start, src.indexOf('\n    }\n', start) + 6)})`);
    };
    test('activity codes and bus messages read as sentences', () => {
        const describeAction = grab('describeAction'), withBusWord = grab('withBusWord');
        assert.equal(describeAction('UPDATE_DRIVER'), 'Updated driver');
        assert.equal(describeAction('BULK_ASSIGN'), 'Bulk assign');
        assert.equal(describeAction(null), 'Change');
        assert.equal(withBusWord('12 has started its trip.'), 'Bus 12 has started its trip.');
        assert.equal(withBusWord('Bus 12 has started its trip.'), 'Bus 12 has started its trip.');
        assert.equal(withBusWord('Ramesh has reported a problem'), 'Ramesh has reported a problem');
    });
});

test('every KambusAdmin function used by a button is available to the page', () => {
    const js = read('admin.js'), html = read('admin.html');
    const start = js.indexOf('window.KambusAdmin = {');
    const shared = new Set(js.slice(start + 22, js.indexOf('};', start)).match(/\w+/g));
    for (const [, name] of js.matchAll(/window\.KambusAdmin\.(\w+)\s*=[^=]/g)) shared.add(name);
    const used = new Set([...(html + js).matchAll(/KambusAdmin\??\.(\w+)/g)].map(m => m[1]));
    assert.deepEqual([...used].filter(name => !shared.has(name)), []);
});
