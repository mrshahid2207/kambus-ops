// The driver must see, and hear, who is new at a stop.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ASSETS = path.join(__dirname, '..', 'app/src/main/assets');
const driverJs = fs.readFileSync(path.join(ASSETS, 'driver.js'), 'utf8');
const adminJs = fs.readFileSync(path.join(ASSETS, 'admin.js'), 'utf8');

function extractFunc(src, name) {
    const start = src.search(new RegExp(`function ${name}\\(`));
    assert.ok(start >= 0, name);
    let depth = 0;
    for (let i = src.indexOf(') {', start) + 2; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
    }
    throw new Error(name);
}

const escapeHtml = v => String(v).replace(/</g, '&lt;');
const words = {
    new_from_bus: 'from Bus {bus}', new_from_other_bus: 'from another bus', new_stop_change: 'new stop', new_more: '+{count} more',
    voice_new_one: '{name} is new here', voice_new_many: '{count} students are new here',
};
const t = (key, vars = {}) => words[key].replace(/\{(\w+)\}/g, (_, k) => vars[k]);
const ctx = vm.createContext({ t, escapeHtml });
vm.runInContext(['newPassengersAt', 'newPassengersHtml', 'newPassengersSpoken'].map(n => extractFunc(driverJs, n)).join('\n')
    + '\nthis.html = newPassengersHtml; this.spoken = newPassengersSpoken;', ctx);
const text = html => html.replace(/<\/span>/g, '|').replace(/<[^>]+>/g, '');

const regular = { name: 'Ravi' };
const replacement = { name: 'Kishor', is_reallocated: true, source_bus_number: '4' };
const moved = { name: 'Asha', is_stop_change: true };

test('replacement passengers and stop changes are named, regular ones are not', () => {
    assert.equal(text(ctx.html({ students: [regular, replacement, moved] })), 'Kishor from Bus 4|Asha new stop|');
    assert.equal(ctx.html({ students: [regular] }), '');
    assert.equal(ctx.html({}), '');
});

test('a long list is cut, and names are escaped', () => {
    assert.match(text(ctx.html({ students: Array(6).fill(replacement) })), /\+2 more\|$/);
    assert.doesNotMatch(ctx.html({ students: [{ name: '<img>', is_stop_change: true }] }), /<img>/);
});

test('the driver hears it too', () => {
    assert.equal(ctx.spoken({ students: [replacement] }), '. Kishor is new here');
    assert.equal(ctx.spoken({ students: [replacement, moved] }), '. 2 students are new here');
    assert.equal(ctx.spoken({ students: [regular] }), '');
});

test('every language has the new words', () => {
    for (const key of [...Object.keys(words), 'voice_list_changed']) {
        assert.equal(driverJs.split(`        ${key}: "`).length - 1, 3, key);
    }
    assert.match(fs.readFileSync(path.join(ASSETS, 'driver.html'), 'utf8'), /id="nextStopNewPassengers"/);
});

test('the office sees which bus a student is on today, why, and until when', () => {
    const admin = vm.createContext({ escapeHtml });
    vm.runInContext(`${extractFunc(adminJs, 'busTodayNote')}; this.note = busTodayNote;`, admin);
    const note = s => admin.note(s).replace(/<[^>]+>/g, '');
    assert.equal(note({ bus_number: '1' }), '');
    assert.equal(note({ bus_today_number: '4', bus_today_reason: 'missed_bus' }), 'On Bus 4: missed bus, until that trip ends');
    assert.equal(note({ bus_today_number: '4', bus_today_reason: 'temporary', bus_today_until: '2026-12-25' }), 'On Bus 4: temporary stop until 2026-12-25');
    assert.equal(note({ bus_today_number: '4', bus_today_reason: 'breakdown', source_bus_number: '2', bus_today_until: '2026-12-23' }), 'On Bus 4: Bus 2 breakdown until 2026-12-23');
    assert.equal(note({ bus_today_number: '4', bus_today_reason: 'wait_request' }), 'On Bus 4: wait request, until that trip ends');
});
