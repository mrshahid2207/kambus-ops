const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const native = read('app/src/main/java/com/example/kambus/MainActivity.kt');
const theme = read('app/src/main/assets/kambus-theme.css');

test('the keyboard height is taken off the page once', () => {
    assert.match(native, /setPadding\(0, 0, 0, keyboard\)/);
    assert.match(native, /insets\.inset\(0, 0, 0, keyboard\)/, 'WebView must not make room a second time');
    assert.match(native, /val bottom = if \(keyboardOpen\) 0 else/, 'nor may the page');
});

test('the bottom menu leaves while typing, and tall pop-ups scroll', () => {
    assert.match(theme, /html\.kambus-keyboard nav\.fixed\.bottom-0,\s*html\.kambus-keyboard \.pd-tabs \{ display: none/);
    assert.match(theme, /\.kx-modal-window \{\s*max-height: calc\(100vh[^}]*overflow-y: auto/);
});
