// Import students: check the file, show the errors, and save only after a yes.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const assets = path.join(__dirname, '..', 'app/src/main/assets');
const ADMIN = fs.readFileSync(path.join(assets, 'admin.js'), 'utf8');
const HTML = fs.readFileSync(path.join(assets, 'admin.html'), 'utf8');
const cut = (from, to) => {
    const start = ADMIN.indexOf(from), end = ADMIN.indexOf(to, start);
    assert.ok(start >= 0 && end > start, from);
    return ADMIN.slice(start, end);
};
const FILE = { name: 'a.csv', size: 10 };
const GOOD = { total_rows: 2, ready_count: 2, imported_count: 0, errors: [] };

function page(answers, { yes = true } = {}) {
    const elements = {}, sent = [], said = [], asked = [];
    const el = id => elements[id] ||= { id, value: '', files: [FILE], hidden: new Set(['hidden']), classList: { add: c => el(id).hidden.add(c), remove: c => el(id).hidden.delete(c), toggle: (c, on) => (on ? el(id).hidden.add(c) : el(id).hidden.delete(c)) } };
    const ctx = vm.createContext({
        document: { getElementById: el }, window: {}, FormData: class { append(...a) { this.parts = a; } }, setTimeout,
        escapeHtml: v => String(v).replace(/</g, '&lt;'), lockScroll() {}, unlockScroll() {}, loadStudentFeePlans() {}, loadStudents() {}, loadDashboard() {},
        showToast: (...a) => said.push(a), confirm: async text => { asked.push(text); return yes; },
        apiRequest: async url => { sent.push(url); const a = answers.shift(); if (a instanceof Error) throw a; return a; },
    });
    vm.runInContext(cut('const IMPORT_ROWS_SHOWN', 'async function openAddStudentModal'), ctx);
    ctx.openImportStudents();
    return { ctx, el, sent, said, asked, result: () => el('importStudentsResult').innerHTML, canSave: () => !el('importStudentsConfirm').hidden.has('hidden') };
}
const CHECK = '/admin/students/import?dry_run=true', SAVE = '/admin/students/import?dry_run=false';

test('a right file is checked, then saved after a yes', async () => {
    const p = page([GOOD, { ...GOOD, imported_count: 2 }]);
    await p.ctx.checkImportFile();
    assert.deepEqual(p.sent, [CHECK]);
    assert.equal(p.el('importStudentsConfirm').textContent, 'Add 2 students');
    await p.ctx.confirmImportStudents();
    assert.deepEqual(p.sent, [CHECK, SAVE]);
    assert.match(p.said[0][2], /2 students added/);
    assert.ok(p.el('importStudentsModal').hidden.has('hidden'));
});

test('a no saves nothing', async () => {
    const p = page([GOOD], { yes: false });
    await p.ctx.checkImportFile();
    await p.ctx.confirmImportStudents();
    assert.deepEqual(p.sent, [CHECK]);
    assert.ok(p.canSave());
});

test('errors are listed by row, escaped, and cannot be saved', async () => {
    const p = page([{ ...GOOD, ready_count: 0, errors: [{ row: 9, field: 'phone', reason: 'x' }, { row: 3, field: 'bus_number', reason: 'Bus <b> not found' }] }]);
    await p.ctx.checkImportFile();
    assert.ok(p.result().indexOf('Row 3') < p.result().indexOf('Row 9'));
    assert.match(p.result(), /Bus number: Bus &lt;b> not found/);
    assert.equal(p.canSave(), false);
    await p.ctx.confirmImportStudents();
    assert.deepEqual(p.sent, [CHECK]);
});

test('a refused save shows its rows, and no answer is not called a failure', async () => {
    const refused = Object.assign(new Error('Nothing was saved.'), { status: 422, data: { ...GOOD, errors: [{ row: 2, field: 'phone', reason: 'taken' }] } });
    for (const [error, words] of [[refused, /Nothing was saved\.[\s\S]*Row 2/], [new TypeError('Failed to fetch'), /may or may not have been added/]]) {
        const p = page([GOOD, error]);
        await p.ctx.checkImportFile();
        await p.ctx.confirmImportStudents();
        assert.match(p.result(), words);
        assert.equal(p.canSave(), false);
    }
});

test('a late answer for a closed or replaced file is dropped', async () => {
    const p = page([GOOD]);
    const checking = p.ctx.checkImportFile();
    p.ctx.openImportStudents();
    await checking;
    assert.equal(p.canSave(), false);
});

test('a file over 2 MB is not sent', async () => {
    const p = page([]);
    p.el('importStudentsFile').files = [{ name: 'a.csv', size: 3e6 }];
    await p.ctx.checkImportFile();
    assert.deepEqual(p.sent, []);
    assert.match(p.result(), /larger than 2 MB/);
});

test('a chosen fee needs a due date, is named in the question, and goes only with the save', async () => {
    const p = page([GOOD, { ...GOOD, imported_count: 2, fees_assigned: 2 }]);
    const plan = p.el('importFeePlan'), due = p.el('importFeeDate');
    due.reportValidity = () => Boolean(due.value);
    assert.match(HTML, /id="importFeeDate" required/);
    assert.ok(p.el('importFeeDateRow').hidden.has('hidden'));
    plan.value = '7';
    plan.selectedOptions = [{ textContent: 'Annual (₹12,000)' }];
    p.ctx.toggleImportFeeDate();
    assert.ok(!p.el('importFeeDateRow').hidden.has('hidden'));
    await p.ctx.checkImportFile();
    await p.ctx.confirmImportStudents();
    assert.deepEqual(p.sent, [CHECK]);
    assert.deepEqual(p.asked, []);
    due.value = '2027-01-30';
    await p.ctx.confirmImportStudents();
    assert.match(p.asked[0], /^Add 2 students, each with the bus fee Annual \(₹12,000\), due 30\/01\/2027\?/);
    assert.deepEqual(p.sent, [CHECK, `${SAVE}&fee_plan_id=7&fee_due_date=2027-01-30`]);
    assert.match(p.said[0][2], /2 students added, each with a bus fee/);
    assert.equal(plan.disabled, false);
});

test('export asks first, then downloads a dated file', async () => {
    for (const yes of [false, true]) {
        const p = page([{}], { yes }), links = [];
        p.ctx.document.createElement = () => { const link = { click() { links.push(link); } }; return link; };
        p.ctx.URL = { createObjectURL: () => 'blob:1', revokeObjectURL() {} };
        p.ctx.setTimeout = () => {};
        await p.ctx.exportStudents();
        assert.deepEqual(p.sent, yes ? ['/admin/students/export'] : []);
        assert.equal(links.length, yes ? 1 : 0);
        if (yes) assert.match(links[0].download, /^kambus-students-\d{4}-\d\d-\d\d\.xlsx$/);
    }
});

test('in the Android app the phone saves the file', async () => {
    for (const [result, kind] of [['saved', 'success'], ['failed', 'error'], ['cancelled', undefined]]) {
        const p = page([{ type: 'application/x' }]), saves = [];
        p.ctx.FileReader = class { readAsDataURL() { this.result = 'data:application/x;base64,QUJD'; this.onload(); } };
        p.ctx.window.AndroidFiles = { save: (id, ...file) => { saves.push(file); setImmediate(() => p.ctx.window.KambusFiles.saved(id, result)); } };
        await p.ctx.exportStudents();
        assert.equal(saves.length, 1);
        assert.match(saves[0][0], /\.xlsx$/);
        assert.deepEqual(saves[0].slice(1), ['application/x', 'QUJD']);
        assert.equal(p.said[0]?.[0], kind);
        assert.equal(p.el('exportStudentsButton').disabled, false);
    }
});

test('the buttons start hidden and every action exists', () => {
    assert.match(HTML, /id="studentFileButtons" class="hidden"/);
    const exported = ADMIN.slice(ADMIN.lastIndexOf('window.KambusAdmin = {'));
    for (const name of ['exportStudents', 'openImportStudents', 'closeImportStudents', 'getImportTemplate', 'checkImportFile', 'toggleImportFeeDate', 'confirmImportStudents']) {
        assert.match(HTML, new RegExp(`KambusAdmin\\.${name}\\(`));
        assert.match(exported, new RegExp(`\\b${name},`));
    }
});
