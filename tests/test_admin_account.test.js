// "My account": the signed-in admin sees their name and changes their own details.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = f => fs.readFileSync(path.join(__dirname, '..', 'app/src/main/assets', f), 'utf8');
const ADMIN = read('admin.js'), PAGE = read('admin.html');
const RAVI = { admin_id: 7, name: 'Ravi Kumar', phone: '9000000077', email: null, role: 'admin', campus_name: 'First College' };

function element() {
    const names = new Set();
    return { textContent: '', value: '', disabled: false, reset() {},
        classList: { add: n => names.add(n), remove: n => names.delete(n), contains: n => names.has(n),
            toggle: (n, on) => (on ? names.add(n) : names.delete(n)) } };
}

function account({ profile = RAVI, saved, answer } = {}) {
    const els = Object.fromEntries(['accountName', 'accountPhone', 'accountEmail', 'accountPassword', 'passwordNow', 'passwordNew', 'passwordAgain'].map(id => [id, element()]));
    els.accountForm = { reset: () => ['accountName', 'accountPhone', 'accountEmail', 'accountPassword'].forEach(id => { els[id].value = ''; }) };
    const marks = {}, calls = [], toasts = [], store = new Map(saved ? [['kambus_saved_identifier', saved]] : []);
    let left = false;
    const ctx = vm.createContext({
        document: { getElementById: id => (els[id] ??= element()), querySelectorAll: s => [(marks[s] ??= element())] },
        localStorage: { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) },
        apiRequest: async (url, options) => {
            if (!options) { while (page.slow) await new Promise(setImmediate); if (profile instanceof Error) throw profile; return profile; }
            calls.push([url, options.method, options.body]);
            if (answer instanceof Error) throw answer;
            if (answer === 'signed out') return undefined;  // as apiRequest does, on its way to the sign-in page
            return { ...profile, changed: [], ...answer };
        },
        showToast: (...t) => toasts.push(t), setTimeout: fn => fn(), leaveToSignIn: () => { left = true; } });
    vm.runInContext(ADMIN.slice(ADMIN.indexOf('    let myAccount = null;'), ADMIN.indexOf('    // ACTIVE SESSIONS & FORCE LOGOUT')), ctx);
    const page = { els, marks, calls, toasts, store, slow: false, left: () => left, run: name => vm.runInContext(name, ctx)({ preventDefault() {} }) };
    return page;
}

test('every page shows who is signed in, and leads to My account', () => {
    assert.match(PAGE, /admin-sidebar-footer[\s\S]{0,200}showSection\('account'\)[\s\S]{0,300}data-my-name/);
    assert.match(PAGE, /<section id="section-account" class="admin-section/);
    assert.match(ADMIN, /case "account":\s*loadAccount\(\);/);
    assert.match(ADMIN, /loadMyAccount\(\)\.catch/);
    for (const name of ['saveMyDetails', 'changeMyPassword', 'loadAccount', 'openEditAdminModal', 'submitEditAdmin'])
        assert.match(ADMIN.slice(ADMIN.indexOf('window.KambusAdmin = {')), new RegExp(`\\b${name},`));
});

test('the name, initials and college appear together', async () => {
    const page = account();
    await page.run('loadAccount');
    assert.equal(page.marks['[data-my-name]'].textContent, 'Ravi Kumar');
    assert.equal(page.marks['[data-my-initials]'].textContent, 'RK');
    assert.equal(page.marks['[data-my-role]'].textContent, 'First College');
    assert.match(page.els.dashboardDate.textContent, /^Hello, Ravi Kumar/);
    assert.equal(page.els.accountPhone.value, '9000000077');
    assert.equal(page.els.accountEmail.value, '');
    const owner = account({ profile: { ...RAVI, name: 'रवि', role: 'super_admin', campus_name: null } });
    await owner.run('loadAccount');
    assert.equal(owner.marks['[data-my-initials]'].textContent, 'र');
    assert.equal(owner.marks['[data-my-role]'].textContent, 'KAMBUS team');
});

test('without an answer there is a retry, and nothing can be saved over the real details', async () => {
    const page = account({ profile: new Error('Not Found') });
    await page.run('loadAccount');
    assert.equal(page.els.accountLoadError.classList.contains('hidden'), false);
    await page.run('saveMyDetails');
    assert.equal(page.calls.length, 0);
    assert.match(page.els.accountError.textContent, /not loaded yet/);
});

test('slow internet: what was typed meanwhile stays, the other fields are filled', async () => {
    const page = account();
    page.slow = true;
    const loading = page.run('loadAccount');
    page.els.accountName.value = 'Ravi K';
    page.slow = false;
    await loading;
    assert.equal(page.els.accountName.value, 'Ravi K');
    assert.equal(page.els.accountPhone.value, '9000000077');
});

test('a session that ended never looks like a saved change', async () => {
    const page = account({ answer: 'signed out' });
    await page.run('loadAccount');
    page.els.passwordNew.value = page.els.passwordAgain.value = 'a-longer-one-1';
    for (const save of ['saveMyDetails', 'changeMyPassword']) await page.run(save);
    assert.equal(page.calls.length, 2);
    assert.deepEqual(page.toasts, []);
    assert.equal(page.els.accountError.textContent, '');
    assert.equal(page.els.passwordError.textContent, '');
});

test('saving sends the current password, and the sign-in page learns the new number', async () => {
    const page = account({ saved: '9000000077', answer: { phone: '9000000099', changed: ['phone number'] } });
    await page.run('loadAccount');
    page.els.accountPhone.value = ' 9000000099 ';
    page.els.accountPassword.value = 'secret';
    await page.run('saveMyDetails');
    assert.deepEqual(JSON.parse(JSON.stringify(page.calls)), [['/admin/profile', 'PATCH', { name: 'Ravi Kumar', phone: '9000000099', email: '', current_password: 'secret' }]]);
    assert.equal(page.store.get('kambus_saved_identifier'), '9000000099');
    assert.equal(page.els.accountPassword.value, '');
    assert.match(page.toasts[0][2], /phone number/);
});

test('an unchanged way to sign in stays remembered', async () => {
    const page = account({ saved: 'RAVI KUMAR', answer: { phone: '9000000099', changed: ['phone number'] } });
    await page.run('loadAccount');
    await page.run('saveMyDetails');
    assert.equal(page.store.get('kambus_saved_identifier'), 'RAVI KUMAR');
});

test('a refusal is shown by the button and keeps what was typed', async () => {
    const page = account({ answer: new Error('Your current password is not correct.') });
    await page.run('loadAccount');
    page.els.accountName.value = 'New Name';
    await page.run('saveMyDetails');
    assert.equal(page.els.accountError.textContent, 'Your current password is not correct.');
    assert.equal(page.els.accountName.value, 'New Name');
    assert.equal(page.els.btnSaveAccount.disabled, false);
});

test('a new password is typed twice, and then everyone signs in again', async () => {
    const page = account();
    page.els.passwordNew.value = 'a-longer-one-1'; page.els.passwordAgain.value = 'a-longer-one-2'; page.els.passwordNow.value = 'old';
    await page.run('changeMyPassword');
    assert.equal(page.calls.length, 0);
    page.els.passwordAgain.value = 'a-longer-one-1';
    await page.run('changeMyPassword');
    assert.deepEqual(JSON.parse(JSON.stringify(page.calls[0][2])), { password: 'a-longer-one-1', current_password: 'old' });
    assert.equal(page.left(), true);
});

test('your own account never depends on the college chosen at the top', () => {
    const rule = ADMIN.slice(ADMIN.indexOf('function applyCampusScope'), ADMIN.indexOf('function applyCampusScope') + 1200);
    assert.match(rule, /campus-office-phone\|profile\|/);
});
