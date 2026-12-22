const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ASSETS = path.join(__dirname, '..', 'app/src/main/assets');
const read = name => fs.readFileSync(path.join(ASSETS, name), 'utf8');

/** Runs college-picker.js with a tiny page and a pretend server. */
async function picker(list, { choice = null, offline = false, stored = {} } = {}) {
    const store = { ...stored, ...(choice ? { kambus_college_id: choice } : {}) };
    const row = { hidden: true };
    const select = { dataset: {}, options: [], value: '', addEventListener(_, fn) { this.change = fn; },
        replaceChildren(...items) { this.options = items; }, focus() {} };
    const context = {
        window: {}, Number, JSON, String, Array,
        Option: function (text, value) { this.textContent = text; this.value = value; },
        localStorage: { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = v; } },
        document: { getElementById: id => ({ collegeRow: row, collegeSelect: select })[id] || null },
        fetch: async () => { if (offline) throw new Error('offline'); return { ok: true, json: async () => list }; }
    };
    vm.runInNewContext(read('college-picker.js'), context);
    await context.window.KambusCollege.init('http://api');
    return { api: context.window.KambusCollege, row, select, store };
}
const plain = value => JSON.parse(JSON.stringify(value));
const ONE = [{ id: 1, name: 'First', campus_type: 'college' }];
const TWO = [...ONE, { id: 2, name: 'Second', campus_type: 'school' }];

test('one college: nothing to choose, and it is sent along', async () => {
    const { api, row } = await picker(ONE);
    assert.equal(row.hidden, true);
    assert.equal(api.missing(), false);
    assert.deepEqual(plain(api.field()), { campus_id: 1 });
});

test('two colleges: a choice is needed, then remembered', async () => {
    const { api, row, select, store } = await picker(TWO);
    assert.equal(row.hidden, false);
    assert.equal(api.missing(), true);
    assert.deepEqual(plain(api.field()), {});
    select.change({ target: { value: '2' } });
    assert.equal(api.missing(), false);
    assert.deepEqual(plain(api.field()), { campus_id: 2 });
    assert.equal(store.kambus_college_id, '2');
    assert.equal(store.kambus_campus_type, 'school');
});

test('a college that was closed is no longer chosen', async () => {
    assert.equal((await picker(TWO, { choice: '9' })).api.missing(), true);
});

test('without internet the last list is used', async () => {
    const { api } = await picker(null, { offline: true, choice: '2', stored: { kambus_college_list: JSON.stringify(TWO) } });
    assert.deepEqual(plain(api.field()), { campus_id: 2 });
});

function extract(src, start) {
    const from = src.indexOf(start);
    assert.ok(from !== -1, `${start} must exist`);
    let depth = 0;
    for (let i = src.indexOf('{', src.indexOf(')', from)); i < src.length; i++) {
        if (src[i] === '{') depth++;
        if (src[i] === '}' && --depth === 0) return src.slice(from, i + 1);
    }
}

function admin({ owner = false, selected = null, campuses }) {
    const context = { cachedCampuses: campuses, DEFAULT_MAP_CENTER: [18, 79], Number, String, Math,
        isPlatformSuperAdmin: () => owner, getSelectedCampusId: () => selected, getJwtPayload: () => ({ campus_id: 2 }) };
    const src = read('admin.js');
    vm.runInNewContext(['activeCollege', 'collegeCoords', 'parseCoordinates'].map(n => extract(src, `function ${n}(`)).join('\n'), context);
    return context;
}
const PLACED = [{ id: 1, location: { latitude: 10, longitude: 20 } }, { id: 2, location: null }];

test('an admin sees their own college, the super-admin the one they picked', () => {
    assert.equal(admin({ campuses: PLACED }).activeCollege().id, 2);
    assert.equal(admin({ campuses: PLACED, owner: true, selected: 1 }).activeCollege().id, 1);
    assert.equal(admin({ campuses: PLACED, owner: true }).activeCollege(), null);
});

test('a college without a place never shows another college\'s', () => {
    const page = admin({ campuses: PLACED });
    assert.equal(page.collegeCoords(), null);
    assert.deepEqual(plain(page.collegeCoords(PLACED[0])), [10, 20]);
});

test('coordinates can be pasted', () => {
    const { parseCoordinates } = admin({ campuses: [] });
    assert.deepEqual(plain(parseCoordinates('17.98, 79.53')), [17.98, 79.53]);
    assert.deepEqual(plain(parseCoordinates('(17.98,79.53)')), [17.98, 79.53]);
    for (const text of ['Warangal', '95, 10', '10, 200', '']) assert.equal(parseCoordinates(text), null);
});
