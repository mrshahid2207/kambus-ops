// apiRequest() already returns the server's data and throws on failure, and
// kambus-ui.js makes confirm()/prompt() return Promises. Screens that forgot
// either one showed "Not found" for every fee and deleted without asking.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const assets = path.join(__dirname, '..', 'app/src/main/assets');
const read = name => fs.readFileSync(path.join(assets, name), 'utf8');
const ADMIN = read('admin.js');
const HTML = read('admin.html');

test('nothing treats an apiRequest answer as a fetch Response', () => {
    const uses = [...ADMIN.matchAll(/(?:const|let)\s+(\w+)\s*=\s*await apiRequest\(/g)];
    assert.ok(uses.length > 20);
    for (const use of uses) {
        const after = ADMIN.slice(use.index, use.index + 600).split(/\n    }\n/)[0];
        assert.doesNotMatch(after, new RegExp(`\\b${use[1]}\\.(?:ok\\b|json\\()`), after.slice(0, 120));
    }
    assert.doesNotMatch(ADMIN, /\.then\(r => \{ if \(!r\.ok\)/);
});

test('confirm and prompt are always awaited', () => {
    for (const file of ['admin.js', 'driver.js']) {
        const bare = read(file).split('\n').filter(line => !line.trim().startsWith('//') &&
            /(?<![.\w])(?:confirm|prompt)\(/.test(line) && !/await (?:confirm|prompt)\(/.test(line));
        assert.deepEqual(bare, [], file);
    }
});

test('showToast gets its type first', () => {
    const calls = [...ADMIN.matchAll(/(?<!function )showToast\(([^,)]*)/g)].map(m => m[1].trim());
    assert.ok(calls.length > 20);
    assert.deepEqual(calls.filter(first => /^`|^err|^"(?!(?:error|warning|success|info)")/.test(first)), []);
});

test('buttons only call functions KambusAdmin has', () => {
    const exported = ADMIN.slice(ADMIN.lastIndexOf('window.KambusAdmin = {'));
    for (const [, name] of (HTML + ADMIN).matchAll(/window\.KambusAdmin\.(\w+)\(/g)) {
        assert.match(exported, new RegExp(`\\b${name}\\b`), name);
    }
});

test('nobody has to know a database id', () => {
    assert.doesNotMatch(HTML, /placeholder="(?:Enter )?(?:trip|bus|driver|student) ID/i);
});
