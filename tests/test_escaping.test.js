// Server text must be escaped before it reaches innerHTML / popup HTML.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const assets = path.join(__dirname, '..', 'app/src/main/assets');
const admin = fs.readFileSync(path.join(assets, 'admin.js'), 'utf8');
const driver = fs.readFileSync(path.join(assets, 'driver.js'), 'utf8');

test('no "helper missing → render raw" fallbacks', () => {
    for (const [name, src] of [['admin.js', admin], ['driver.js', driver]]) {
        assert.ok(!/typeof escapeHtml/.test(src), `${name} still guards escapeHtml with typeof`);
    }
});

test('driver.js defines escapeHtml and it escapes markup', () => {
    const m = driver.match(/function escapeHtml\(value\) \{[\s\S]*?\n\}/);
    assert.ok(m, 'escapeHtml not defined at top level of driver.js');
    const ctx = {};
    vm.runInNewContext(`${m[0]}\nthis.escapeHtml = escapeHtml;`, ctx);
    assert.strictEqual(ctx.escapeHtml(`<img src=x onerror="a('1')">`), '&lt;img src=x onerror=&quot;a(&#39;1&#39;)&quot;&gt;');
    assert.strictEqual(ctx.escapeHtml(null), '');
});

test('driver.js renders names, stops and bus numbers escaped', () => {
    for (const raw of ['${firstStop.name}', '${p.student_name}', '${p.stop_name}', '${p.roll_number}',
        '${stop.name}', '${st.name}', '${COLLEGE_LOCATION.name}', '`Bus ${sourceBusNumber}`',
        "${p.source_bus_number || '?'}", '${firstStop.source_bus_number}']) {
        assert.ok(!driver.includes(raw), `driver.js still interpolates ${raw} raw`);
    }
});

test('admin.js idArg keeps integer ids bare and quotes anything else', () => {
    const pick = name => admin.match(new RegExp(`function ${name}\\(value\\) \\{[\\s\\S]*?\\n    \\}`))[0];
    const ctx = {};
    vm.runInNewContext(`${pick('escapeHtml')}\n${pick('jsArg')}\n${pick('idArg')}\nthis.idArg = idArg;`, ctx);
    assert.strictEqual(ctx.idArg(42), '42');
    assert.strictEqual(ctx.idArg('7'), '7');
    assert.strictEqual(ctx.idArg(null), 'null');
    assert.strictEqual(ctx.idArg(`1);alert(1`), '&quot;1);alert(1&quot;');
});

test('admin.js escapes status text and passes the AI token through jsArg', () => {
    assert.ok(!admin.includes('${t.status.toUpperCase()}'));
    assert.ok(!admin.includes('${c.status.toUpperCase()}'));
    assert.ok(!admin.includes("'${token}'"));
    assert.ok(admin.includes('confirmAiAction(${jsArg(token)}, this)'));
});
