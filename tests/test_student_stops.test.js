// A student gets a stop of the chosen bus, and keeps it when the bus changes.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ADMIN = fs.readFileSync(path.join(__dirname, '..', 'app/src/main/assets/admin.js'), 'utf8');
const cut = (from, to) => {
    const start = ADMIN.indexOf(from), end = ADMIN.indexOf(to, start);
    assert.ok(start >= 0 && end > start, from);
    return ADMIN.slice(start, end);
};

function select() {
    const s = { options: [], value: '' };
    Object.defineProperty(s, 'innerHTML', { set: html => {
        s.options = [...html.matchAll(/<option value="([^"]*)">([^<]*)/g)].map(([, value, text]) => ({ value, text }));
        s.value = s.options[0]?.value ?? '';
    } });
    return s;
}

const BUSES = [{ bus_id: 1, route_id: 10 }, { bus_id: 2, route_id: 10, usual_route_id: 20 }, { bus_id: 3, route_id: null, usual_route_id: null }];
const STOPS = [{ stop_id: 5, route_id: 10, name: 'A' }, { stop_id: 6, route_id: 20, name: 'B' }, { stop_id: 7, route_id: 10, name: 'pin', is_custom: true }];

function stopsPage() {
    const ctx = vm.createContext({ cachedBuses: BUSES, cachedStops: STOPS, escapeHtml: String, document: {} });
    vm.runInContext(cut('const routeOfBus', 'function onAddStudentBusChanged'), ctx);
    return ctx;
}

test('only the stops of the usual route of the bus are offered', () => {
    const { fillStopsOfBus } = stopsPage(), stop = select(), button = {};
    const offered = busId => { fillStopsOfBus(busId, stop, button); return stop.options.map(o => o.value); };
    assert.deepEqual(offered('1'), ['', '5']);
    assert.deepEqual(offered('2'), ['', '6']);
    assert.equal(button.disabled, false);
    assert.deepEqual(offered('3'), ['']);
    assert.equal(button.disabled, true);
    offered('');
    assert.match(stop.options[0].text, /Choose the bus first/);
});

test('another bus keeps the stop unless the admin chooses one', () => {
    const { fillStopsOfBus } = stopsPage(), stop = select(), now = { id: 5, name: 'A' };
    fillStopsOfBus('1', stop, {}, now);
    assert.equal(stop.value, '5');
    fillStopsOfBus('2', stop, {}, now);
    assert.equal(stop.value, 'keep');
    fillStopsOfBus('1', stop, {}, now);
    assert.equal(stop.value, '5');
    fillStopsOfBus('2', stop, {}, now);
    stop.value = '6';
    fillStopsOfBus('2', stop, {}, now);  // the list was loaded again
    assert.equal(stop.value, '6');
});

test('a missing stop is added to the route only after a yes', async () => {
    const refusal = Object.assign(new Error('x'), { data: { detail: { bus_number: '7', missing_stops: [{ name: 'Kazipet', students: 2 }] } } });
    for (const yes of [true, false]) {
        const sent = [], asked = [];
        const ctx = vm.createContext({
            studentCount: n => `${n} students`, confirm: async text => { asked.push(text); return yes; },
            apiRequest: async (url, { body }) => { sent.push(body.add_missing_stops); if (!body.add_missing_stops) throw refusal; return { ok: 1 }; },
        });
        vm.runInContext(cut('async function moveKeepingStops', 'async function openAssignStudentModal'), ctx);
        const answer = await ctx.moveKeepingStops('/x', 'PATCH', { bus_id: 7 });
        assert.match(asked[0], /Bus 7 .*Kazipet \(2 students\)/);
        assert.deepEqual(sent, yes ? [false, true] : [false]);
        assert.equal(answer === null, !yes);
    }
});
