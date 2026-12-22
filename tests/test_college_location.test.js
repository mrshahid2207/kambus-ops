const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ASSETS = path.join(__dirname, '..', 'app/src/main/assets');
const read = name => fs.readFileSync(path.join(ASSETS, name), 'utf8');

const plain = value => JSON.parse(JSON.stringify(value));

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
