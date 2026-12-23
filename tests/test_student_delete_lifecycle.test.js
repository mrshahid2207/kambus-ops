const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('path');
const vm = require('node:vm');

function loadAdminJs() {
    return fs.readFileSync(path.join(__dirname, '..', 'app/src/main/assets/admin.js'), 'utf-8');
}

function loadAdminHtml() {
    return fs.readFileSync(path.join(__dirname, '..', 'app/src/main/assets/admin.html'), 'utf-8');
}

function extractFunction(src, name) {
    const startIdx = src.indexOf(`function ${name}(`);
    const asyncIdx = src.indexOf(`async function ${name}(`);
    const idx = asyncIdx !== -1 && (startIdx === -1 || asyncIdx < startIdx) ? asyncIdx : startIdx;
    assert.ok(idx !== -1, `Function ${name} not found in admin.js`);
    let depth = 0;
    let inBody = false;
    const bodyStart = src.indexOf(') {', idx);
    assert.ok(bodyStart !== -1, `Body start not found for ${name}`);
    for (let i = bodyStart + 2; i < src.length; i++) {
        if (src[i] === '{') {
            depth += 1;
            inBody = true;
        } else if (src[i] === '}') {
            depth -= 1;
            if (inBody && depth === 0) {
                return src.slice(idx, i + 1);
            }
        }
    }
    throw new Error(`Unbalanced braces extracting ${name}`);
}

test('applyCampusScope attaches campus_id for super_admin on student DELETE and reactivate', () => {
    const src = loadAdminJs();
    const fnSrc = extractFunction(src, 'applyCampusScope');
    const sandbox = {
        isPlatformSuperAdmin: () => true,
        getSelectedCampusId: () => 7,
    };
    vm.runInNewContext(`${fnSrc}\nthis.applyCampusScope = applyCampusScope;`, sandbox);

    assert.equal(
        sandbox.applyCampusScope('/admin/students/42', { method: 'DELETE' }),
        '/admin/students/42?campus_id=7'
    );
    assert.equal(
        sandbox.applyCampusScope('/admin/students/42/permanent', { method: 'DELETE' }),
        '/admin/students/42/permanent?campus_id=7'
    );
    assert.equal(
        sandbox.applyCampusScope('/admin/students/42/reactivate', { method: 'POST' }),
        '/admin/students/42/reactivate?campus_id=7'
    );
    assert.equal(
        sandbox.applyCampusScope('/admin/buses/42', { method: 'DELETE' }),
        '/admin/buses/42?campus_id=7'
    );
});

test('the superadmin\'s chosen college goes with every action inside it, and only those', () => {
    const fnSrc = extractFunction(loadAdminJs(), 'applyCampusScope');
    const scope = (selected, owner) => {
        const sandbox = { isPlatformSuperAdmin: () => owner, getSelectedCampusId: () => selected };
        vm.runInNewContext(`${fnSrc}\nthis.f = applyCampusScope;`, sandbox);
        return sandbox.f;
    };
    const f = scope(7, true);
    assert.equal(f('/parent/link-child'), '/parent/link-child?campus_id=7');
    assert.equal(f('/parent/unlink-child?parent_id=1&student_id=2'), '/parent/unlink-child?parent_id=1&student_id=2&campus_id=7');
    for (const path of ['/admin/drivers', '/admin/live-tracking', '/admin/messages/3/reply', '/admin/notifications/custom', '/admin/alerts/1/acknowledge']) {
        assert.equal(f(path), `${path}?campus_id=7`);
    }
    for (const path of ['/super-admin/campuses', '/admin/campuses', '/admin/campus-location?campus_id=2', '/admin/sessions', '/admin/sessions/driver/4/force-logout',
        '/admin/audit-logs', '/admin/create', '/admin/admins/3/disable', '/admin/ai/status', '/me/entitlements']) {
        assert.equal(f(path), path);
    }
    assert.equal(scope(null, true)('/admin/buses'), '/admin/buses');
    assert.equal(scope(7, false)('/admin/buses'), '/admin/buses', 'a college admin needs no parameter');
});

test('deleteStudent uses real response action for toast and surfaces errors cleanly', async () => {
    const src = loadAdminJs();
    const delSrc = extractFunction(src, 'deleteStudent');
    const reactSrc = extractFunction(src, 'reactivateStudent');
    const permSrc = extractFunction(src, 'permanentlyDeleteStudent');

    let confirmAnswer = true;
    let confirmPrompt = '';
    let apiImpl = async () => ({ action: 'deactivated', message: 'Student B24CS001 deactivated.' });
    const apiCalls = [];
    const toasts = [];
    let reloadStudents = 0;
    let reloadDashboard = 0;

    const sandbox = {
        confirm: async (msg) => {
            confirmPrompt = msg;
            return confirmAnswer;
        },
        apiRequest: async (url, opts) => {
            apiCalls.push({ url, opts });
            return apiImpl(url, opts);
        },
        selectedStudentIds: new Set([42]),
        showToast: (type, title, msg) => toasts.push({ type, title, msg }),
        loadStudents: () => { reloadStudents += 1; },
        loadDashboard: () => { reloadDashboard += 1; },
    };
    vm.runInNewContext(
        `${delSrc}\n${reactSrc}\n${permSrc}\nthis.deleteStudent = deleteStudent;\nthis.reactivateStudent = reactivateStudent;\nthis.permanentlyDeleteStudent = permanentlyDeleteStudent;`,
        sandbox
    );

    // 1. Cancel aborts
    confirmAnswer = false;
    await sandbox.deleteStudent(42, 'B24CS001');
    assert.equal(apiCalls.length, 0);
    assert.match(confirmPrompt, /Deactivate student B24CS001/i);

    // 2. Deactivated response uses deactivated toast
    confirmAnswer = true;
    await sandbox.deleteStudent(42, 'B24CS001');
    assert.equal(apiCalls[0].url, '/admin/students/42');
    assert.equal(apiCalls[0].opts.method, 'DELETE');
    assert.equal(toasts[0].title, 'Student Deactivated');
    assert.equal(toasts[0].msg, 'Student B24CS001 deactivated.');
    assert.equal(reloadStudents, 1);
    assert.equal(reloadDashboard, 1);

    // 3. Error response shows error toast
    apiImpl = async () => { throw new Error('Server failure'); };
    await sandbox.deleteStudent(42, 'B24CS001');
    assert.equal(toasts[1].type, 'error');
    assert.equal(toasts[1].title, 'Delete Failed');
    assert.equal(toasts[1].msg, 'Server failure');

    // 4. Reactivate and Permanent Delete handlers
    apiImpl = async (url) => ({
        action: url.endsWith('/permanent') ? 'deleted' : undefined,
        message: url.endsWith('/permanent') ? 'Student B24CS001 permanently deleted' : 'Student B24CS001 reactivated',
    });
    await sandbox.reactivateStudent(42, 'B24CS001');
    assert.equal(apiCalls[2].url, '/admin/students/42/reactivate');
    assert.equal(apiCalls[2].opts.method, 'POST');
    assert.equal(toasts[2].title, 'Student Reactivated');

    await sandbox.permanentlyDeleteStudent(42, 'B24CS001');
    assert.equal(apiCalls[3].url, '/admin/students/42/permanent');
    assert.equal(apiCalls[3].opts.method, 'DELETE');
    assert.equal(toasts[3].title, 'Permanently Deleted');
});

test('Student Directory UI has Active/Deactivated filter and lifecycle buttons', () => {
    const html = loadAdminHtml();
    const js = loadAdminJs();

    assert.match(html, /id="studentFilterStatus"/);
    assert.match(html, /<option value="active">Active Students<\/option>/);
    assert.match(html, /<option value="inactive">Deactivated Students<\/option>/);
    assert.match(js, /studentFilterStatus/);
    assert.match(js, /status=\$\{encodeURIComponent\(statusFilter\)\}/);
    assert.match(js, /window\.KambusAdmin\.reactivateStudent/);
    assert.match(js, /window\.KambusAdmin\.permanentlyDeleteStudent/);
    assert.match(js, /Permanent Delete/);
});
