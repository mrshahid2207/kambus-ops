// Driver screen fixes: tracking that survives the screen turning off, the
// Back button during a trip, trips ended on the server, stop progress that
// cannot get stuck, a local scanner library and visible GPS errors.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ASSETS = path.join(__dirname, '..', 'app/src/main/assets');
const JAVA = path.join(__dirname, '..', 'app/src/main/java/com/example/kambus');
const driverJs = fs.readFileSync(path.join(ASSETS, 'driver.js'), 'utf8');
// Pages load kambus-auth.js (KambusAuth) before driver.js / admin.js.
const authJs = fs.readFileSync(path.join(ASSETS, 'kambus-auth.js'), 'utf8');
const driverHtml = fs.readFileSync(path.join(ASSETS, 'driver.html'), 'utf8');

function createDriver({ storage = {}, fetchRoutes = {} } = {}) {
    if (!('kambus_token' in storage)) storage.kambus_token = 'jwt';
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
                setAttribute() {}, querySelector() { return null; }, focus() {},
            };
        }
        return elements[id];
    };
    const notifications = [];
    const native = { started: [], stopped: 0 };
    const requests = [];
    const fetch = async (url, opts = {}) => {
        requests.push({ url, method: opts.method || 'GET' });
        const key = Object.keys(fetchRoutes).find(k => url.includes(k));
        const r = key ? fetchRoutes[key] : { status: 200, body: {} };
        const res = typeof r === 'function' ? r(url, opts) : r;
        return { ok: res.status >= 200 && res.status < 300, status: res.status, json: async () => res.body };
    };
    const KambusNotify = {
        notify: (n) => notifications.push(n),
        confirm: async () => true,
    };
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
        L: { map: () => ({ setView() { return this; }, on() {}, fitBounds() {}, removeLayer() {} }), tileLayer: () => layer(),
             geoJSON: () => layer(), layerGroup: () => layer(), divIcon: (o) => o,
             marker: () => ({ bindPopup() { return this; }, addTo() { return this; }, setLatLng() { return this; }, setIcon() {}, openPopup() {} }), latLngBounds: () => ({}) },
        VoiceAnnouncer: { checkProximityAnnouncement() {}, checkWaitRequestAnnouncement() {}, resetWaitDedup() {} },
        setTimeout: () => 0, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
    });
    const harness = `
;module.exports = {
    ...module.exports,
    applyRouteStopsPayload, updateNextStopAndEta, markStopsPassed, restorePassedStops,
    handleDriverLocationError, handleDriverLocationFix, updateTopStatusBar, sendLocationUpdateToBackend,
    confirmAndEndTrip, startGpsTracking,
    passed: () => [...passedStopIds].sort((a, b) => a - b),
    nextStopId: () => (currentNextStop ? currentNextStop.stop_id : null),
    set: (k, v) => { eval(k + ' = v'); },
    get: (k) => eval(k),
};`;
    vm.runInContext(authJs, context);
    vm.runInContext(driverJs + harness, context);
    return { driver: context.module.exports, window, elements, notifications, native, requests, storage };
}

// Four stops ~1.1 km apart going north; stop 2 sits ~1 km off the road.
const PAYLOAD = {
    trip_type: 'morning',
    stops: [
        { stop_id: 1, name: 'S1', stop_order: 1, latitude: 17.00, longitude: 78.00, student_count: 2 },
        { stop_id: 2, name: 'S2', stop_order: 2, latitude: 17.01, longitude: 78.01, student_count: 1 },
        { stop_id: 3, name: 'S3', stop_order: 3, latitude: 17.02, longitude: 78.00, student_count: 3 },
        { stop_id: 4, name: 'S4', stop_order: 4, latitude: 17.03, longitude: 78.00, student_count: 1 },
    ],
};
const at = (lat, lng = 78.0) => ({ latitude: lat, longitude: lng, speed: 30 });

function activeTrip(opts) {
    const env = createDriver(opts);
    env.driver.set('isTripActive', true);
    env.driver.set('activeTripType', 'morning');
    env.driver.set('currentTripId', 55);
    env.driver.set('BUS_ID', 9);
    env.driver.applyRouteStopsPayload(PAYLOAD, 'morning');
    return env;
}

describe('stop progress', () => {
    test('a skipped stop does not block the rest of the route', () => {
        const { driver } = activeTrip();
        driver.updateNextStopAndEta(at(17.0002));          // at stop 1
        assert.deepEqual([...driver.passed()], [1]);
        assert.equal(driver.nextStopId(), 2);
        driver.updateNextStopAndEta(at(17.0101));          // on the road, ~1 km from stop 2
        assert.equal(driver.nextStopId(), 2);
        driver.updateNextStopAndEta(at(17.0201));          // reached stop 3 without going to stop 2
        assert.deepEqual([...driver.passed()], [1, 2, 3]);
        assert.equal(driver.nextStopId(), 4);
    });

    test('driving past a stop without stopping marks it passed', () => {
        const { driver } = activeTrip();
        driver.updateNextStopAndEta(at(16.995));           // approaching stop 1
        driver.updateNextStopAndEta(at(16.9991));          // ~100 m short
        assert.deepEqual([...driver.passed()], []);
        driver.updateNextStopAndEta(at(17.0035));          // ~390 m beyond it
        assert.deepEqual([...driver.passed()], [1]);
    });

    test('far from every stop nothing is marked passed', () => {
        const { driver } = activeTrip();
        driver.updateNextStopAndEta(at(16.98));
        driver.updateNextStopAndEta(at(16.97));
        assert.deepEqual([...driver.passed()], []);
        assert.equal(driver.nextStopId(), 1);
    });

    test('passed stops survive an app restart for the same trip only', () => {
        const storage = {};
        const first = activeTrip({ storage });
        first.driver.markStopsPassed([1, 2]);

        const again = createDriver({ storage });
        again.driver.restorePassedStops(55);
        assert.deepEqual([...again.driver.passed()], [1, 2]);

        const otherTrip = createDriver({ storage });
        otherTrip.driver.restorePassedStops(56);
        assert.deepEqual([...otherTrip.driver.passed()], []);
    });

    test("the server's passed flags are used, and earlier stops count as passed", () => {
        const { driver } = activeTrip();
        const payload = { ...PAYLOAD, stops: PAYLOAD.stops.map(s => ({ ...s, passed: s.stop_id === 3 })) };
        driver.applyRouteStopsPayload(payload, 'morning');
        assert.deepEqual([...driver.passed()], [1, 2, 3]);
        driver.updateNextStopAndEta(at(17.025));
        assert.equal(driver.nextStopId(), 4);
    });

    test('before the trip starts the server flags are ignored', () => {
        const env = createDriver();
        const payload = { ...PAYLOAD, stops: PAYLOAD.stops.map(s => ({ ...s, passed: true })) };
        env.driver.applyRouteStopsPayload(payload, 'morning');
        assert.deepEqual([...env.driver.passed()], []);
    });
});

describe('GPS problems are shown', () => {
    test('permission denied shows "Location blocked" and one alert', () => {
        const { driver, elements, notifications } = activeTrip();
        driver.handleDriverLocationError({ code: 1 });
        driver.handleDriverLocationError({ code: 1 });
        assert.equal(elements.liveStatusText.textContent, 'Location blocked');
        assert.equal(elements.lastUpdateElapsed.textContent, 'Allow location for KAMBUS');
        assert.equal(notifications.filter(n => n.title === 'Location permission needed').length, 1);
    });

    test('location off shows "GPS off"; a timeout keeps the last state', () => {
        const { driver, elements } = activeTrip();
        driver.handleDriverLocationError({ code: 2 });
        driver.handleDriverLocationError({ code: 3 });
        assert.equal(elements.liveStatusText.textContent, 'GPS off');
    });

    test('the next good fix clears the error', () => {
        const { driver, elements } = activeTrip();
        driver.handleDriverLocationError({ code: 2 });
        driver.handleDriverLocationFix({ coords: { latitude: 16.9, longitude: 78.0, speed: 5, heading: null } });
        assert.notEqual(elements.liveStatusText.textContent, 'GPS off');
        assert.equal(driver.get('gpsErrorState'), null);
    });
});

describe('trip ended on the server', () => {
    test('a refused location (409) checks the trip and leaves trip mode', async () => {
        const env = activeTrip({ fetchRoutes: {
            '/location': { status: 409, body: { detail: 'Start a trip before publishing location' } },
            '/driver/trip-status': { status: 200, body: { active: false } },
        } });
        await env.driver.sendLocationUpdateToBackend(17.0, 78.0, 20);
        await new Promise(r => setImmediate(r));
        assert.equal(env.driver.get('isTripActive'), false);
        assert.equal(env.native.stopped, 1);
        assert.ok(env.notifications.some(n => n.title === 'Trip ended' && /ended on the server/.test(n.message)));
        assert.equal(env.storage.kambus_driver_passed_stops, undefined);
    });

    test('a 409 while the server still has the trip keeps it running', async () => {
        const env = activeTrip({ fetchRoutes: {
            '/location': { status: 409, body: {} },
            '/driver/trip-status': { status: 200, body: { active: true } },
        } });
        await env.driver.sendLocationUpdateToBackend(17.0, 78.0, 20);
        await new Promise(r => setImmediate(r));
        assert.equal(env.driver.get('isTripActive'), true);
    });

    test('End Trip on a trip the server already ended finishes locally', async () => {
        const env = activeTrip({ fetchRoutes: {
            '/driver/end-trip': { status: 404, body: { detail: 'No active trip found' } },
        } });
        await env.driver.confirmAndEndTrip();
        assert.equal(env.driver.get('isTripActive'), false);
        assert.equal(env.native.stopped, 1);
        assert.ok(!env.notifications.some(n => n.type === 'error'));
    });

    test('End Trip still reports real failures', async () => {
        const env = activeTrip({ fetchRoutes: {
            '/driver/end-trip': { status: 500, body: { detail: 'boom' } },
        } });
        await env.driver.confirmAndEndTrip();
        assert.equal(env.driver.get('isTripActive'), true);
        assert.ok(env.notifications.some(n => n.type === 'error' && n.message === 'boom'));
    });
});

describe('Android tracking and Back button', () => {
    test('starting GPS also starts the background tracking service for the bus', () => {
        const env = activeTrip();
        env.driver.startGpsTracking();
        assert.deepEqual(env.native.started, [9]);
    });

    const POPUPS = ['passScannerModal', 'detourModal', 'sosModal', 'trustedDeviceModal', 'languageSheetBackdrop'];

    test('Back closes an open pop-up first', () => {
        const env = activeTrip();
        const doc = env.driver.get('document');
        POPUPS.forEach(id => doc.getElementById(id).classList.add('hidden'));
        const modal = doc.getElementById('sosModal');
        modal.classList.remove('hidden');
        assert.equal(env.window.kambusHandleBack(), 'closed');
        assert.ok(modal.classList.contains('hidden'));
    });

    test('Back during a trip keeps the app running; otherwise it exits', () => {
        const env = activeTrip();
        POPUPS.forEach(id => env.driver.get('document').getElementById(id).classList.add('hidden'));
        assert.equal(env.window.kambusHandleBack(), 'background');
        env.driver.set('isTripActive', false);
        assert.equal(env.window.kambusHandleBack(), 'root');
    });

    test('MainActivity sends the app to the background instead of closing it', () => {
        const kt = fs.readFileSync(path.join(JAVA, 'MainActivity.kt'), 'utf8');
        assert.match(kt, /window\.kambusHandleBack/);
        assert.match(kt, /"\\"background\\"" -> moveTaskToBack\(true\)/);
        assert.match(kt, /addJavascriptInterface\(AndroidTripBridge\(\), "AndroidTrip"\)/);
        assert.match(kt, /FLAG_KEEP_SCREEN_ON/);
        assert.match(kt, /TripLocationService\.appVisible = false/);
    });

    test('the tracking service is a location foreground service that only posts to KAMBUS', () => {
        const manifest = fs.readFileSync(path.join(__dirname, '..', 'app/src/main/AndroidManifest.xml'), 'utf8');
        assert.match(manifest, /android\.permission\.FOREGROUND_SERVICE_LOCATION/);
        assert.match(manifest, /android:name="\.TripLocationService"[\s\S]*?android:foregroundServiceType="location"/);
        const svc = fs.readFileSync(path.join(JAVA, 'TripLocationService.kt'), 'utf8');
        assert.match(svc, /const val API_BASE = "https:\/\/kambus-backend\.onrender\.com"/);
        assert.match(svc, /if \(appVisible\) return/);
        assert.match(svc, /401, 403, 409 ->/);
        assert.ok(fs.existsSync(path.join(__dirname, '..', 'app/src/main/res/drawable/ic_stat_bus.xml')));
    });
});

describe('offline and translations', () => {
    test('the scanner library is bundled with the app, not loaded from the internet', () => {
        assert.doesNotMatch(driverHtml, /<script[^>]+src="https?:\/\//);
        assert.match(driverHtml, /<script src="vendor\/quagga\/quagga\.min\.js"><\/script>/);
        const lib = fs.readFileSync(path.join(ASSETS, 'vendor/quagga/quagga.min.js'), 'utf8');
        assert.match(lib, /Quagga/);
        assert.ok(driverHtml.indexOf('vendor/quagga') < driverHtml.indexOf('src="driver.js"'));
    });

    test('new messages exist in English, Hindi and Telugu', () => {
        const { driver } = createDriver();
        const T = driver.TRANSLATIONS;
        for (const key of ['status_location_blocked', 'status_location_blocked_sub', 'status_gps_off', 'status_gps_off_sub',
            'toast_trip_ended_remote', 'toast_trip_ended_remote_msg', 'toast_location_blocked', 'toast_location_blocked_msg',
            'toast_gps_off', 'toast_gps_off_msg', 'toast_failed']) {
            for (const lang of ['en', 'hi', 'te']) assert.ok(T[lang][key], `${lang}.${key}`);
        }
    });
});

describe('one sender at a time', () => {
    test('a hidden page leaves sending to the Android service', async () => {
        const env = activeTrip();
        env.window.AndroidTrip.isTracking = () => true;
        env.driver.get('document').visibilityState = 'hidden';
        await env.driver.sendLocationUpdateToBackend(17.0, 78.0, 20);
        assert.equal(env.requests.filter(r => r.url.includes('/location')).length, 0);

        env.driver.get('document').visibilityState = 'visible';
        await env.driver.sendLocationUpdateToBackend(17.0, 78.0, 20);
        assert.equal(env.requests.filter(r => r.url.includes('/location')).length, 1);
    });

    test('a hidden page still sends when the service is not running (browser, no permission)', async () => {
        const env = activeTrip();
        env.window.AndroidTrip.isTracking = () => false;
        env.driver.get('document').visibilityState = 'hidden';
        await env.driver.sendLocationUpdateToBackend(17.0, 78.0, 20);
        assert.equal(env.requests.filter(r => r.url.includes('/location')).length, 1);
    });

    test('the service is not restarted in the background by Android', () => {
        const svc = fs.readFileSync(path.join(JAVA, 'TripLocationService.kt'), 'utf8');
        assert.match(svc, /var appVisible: Boolean = false/);
        assert.doesNotMatch(svc, /START_STICKY|START_REDELIVER_INTENT/);
    });
});
