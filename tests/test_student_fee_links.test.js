// A student and their fees are one tap apart, and the replacement-bus buttons
// open a screen that exists.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const assets = path.join(__dirname, '..', 'app/src/main/assets');
const ADMIN = fs.readFileSync(path.join(assets, 'admin.js'), 'utf8');
const HTML = fs.readFileSync(path.join(assets, 'admin.html'), 'utf8');
const cut = (from, to) => ADMIN.slice(ADMIN.indexOf(from), ADMIN.indexOf(to, ADMIN.indexOf(from)));

test('every showSection opens a section that exists', () => {
    const names = [...(ADMIN + HTML).matchAll(/showSection\((["'])([\w-]+)\1\)/g)].map(m => m[2]);
    assert.ok(names.length > 10);
    for (const name of names) assert.match(HTML, new RegExp(`id="section-${name}"`), name);
});

test('a replacement keeps the bus after the composer has rebuilt its fields', async () => {
    const elements = { announcementTemplateSelect: { value: 'CUSTOM' }, annFieldSourceBus: { value: '' } };
    let composed;
    const ctx = vm.createContext({
        document: { getElementById: id => elements[id] },
        composerReady: null, previewAnnouncementText() {}, calculateAffectedStudents() {},
        showSection(name) {
            assert.equal(name, 'notifications');
            ctx.composerReady = new Promise(done => { composed = done; }).then(() => { elements.annFieldSourceBus = { value: '' }; });
        },
    });
    vm.runInContext(cut('async function openBusReplacement', 'async function submitAddBus'), ctx);
    const done = ctx.openBusReplacement(57);
    composed();
    await done;
    assert.equal(elements.annFieldSourceBus.value, '57');
    assert.equal(elements.announcementTemplateSelect.value, 'TEMPLATE_B');
});

test('fee cards offer Edit until waived, and Pay only while something is open', () => {
    const ctx = vm.createContext({
        feesById: new Map(), FEE_STATUS_STYLE: { waived: ['', ''] },
        escapeHtml: v => String(v).replace(/</g, '&lt;'), rupees: v => `₹${v}`, idArg: String,
    });
    vm.runInContext(cut('function feeCard', 'function studentWithoutFeeCard'), ctx);
    const actions = status => [...ctx.feeCard({ id: 1, status, amount: 5, student_name: '<b>' }).matchAll(/KambusAdmin\.(\w+)/g)].map(m => m[1]);
    assert.deepEqual(actions('pending'), ['recordFeePayment', 'editFee', 'waiveFee']);
    assert.deepEqual(actions('paid'), ['editFee']);
    assert.deepEqual(actions('waived'), []);
    assert.doesNotMatch(ctx.feeCard({ id: 1, status: 'paid', amount: 5, student_name: '<b>' }), /<b>/);
});

test('the short forms open above a student’s fees', () => {
    assert.ok(HTML.indexOf('id="studentFeesModal"') > 0);
    assert.ok(HTML.indexOf('id="studentFeesModal"') < HTML.indexOf('id="quickFormModal"'));
});
