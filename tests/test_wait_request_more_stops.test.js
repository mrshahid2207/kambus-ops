const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const driverJs = fs.readFileSync(path.join(__dirname, '..', 'app/src/main/assets/driver.js'), 'utf8');

test('driver wait card mentions other stops that also have requests', () => {
    assert.ok(driverJs.includes('activeWaitOtherGroups = requests.length - 1;'),
        'poll must record how many other stop groups are live');
    assert.ok(driverJs.includes('t("wait_more_stops", { count: activeWaitOtherGroups })'),
        'card must append the "+N more stop(s)" text');
    assert.equal((driverJs.match(/wait_more_stops:/g) || []).length, 3,
        'wait_more_stops must be translated in en, hi and te');
});
