// No-bus days on the Buses page: the form, the list of coming days, and Cancel.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const read = name => fs.readFileSync(path.join(__dirname, '..', 'app/src/main/assets', name), 'utf8');
const ADMIN = read('admin.js'), HTML = read('admin.html');
const SOURCE = ADMIN.slice(ADMIN.indexOf('const dayText ='), ADMIN.indexOf('function renderBusesList('));

function page({ days = [], platform = false, fail = null, yes = true } = {}) {
    const hidden = new Set(['hidden']), sent = [], said = [], asked = [], forms = [];
    const list = { innerHTML: '', classList: { toggle: (c, on) => (on ? hidden.add(c) : hidden.delete(c)), remove: c => hidden.delete(c) } };
    const dayField = {};
    const ctx = vm.createContext({
        document: { getElementById: id => ({ noBusDaysList: list, quickField_day: dayField })[id] ?? null },
        escapeHtml: v => String(v ?? '').replace(/</g, '&lt;'), idArg: id => String(Number(id)),
        loadList: async () => { if (fail) throw fail; return { no_bus_days: days }; },
        showLoadError: (box, error) => { box.innerHTML = error.message; },
        isPlatformSuperAdmin: () => platform, getSelectedCampusId: () => null,
        cachedGet: async () => ({ buses: [{ bus_id: 5, bus_number: '5', route_name: 'Hanamkonda' }, { bus_id: 6, bus_number: '6', is_active: false }] }),
        openQuickForm: form => forms.push(form), showToast: (...a) => said.push(a),
        confirm: async text => { asked.push(text); return yes; },
        apiRequest: async (url, { method, body }) => { sent.push([method, url, body]); return { message: 'ok' }; },
    });
    vm.runInContext(`${SOURCE}; Object.assign(this, { loadNoBusDays, showAddNoBusDay, cancelNoBusDay });`, ctx);
    return { ctx, list, hidden, sent, said, asked, forms, dayField };
}
const DAYS = [
    { id: 7, day: '2027-01-04', bus_id: 5, bus_number: '5', reason: '<b>Repairs', added_by: 'Office' },
    { id: 8, day: '2027-01-26', bus_id: null, bus_number: null, reason: 'Holiday', added_by: null },
];

test('the coming days are listed with Cancel, and nothing shows when there are none', async () => {
    let p = page({ days: DAYS });
    await p.ctx.loadNoBusDays();
    assert.ok(!p.hidden.has('hidden'));
    assert.match(p.list.innerHTML, /Mon 4 Jan: Bus 5/);
    assert.match(p.list.innerHTML, /&lt;b>Repairs · added by Office/);
    assert.match(p.list.innerHTML, /Tue 26 Jan: all buses/);
    assert.match(p.list.innerHTML, /cancelNoBusDay\(7\)[\s\S]*cancelNoBusDay\(8\)/);
    p = page();
    await p.ctx.loadNoBusDays();
    assert.ok(p.hidden.has('hidden') && p.list.innerHTML === '');
    p = page({ fail: new Error('No connection') });
    await p.ctx.loadNoBusDays();
    assert.ok(!p.hidden.has('hidden') && p.list.innerHTML === 'No connection');
});

test('the form sends one bus or all buses, and the bus must be chosen', async () => {
    const p = page();
    await p.ctx.showAddNoBusDay();
    const [day, bus, reason] = p.forms[0].fields;
    assert.ok(day.required && bus.required && reason.required && !bus.value);
    assert.deepEqual(Array.from(bus.options, o => o.label), ['All buses', 'Bus 5 (Hanamkonda)'], 'without the bus that is switched off');
    assert.ok(p.dayField.min < day.value, 'today or later, tomorrow is filled in');
    await p.forms[0].onSubmit({ day: '2027-01-04', bus: '5', reason: 'Repairs' });
    await p.forms[0].onSubmit({ day: '2027-01-04', bus: 'all', reason: 'Holiday' });
    assert.deepEqual(JSON.parse(JSON.stringify(p.sent)), [
        ['POST', '/admin/no-bus-days', { day: '2027-01-04', bus_id: 5, reason: 'Repairs' }],
        ['POST', '/admin/no-bus-days', { day: '2027-01-04', bus_id: null, reason: 'Holiday' }],
    ]);
});

test('cancelling asks first', async () => {
    for (const yes of [false, true]) {
        const p = page({ days: DAYS, yes });
        await p.ctx.loadNoBusDays();
        await p.ctx.cancelNoBusDay(7);
        assert.match(p.asked[0], /^Cancel the no-bus day on Mon 4 Jan for Bus 5\?/);
        assert.deepEqual(p.sent.map(([method, url]) => `${method} ${url}`), yes ? ['POST /admin/no-bus-days/7/cancel'] : []);
    }
});

test('the KAMBUS team chooses a college first', async () => {
    const p = page({ platform: true });
    await p.ctx.showAddNoBusDay();
    assert.equal(p.forms.length, 0);
    assert.equal(p.said[0][1], 'Choose a college first');
});

test('the button stands beside Add Bus, for every plan', () => {
    const header = HTML.slice(HTML.indexOf('id="section-buses"'), HTML.indexOf('id="busesList"'));
    assert.match(header, /<button[^>]*KambusAdmin\.showAddNoBusDay\(\)[^>]*>No-bus day<\/button>\s*<button[^>]*KambusAdmin\.openAddBusModal\(\)/);
    assert.match(header, /id="noBusDaysList"/);
    assert.doesNotMatch(SOURCE, /hasAdminEntitlement/);
    for (const name of ['showAddNoBusDay', 'cancelNoBusDay']) assert.match(ADMIN, new RegExp(`^        ${name},$`, 'm'));
});
