// Requests for KAMBUS from the website, and where the admin page sends people to sign in.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ADMIN = fs.readFileSync(path.join(__dirname, '..', 'app/src/main/assets/admin.js'), 'utf8');
const cut = (from, to) => {
    const start = ADMIN.indexOf(from), end = ADMIN.indexOf(to, start);
    assert.ok(start >= 0 && end > start, from);
    return ADMIN.slice(start, end);
};
const escapeHtml = t => String(t ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const ROW = { id: 4, name: '<b>R</b>', institution: '"><img src=x>', institution_type: 'college', role: null, city: null, phone: '+91 90000 00077',
    email: 'a@x.com', buses: 1, students: 60, features: ['<i>'], message: '<script>', status: 'new', note: null, created_at: '2026-12-27T10:00:00Z' };

function page(rows) {
    const box = { innerHTML: '' }, badge = { classList: { toggle(name, on) { badge.hidden = on; } } }, calls = [];
    const ctx = vm.createContext({
        escapeHtml, formatDateTime: String, showToast() {}, openQuickForm(form) { ctx.form = form; }, confirm: async () => ctx.yes,
        document: { getElementById: id => ({ enquiriesList: box, enquiriesNavBadge: badge })[id] },
        apiRequest: async (url, options = {}) => { calls.push([options.method || 'GET', url, options.body]); return { enquiries: rows, new: rows.length, total: rows.length }; },
    });
    vm.runInContext(cut('let enquiries = [];', '// ── Online payments'), ctx);
    return { ctx, box, badge, calls };
}

test('what strangers typed is shown as text, with a phone link and the count', async () => {
    const { ctx, box, badge } = page([ROW]);
    await ctx.loadEnquiries();
    assert.doesNotMatch(box.innerHTML, /<img|<script|<i>|<b>R/);
    assert.match(box.innerHTML, /href="tel:\+919000000077"/);
    assert.match(box.innerHTML, /1 bus, 60 students/);
    assert.deepEqual([badge.textContent, badge.hidden], [1, false]);
    const empty = page([]);
    await empty.ctx.loadEnquiries();
    assert.match(empty.box.innerHTML, /No enquiries yet/);
    assert.equal(empty.badge.hidden, true);
});

test('status, note and delete reach the server; delete only after a yes', async () => {
    const { ctx, calls } = page([ROW]);
    await ctx.loadEnquiries();
    await ctx.setEnquiryStatus(4, { value: 'contacted' });
    ctx.openEnquiryNote(4);
    await ctx.form.onSubmit({ note: '' });
    ctx.yes = false;
    await ctx.deleteEnquiry(4);
    ctx.yes = true;
    await ctx.deleteEnquiry(4);
    const sent = JSON.parse(JSON.stringify(calls.filter(c => c[0] !== 'GET')));
    assert.deepEqual(sent, [['PATCH', '/super-admin/enquiries/4', { status: 'contacted' }], ['PATCH', '/super-admin/enquiries/4', { note: '' }],
        ['DELETE', '/super-admin/enquiries/4', null]]);
});

test('the app signs in on index.html, the website on login.html', () => {
    const line = cut('const LOGIN_PAGE', ';') + '; LOGIN_PAGE';
    assert.equal(vm.runInNewContext(line, { location: { hostname: 'appassets.androidplatform.net' } }), 'index.html');
    assert.equal(vm.runInNewContext(line, { location: { hostname: 'kambus-admin.onrender.com' } }), 'login.html');
    assert.doesNotMatch(ADMIN, /href = "index\.html"/);
});
