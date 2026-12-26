// Tapped notifications, documents, challans and speed alerts lead to their screens.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const assets = path.join(__dirname, '..', 'app/src/main/assets');
const read = name => fs.readFileSync(path.join(assets, name), 'utf8');
const ADMIN = read('admin.js'), HTML = read('admin.html'), DRIVER = read('driver.js');
const cut = (from, to, src = ADMIN) => {
    const start = src.indexOf(from), end = src.indexOf(to, start);
    assert.ok(start >= 0 && end > start, from);
    return src.slice(start, end);
};

function notifications(superAdmin = false) {
    const did = [];
    const ctx = vm.createContext({
        window: {}, isPlatformSuperAdmin: () => superAdmin, getSelectedCampusId: () => 1,
        handleCampusContextChange: async id => did.push(`college ${id}`),
        showSection: name => { assert.match(HTML, new RegExp(`id="section-${name}"`)); did.push(name); },
        openBusModal: id => did.push(`bus ${id}`),
    });
    vm.runInContext(cut('const NOTIFICATION_SECTIONS', '// ====='), ctx);
    return { did, open: (type, payload = {}) => ctx.window.kambusOpenNotification(type, payload) };
}

test('a notification opens its screen, also with the text values of a push', async () => {
    for (const [type, payload, screens] of [
        ['sos_alert', {}, ['sos-alerts']], ['overspeed_alert', {}, ['speed-alerts']], ['bus_breakdown', {}, ['alerts']],
        ['permanent_stop_request', {}, ['permanent-stop-requests']],
        ['documents_expired', { bus_id: '57' }, ['buses', 'bus 57']],
        ['group_request', { kind: 'complaint' }, ['complaints']], ['group_request', { kind: 'request' }, ['messages']],
    ]) {
        const page = notifications();
        assert.equal(await page.open(type, payload), true, type);
        assert.deepEqual(page.did, screens);
    }
    const page = notifications();
    assert.equal(await page.open('announcement'), false);
    assert.equal(await page.open('constructor'), false);
    assert.deepEqual(page.did, []);
});

test('the platform admin is taken to the college of the alert first', async () => {
    const page = notifications(true);
    await page.open('sos_alert', { campus_id: '2' });
    await page.open('sos_alert', { campus_id: 1 });
    assert.deepEqual(page.did, ['college 2', 'sos-alerts', 'sos-alerts']);
});

test('expired documents change the message, not the saving', () => {
    const said = [];
    const ctx = vm.createContext({ showToast: (type, title, message) => said.push([type, title, message]) });
    vm.runInContext(cut('function showSaved', 'function expiryListHtml'), ctx);
    ctx.showSaved({ document_warnings: [] }, 'Driver Updated', 'ok');
    ctx.showSaved({}, 'Driver Updated', 'ok');  // a server without the check
    ctx.showSaved({ document_warnings: ['Bus 1: Insurance expired', 'Ravi: License expired'] }, 'Driver Updated', 'ok');
    assert.deepEqual(said.map(s => s[0]), ['success', 'success', 'warning']);
    assert.match(said[2][2], /Insurance.*License/);
});

function records({ owner = 57, answer }) {
    const boxes = { modalBusRecords: { innerHTML: '' }, modalDriverRecords: { innerHTML: '' } }, asked = [];
    const ctx = vm.createContext({
        document: { getElementById: id => boxes[id] }, busOptions() {}, driverOptions() {}, shown: { bus: owner, driver: null },
        apiRequest: async url => { asked.push(url); return answer(url); },
        escapeHtml: v => String(v ?? '').replace(/</g, '&lt;'), rupees: v => `₹${v}`, idArg: String,
        emptyLine: text => text, showLoadError: (el, err) => { el.innerHTML = err.message; },
    });
    vm.runInContext('let currentViewingBusId = shown.bus, viewingDriverId = shown.driver;' +
        cut('const DOC_LABELS', 'function showComplianceTab') + cut('function expiryText', '/** It is saved either way') +
        cut('const DOC_KINDS', '/** After a change') + cut('function challanCard', 'async function loadChallans'), ctx);
    return { ctx, asked, boxes };
}

test('a bus window lists its documents and challans, and Edit finds the document', async () => {
    const page = records({ answer: url => url.includes('challans')
        ? [{ id: 3, violation_type: 'Signal <b>', fine_amount: 500, paid: false }]
        : [{ id: 9, doc_type: 'insurance', expires_at: '2026-01-01', days_until_expiry: -3, expiry_status: 'expired' }] });
    await page.ctx.loadRecords('vehicle', 57);
    assert.deepEqual(page.asked, ['/admin/vehicle-documents/57', '/admin/challans?bus_id=57']);
    const html = page.boxes.modalBusRecords.innerHTML;
    assert.match(html, /Insurance[\s\S]*Expired 3 days ago[\s\S]*editVehicleDoc\(9\)[\s\S]*markChallanPaid\(3\)/);
    assert.doesNotMatch(html, /<b>/);
    assert.ok(vm.runInContext('shownDocs.get("vehicle:9")', page.ctx));
});

test('a slow answer for another bus is not shown', async () => {
    const page = records({ owner: 58, answer: () => [] });
    page.boxes.modalBusRecords.innerHTML = 'bus 58';
    const done = page.ctx.loadRecords('vehicle', 57);
    page.boxes.modalBusRecords.innerHTML = 'bus 58';
    await done;
    assert.equal(page.boxes.modalBusRecords.innerHTML, 'bus 58');
});

test('a replay opens the wanted trip, also when it is not in the list', async () => {
    const options = [{ value: '' }, { value: '901' }], loaded = [];
    const select = { options, value: '', add: o => options.push(o) };
    const ctx = vm.createContext({
        activeSection: '', Option: function (label, value) { this.value = String(value); },
        document: { getElementById: () => select }, idArg: String, listReady: Promise.resolve(),
        showSection: name => { ctx.activeSection = name; }, loadTripReplay: async () => loaded.push(select.value),
    });
    vm.runInContext(cut('let replayTripsReady', 'async function loadReplayTrips'), ctx);
    await ctx.openTripReplay(901);
    await ctx.openTripReplay(12);
    assert.deepEqual(loaded, ['901', '12']);
    assert.deepEqual(options.map(o => o.value), ['', '901', '12']);
});

test('the driver sees expired documents only after the trip has started', () => {
    const start = cut('/driver/start-trip', 'console.error("Start trip failed', DRIVER);
    assert.ok(start.indexOf('startGpsTracking()') > 0);
    assert.ok(start.indexOf('startGpsTracking()') < start.indexOf('data.document_warnings?.length'));
});

// ── The bell, shared with the rider app ──
test('a tap reads the notification and leaves the list only when a screen opened', async () => {
    const run = async opens => {
        let clicked;
        const item = { dataset: { id: '4', type: 'fee_payment', payload: '{"fee_id":7}' }, addEventListener: (_, f) => { clicked = f; } };
        const panel = { hidden: false }, list = { removeAttribute() {}, querySelectorAll: () => [item] }, sent = [], got = [];
        const window = {
            KambusAuth: { getToken: () => 't' }, setInterval() {}, setTimeout() {},
            kambusOpenNotification: async (type, payload) => { got.push([type, payload.fee_id]); return opens; },
        };
        vm.runInNewContext(read('notification-center.js'), {
            window, console,
            document: { addEventListener() {}, getElementById: id => ({ kambusNotificationPanel: panel, kambusNotificationList: list })[id] },
            fetch: async (url, o) => {
                sent.push(o.method || 'GET');
                if (o.method === 'PATCH') throw new TypeError('offline');  // the screen opens all the same
                return { ok: true, json: async () => ({ notifications: [{ id: 4, type: 'fee_payment' }] }) };
            },
        });
        await window.KambusNotificationCenter.refresh();
        await clicked();
        assert.deepEqual(got, [['fee_payment', 7]]);
        assert.deepEqual(sent, ['GET', 'PATCH', 'GET']);

        window.AndroidSession = { takeTappedNotification: () => '{"type":"sos_alert","sos_id":"1"}' };
        await window.KambusNotificationCenter.openTapped();
        assert.equal(got[1][0], 'sos_alert');
        return panel.hidden;
    };
    assert.equal(await run(true), true);
    assert.equal(await run(false), false);
});
