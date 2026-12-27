// Each college has its own office number: the admin sets it, the driver's emergency screen calls it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = f => fs.readFileSync(path.join(__dirname, '..', 'app/src/main/assets', f), 'utf8');
const ADMIN = read('admin.js'), PAGE = read('admin.html'), DRIVER = read('driver.html'), DRIVER_JS = read('driver.js'), UI = read('kambus-ui.js');

function element() {
    const names = new Set(['hidden']);
    return { attrs: {}, textContent: '', value: '', focus() {}, disabled: false,
        classList: { add: n => names.add(n), remove: n => names.delete(n), contains: n => names.has(n),
            toggle: (n, on) => (on ? names.add(n) : names.delete(n)) },
        setAttribute(n, v) { this.attrs[n] = v; }, removeAttribute(n) { delete this.attrs[n]; } };
}

function office(stored) {
    const link = element(), place = element(), saved = new Map(stored ? [['kambus_office_phone', stored]] : []);
    const ctx = vm.createContext({ document: { querySelectorAll: s => (s === '[data-office-call]' ? [link] : [place]) },
        localStorage: { getItem: k => saved.get(k) ?? null, setItem: (k, v) => saved.set(k, v), removeItem: k => saved.delete(k) } });
    vm.runInContext(UI.slice(UI.indexOf('const OFFICE_PHONE_KEY'), UI.indexOf('window.KambusUI = {')), ctx);
    return { link, place, saved, show: vm.runInContext('showOfficeNumber', ctx), set: vm.runInContext('setOfficeNumber', ctx) };
}

test('no page has a fixed office number any more; only 112 is the same everywhere', () => {
    for (const f of fs.readdirSync(path.join(__dirname, '..', 'app/src/main/assets')).filter(f => /\.(html|js)$/.test(f))) {
        for (const [, number] of read(f).matchAll(/href="tel:([0-9+]+)"/g)) assert.equal(number, '112', f);
    }
    assert.match(DRIVER, /<a data-office-call class="call-tile hidden">/);
    assert.match(DRIVER_JS, /setOfficeNumber\(driverCampusEntitlements\.office_phone\)/);
});

test('the call link follows the number, and disappears without one', () => {
    const page = office();
    page.set('0870 256-4888');
    assert.equal(page.link.attrs.href, 'tel:08702564888');
    assert.equal(page.place.textContent, '0870 256-4888');
    assert.equal(page.link.classList.contains('hidden'), false);
    page.set(null);
    assert.equal(page.link.classList.contains('hidden'), true);
    assert.equal(page.link.attrs.href, undefined);
    assert.equal(page.saved.size, 0);
});

test('the last number still works when the app opens without internet', () => {
    const page = office('+91 90000 00077');
    page.show();
    assert.equal(page.link.attrs.href, 'tel:+919000000077');
});

test('signing out forgets the number', () => {
    assert.equal(DRIVER_JS.match(/removeItem\("kambus_driver_dashboard"\);\s*localStorage\.removeItem\("kambus_office_phone"\)/g).length, 2);
});

function admin(college, { answer, sure = true } = {}) {
    const els = {}, calls = [], toasts = [];
    const ctx = vm.createContext({ cachedCampuses: [college], activeCollege: () => college, refreshCollegeLocation() {}, activeSection: 'dashboard',
        showToast: (...t) => toasts.push(t), confirm: async () => sure, String, encodeURIComponent,
        document: { getElementById: id => (els[id] ||= element()) },
        apiRequest: async (url, options) => { calls.push([url, options.method, options.body.office_phone]); return answer(options.body.office_phone); } });
    vm.runInContext(ADMIN.slice(ADMIN.indexOf('let officePhoneCollege'), ADMIN.indexOf('// 7. LIVE FLEET MONITORING MAP')).replace(/\/\/ =+\s*$/, ''), ctx);
    return { els, calls, toasts, open: () => vm.runInContext('openOfficePhoneModal()', ctx),
        save: typed => { els.officePhoneInput.value = typed; return vm.runInContext('saveOfficePhone', ctx)({ preventDefault() {} }); } };
}

test('the admin saves the number of the chosen college', async () => {
    const college = { id: 2, name: 'Second', office_phone: null };
    const page = admin(college, { answer: phone => ({ office_phone: phone }) });
    page.open();
    await page.save(' 0870 2564888 ');
    assert.deepEqual(page.calls, [['/admin/campus-office-phone?campus_id=2', 'PUT', '0870 2564888']]);
    assert.equal(college.office_phone, '0870 2564888');
    assert.equal(page.els.officePhoneModal.classList.contains('hidden'), true);
});

test('a refused number stays on the screen with the reason', async () => {
    const page = admin({ id: 2, name: 'Second', office_phone: null }, { answer: () => { throw new Error('Please enter a phone number'); } });
    page.open();
    await page.save('112');
    assert.equal(page.els.officePhoneError.textContent, 'Please enter a phone number');
    assert.equal(page.els.officePhoneModal.classList.contains('hidden'), false);
    assert.equal(page.els.btnSaveOfficePhone.disabled, false);
});

test('removing the number asks first', async () => {
    const page = admin({ id: 2, name: 'Second', office_phone: '9000000077' }, { answer: () => ({ office_phone: null }), sure: false });
    page.open();
    await page.save('');
    assert.equal(page.calls.length, 0);
});

test('the dashboard reminds the admin while there is no number', () => {
    assert.match(PAGE, /id="officePhoneNotice" class="hidden/);
    assert.match(ADMIN, /getElementById\("officePhoneNotice"\)\?\.classList\.toggle\("hidden", !knowsOffice \|\| Boolean\(college\.office_phone\)\)/);
});
