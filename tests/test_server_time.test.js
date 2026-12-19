// admin.js must read zone-less server times as UTC.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'app/src/main/assets/admin.js'), 'utf8');

function extract(name) {
    const start = SRC.indexOf(`function ${name}(`);
    assert.ok(start !== -1, `${name} must exist`);
    let depth = 0;
    for (let i = SRC.indexOf('{', start); i < SRC.length; i++) {
        if (SRC[i] === '{') depth++;
        else if (SRC[i] === '}' && --depth === 0) return SRC.slice(start, i + 1);
    }
    throw new Error(name);
}

const ctx = vm.createContext({});
vm.runInContext(`${extract('parseServerTime')}; this.parse = parseServerTime;`, ctx);

test('a naive server time is read as UTC', () => {
    assert.equal(ctx.parse('2026-12-15T09:38:24.948511').toISOString(), '2026-12-15T09:38:24.948Z');
});

test('times that carry a zone are left alone', () => {
    assert.equal(ctx.parse('2026-12-15T09:38:24Z').toISOString(), '2026-12-15T09:38:24.000Z');
    assert.equal(ctx.parse('2026-12-15T15:08:24+05:30').toISOString(), '2026-12-15T09:38:24.000Z');
});

test('admin message and login times go through the UTC parser', () => {
    assert.doesNotMatch(SRC, /new Date\((?:m|s)\.(?:created_at|replied_at|last_login_at)\)/);
    assert.match(extract('formatDateTime'), /parseServerTime\(/);
});
