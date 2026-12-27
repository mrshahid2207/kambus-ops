// The email of a student, and the test email of the KAMBUS team.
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
const escapeHtml = v => String(v).replace(/</g, '&lt;');

test('the list shows the address, or that there is none', () => {
    const ctx = vm.createContext({ escapeHtml });
    vm.runInContext(cut('function studentEmailLine', 'function toggleStudentSelect'), ctx);
    assert.match(ctx.studentEmailLine({ email: 'a<b@x.com' }), /a&lt;b@x\.com/);
    assert.match(ctx.studentEmailLine({ email: null }), /No email saved/);
    assert.equal(ctx.studentEmailLine({}), '', 'an older server does not send it');
});

function page() {
    const sent = [], said = [];
    const fields = values => Object.fromEntries(Object.entries(values).map(([k, value]) => [k, { value }]));
    const ctx = vm.createContext({
        document: { getElementById: () => null }, showToast: (...a) => said.push(a), loadStudents() {}, loadDashboard() {},
        feesById: new Map(), openFeePayment() {}, openQuickForm: form => { ctx.form = form; },
        apiRequest: async (url, { method, body }) => { sent.push([method, url, body]); return ctx.answer || {}; },
    });
    return { ctx, sent, said, fields };
}

test('both forms send the address, and an emptied one removes it', async () => {
    const { ctx, sent, fields } = page();
    vm.runInContext(cut('async function submitEditStudent', '\n    async function submitAddStudent') + cut('async function submitAddStudent', '\n    function '), ctx);
    const values = { name: 'A', roll_number: 'b1', department: '', phone: '9', password: 'pass123', gender: '', bus_id: '', stop_id: '', fee_plan_id: '', student_id: '5' };
    const target = email => ({ ...fields({ ...values, email }), elements: fields({ ...values, email }), reset() {} });
    const event = email => ({ preventDefault() {}, target: target(email) });
    await ctx.submitAddStudent(event(' a@x.com '));
    await ctx.submitAddStudent(event(''));
    await ctx.submitEditStudent(event('b@x.com'));
    await ctx.submitEditStudent(event(''));
    assert.deepEqual(sent.map(([method, , body]) => [method, body.email]), [['POST', 'a@x.com'], ['POST', null], ['PATCH', 'b@x.com'], ['PATCH', '']]);
    for (const id of ['addStudentEmail', 'editStudentEmail']) assert.match(HTML, new RegExp(`type="email" name="email" id="${id}"`));
});

test('the test email says how it went', async () => {
    const { ctx, sent, said } = page();
    vm.runInContext(cut('function openTestEmail', '// ── Online payments'), ctx);
    ctx.openTestEmail();
    ctx.answer = { sent: false, reason: 'The mail server refused the login.' };
    await assert.rejects(ctx.form.onSubmit({ email: 'a@x.com' }), /refused the login/);
    assert.equal(said.length, 0);
    ctx.answer = { sent: true, reason: null, sent_from: 'bus@x.com' };
    await ctx.form.onSubmit({ email: 'a@x.com' });
    assert.deepEqual([...sent[1].slice(0, 2), sent[1][2].email], ['POST', '/super-admin/test-email', 'a@x.com']);
    assert.match(said[0][2], /bus@x\.com/);
    assert.match(HTML, /KambusAdmin\.openTestEmail\(\)/);
});
