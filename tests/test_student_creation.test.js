// Seats of a bus, the warning when it is full, and the student forms.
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
const tag = pattern => HTML.match(new RegExp(`<input[^>]*${pattern}[^>]*>`))[0];
const SEATS = cut('const seatsNote', 'async function loadBusesDropdown');
const COUNT = cut('const studentCount', '\n');

function page(extra = {}) {
    const elements = {}, sent = [], said = [], asked = [], lists = [];
    const ctx = vm.createContext({
        document: {
            getElementById: id => elements[id] ?? null,
            querySelectorAll: () => lists,
        },
        escapeHtml: v => String(v).replace(/</g, '&lt;'), showToast: (...a) => said.push(a), showSaved: (...a) => said.push(a),
        confirm: async text => { asked.push(text); return ctx.yes; }, yes: true, cachedBuses: [],
        isPlatformSuperAdmin: () => false, cachedGet: async () => ({ buses: ctx.buses }), console,
        loadBuses() {}, loadDashboard() {}, loadStudents() {}, openBusModal() {}, feesById: new Map(), openFeePayment() {},
        apiRequest: async (url, { method, body }) => { sent.push([method, url, body]); return {}; }, ...extra,
    });
    return { ctx, elements, sent, said, asked, lists, run: code => vm.runInContext(code, ctx) };
}
const fields = values => ({ preventDefault() {}, target: { reset() {}, ...Object.fromEntries(Object.entries(values).map(([k, value]) => [k, { value }])) } });

test('a new bus can have seats, and an empty box sends null', async () => {
    const p = page();
    p.run(SEATS + cut('async function submitAddBus', '\n    async function deleteBus'));
    const bus = { bus_number: '4', registration_number: '', driver_id: '', route_id: '', gender_restriction: '' };
    await p.ctx.submitAddBus(fields({ ...bus, capacity: '40' }));
    await p.ctx.submitAddBus(fields({ ...bus, capacity: '' }));
    assert.deepEqual(p.sent.map(([method, url, body]) => [method, url, body.capacity]), [['POST', '/admin/buses', 40], ['POST', '/admin/buses', null]]);
    for (const box of [tag('name="capacity"'), tag('id="modalEditBusSeats"')]) {
        assert.match(box, /type="number"/);
        assert.match(box, /min="1" max="300"/);
        assert.doesNotMatch(box, /required/);
    }
});

test('the bus window saves the seats, and not a number that cannot be right', async () => {
    const p = page();
    p.run(SEATS + cut('async function submitUpdateBusGeneralProps', '\n    function replaceCurrentBus'));
    const seats = { value: '52', reportValidity: () => seats.fine, fine: true };
    Object.assign(p.elements, { modalEditBusNumber: { value: '4' }, modalEditBusReg: { value: '' }, modalEditBusStatus: { value: 'active' }, modalEditBusGender: { value: '' }, modalEditBusSeats: seats });
    await p.ctx.submitUpdateBusGeneralProps(7);
    seats.value = '';
    await p.ctx.submitUpdateBusGeneralProps(7);
    seats.fine = false;  // 500 seats, or letters
    await p.ctx.submitUpdateBusGeneralProps(7);
    assert.deepEqual(p.sent.map(([method, url, body]) => [method, url, body.capacity]), [['PATCH', '/admin/buses/7', 52], ['PATCH', '/admin/buses/7', null]]);
    assert.match(cut('function renderBusModal', 'async function submitUpdateBusGeneralProps'), /setField\("modalEditBusSeats", bus\.capacity, shown\?\.capacity\)/);
});

test('only Add Student shows the seats, and only of a bus that has them', async () => {
    const p = page();
    p.lists.push({ id: 'addStudentBus', value: '' }, { id: 'assignStudentBusSelect', value: '' });
    p.ctx.buses = [
        { bus_id: 1, bus_number: '1', route_name: 'North', capacity: 40, registered_count: 38, student_count: 5 },
        { bus_id: 2, bus_number: '2', capacity: null, registered_count: 70 }, { bus_id: 3, bus_number: '3', capacity: 40 },
    ];
    p.run(SEATS + cut('async function loadBusesDropdown', '\n    async function loadDriversDropdown'));
    await p.ctx.loadBusesDropdown();
    const names = list => [...list.innerHTML.matchAll(/>([^<]*)<\/option>/g)].map(m => m[1]).slice(1);
    assert.deepEqual(names(p.lists[0]), ['Bus 1 (North), 38 of 40 seats', 'Bus 2 (No route)', 'Bus 3 (No route)']);
    assert.deepEqual(names(p.lists[1]), ['Bus 1 (North)', 'Bus 2 (No route)', 'Bus 3 (No route)']);
});

test('a full bus is asked about before the student is saved', async () => {
    const p = page({ cachedBuses: [
        { bus_id: 1, bus_number: '1', capacity: 40, registered_count: 40 }, { bus_id: 2, bus_number: '2', capacity: 40, registered_count: 39 },
        { bus_id: 3, bus_number: '3', capacity: null, registered_count: 90 }, { bus_id: 4, bus_number: '4', capacity: 40 },
    ] });
    p.run(COUNT + cut('async function submitAddStudent', '\n    async function deleteStudent'));
    const student = bus => fields({ name: 'A', roll_number: 'b1', department: '', phone: '9', email: '', password: 'pass123', gender: '', stop_id: '', fee_plan_id: '', bus_id: bus });
    p.ctx.yes = false;
    await p.ctx.submitAddStudent(student('1'));
    assert.deepEqual(p.asked, ['Bus 1 is full: 40 students for 40 seats. Add this student anyway?']);
    assert.equal(p.sent.length, 0);
    p.ctx.yes = true;
    await p.ctx.submitAddStudent(student('1'));
    assert.deepEqual(p.sent.map(s => s[2].bus_id), [1], 'only a warning');
    for (const bus of ['2', '3', '4', '']) await p.ctx.submitAddStudent(student(bus));
    assert.equal(p.asked.length, 2);
    assert.equal(p.sent.length, 5);
});

test('the import preview names the buses that get too full', () => {
    const p = page();
    p.run(cut('const IMPORT_ROWS_SHOWN', 'function sendImport'));
    const report = { total_rows: 2, ready_count: 2, errors: [] };
    assert.doesNotMatch(p.ctx.importReport(report, 'a.csv'), /seats/);
    const full = [{ bus_number: '<1>', capacity: 40, registered_count: 38, new_count: 5 }];
    assert.match(p.ctx.importReport({ ...report, full_buses: full }, 'a.csv'), /Bus &lt;1>: 43 students for 40 seats[\s\S]*You can still add the students/);
    const wrong = [{ row: 2, field: 'phone', reason: 'x' }];
    assert.doesNotMatch(p.ctx.importReport({ ...report, errors: wrong, full_buses: full }, 'a.csv'), /You can still add/);
});

test('the list marks a registration that was never finished', () => {
    const p = page();
    p.run(cut('function unfinishedNote', '/** Without an address'));
    assert.match(p.ctx.unfinishedNote({ registration_unfinished: true }), />Registration not finished</);
    assert.equal(p.ctx.unfinishedNote({ registration_unfinished: false }) + p.ctx.unfinishedNote({}), '');
    assert.match(cut('<table class="students-table', '</table>'), /\$\{unfinishedNote\(s\)\}/);
});

test('a password has at least 6 characters in both forms', () => {
    const add = HTML.slice(HTML.indexOf('id="addStudentModal"'), HTML.indexOf('id="importStudentsModal"'));
    assert.match(add.match(/<input type="password"[^>]*>/)[0], /minlength="6"[^>]*required/);
    assert.match(tag('id="editStudentPassword"'), /minlength="6"/);
});
