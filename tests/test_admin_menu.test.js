// Seven menu items hold every page as tabs; Home lists what waits, and the first steps of a new college.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = f => fs.readFileSync(path.join(__dirname, '..', 'app/src/main/assets', f), 'utf8');
const HTML = read('admin.html'), ADMIN = read('admin.js');
const cut = (from, to) => { const a = ADMIN.indexOf(from), b = ADMIN.indexOf(to, a); assert.ok(a > 0 && b > a, from); return ADMIN.slice(a, b); };

const rows = Object.fromEntries(HTML.split('<nav class="page-tabs').slice(1).map(part => {
    const nav = part.slice(0, part.indexOf('</nav>'));
    return [/data-group="(\w+)"/.exec(nav)[1], [...nav.matchAll(/data-section="([\w-]+)"/g)].map(m => m[1])];
}));

test('seven items, one more for the KAMBUS team, and five on a phone', () => {
    const items = [...HTML.matchAll(/data-group="(\w+)" onclick="window\.KambusAdmin\.openGroup\('(\w+)'\)" class="admin-nav-btn/g)];
    assert.deepEqual(items.map(m => m[1]), ['home', 'live', 'messages', 'alerts', 'students', 'buses', 'settings', 'team']);
    assert.ok(items.every(m => m[1] === m[2]));
    assert.match(HTML, /id="superAdminNavGroup" data-group="team"[^>]*admin-nav-btn hidden/);
    const phone = [...HTML.matchAll(/openGroup\('(\w+)'\)" data-group="(\w+)" class="admin-tab/g)].map(m => m[2]);
    assert.deepEqual(phone, ['home', 'live', 'messages', 'alerts', 'students']);
    assert.deepEqual(Object.keys(rows), items.map(m => m[1]));
});

test('no page was lost: each stands in one item, search at the top on every screen', () => {
    const pages = [...HTML.matchAll(/<section id="section-([\w-]+)"/g)].map(m => m[1]).filter(p => p !== 'search').sort();
    assert.deepEqual([...new Set(Object.values(rows).flat())].sort(), pages);
    const search = /<button[^>]*showSection\('search'\)"[^>]*>/.exec(HTML)[0];
    assert.doesNotMatch(search, /class="hidden/);
});

const LISTS = {
    '/admin/sos-alerts?status=active': [{}],
    '/admin/alerts': { alerts: [{ type: 'emergency_sos', is_read: false }, { type: 'emergency_sos', is_read: true },
        { type: 'bus_breakdown', bus_id: 4, incident_id: 1, breakdown_status: 'under_repair' }, { type: 'bus_breakdown', bus_id: 4, incident_id: 2, breakdown_status: 'under_repair' },
        { type: 'bus_breakdown', bus_id: 5, incident_id: 3, breakdown_status: 'resolved' }] },
    '/admin/complaints': { complaints: [{ complaint_id: 9 }, { complaint_id: 7 }] },
    '/admin/temporary-stop-requests': [{ status: 'pending_admin_approval' }, { status: 'pending_admin_approval', request_type: 'permanent' }, { status: 'active' }],
    '/admin/permanent-stop-requests': [{ status: 'pending_admin_approval' }, { status: 'approved' }],
    '/admin/messages': { messages: [{ status: 'unread' }, { status: 'read' }] },
    '/admin/group-requests': { group_requests: [{ kind: 'request', status: 'expired' }, { kind: 'complaint', status: 'open' }, { kind: 'complaint', status: 'accepted' }] },
    '/admin/fee-plans': [],
};

function home({ lists = LISTS, plan = true, store = {} } = {}) {
    const el = () => ({ dataset: {}, innerHTML: '', value: '', classList: { set: new Set(), toggle(c, on) { on ? this.set.add(c) : this.set.delete(c); } } });
    const els = { attentionCard: el(), setupCard: el(), tempStopFilterStatus: el(), messageFilterStatus: el() }, asked = [], opened = [], counts = {};
    const ctx = vm.createContext({
        document: { visibilityState: 'visible', getElementById: id => els[id], querySelectorAll: q => {
            const e = el(); return [new Proxy(e, { set(t, k, v) { if (k === 'textContent') counts[/"(.+)"/.exec(q)[1]] = v; t[k] = v; return true; } })];
        } },
        localStorage: { getItem: k => store[k] ?? null, setItem: (k, v) => { store[k] = v; } },
        getToken: () => 't', getJwtPayload: () => ({ sub: '5', campus_id: 2 }), getSelectedCampusId: () => null, isPlatformSuperAdmin: () => false, isSuperAdmin: () => false,
        hasAdminEntitlement: () => plan, entitlementsAsked: true, cacheEpoch: 0, PRELOAD_AT_ONCE: 3, activeSection: 'dashboard',
        fetchAndCache: url => { asked.push(url); return { promise: lists[url] ? Promise.resolve(lists[url]) : Promise.reject(new Error('x')) }; },
        showSection: page => { ctx.applyAttentionFilter(page); opened.push(page); }, showFeeTab: tab => opened.push(tab),
    });
    vm.runInContext(cut('const ATTENTION_EVERY_MS', 'function renderDashboardData(data)'), ctx);
    return { ctx, els, asked, opened, counts, store };
}
const lines = html => [...html.matchAll(/todo-num">(\d+)<\/span><span class="todo-name">([^<]+)</g)].map(m => `${m[1]} ${m[2]}`);

test('Home counts what waits, and the menu shows the same numbers', async () => {
    const { ctx, els, counts, asked } = home();
    await ctx.loadAttention();
    assert.deepEqual(lines(els.attentionCard.innerHTML), ['1 student SOS', '1 driver SOS', '1 bus broken down', '1 stop change for a few days to approve',
        '1 permanent stop change to approve', '1 unread message', '1 group request to answer', '2 new complaints', '1 group complaint to answer']);
    assert.deepEqual([counts.alerts, counts.stops, counts.messages], ['3', '2', '7']);
    await ctx.loadAttention();
    assert.equal(asked.length, 8, 'asked again within a minute without any change');
    ctx.cacheEpoch = 1;
    await ctx.loadAttention();
    assert.equal(asked.length, 16, 'an edit counts at once');
});

test('nothing waits: All done, but never when part of it could not be checked', async () => {
    const none = Object.fromEntries(Object.keys(LISTS).map(k => [k, []]));
    const quiet = home({ lists: none });
    await quiet.ctx.loadAttention();
    assert.match(quiet.els.attentionCard.innerHTML, /All done/);
    const offline = home({ lists: { ...none, '/admin/messages': null } });
    await offline.ctx.loadAttention();
    assert.doesNotMatch(offline.els.attentionCard.innerHTML, /All done/);
    assert.match(offline.els.attentionCard.innerHTML, /could not be checked.*Try again/s);
});

test('what the plan leaves out is not asked for', async () => {
    const { ctx, asked } = home({ plan: false });
    await ctx.loadAttention();
    assert.deepEqual(asked.filter(u => /stop-requests|messages|group/.test(u)), []);
});

test('a complaint is new until the list was opened', async () => {
    const { ctx, els } = home();
    ctx.markComplaintsSeen([{ complaint_id: 7 }]);
    await ctx.loadAttention();
    assert.ok(lines(els.attentionCard.innerHTML).includes('1 new complaint'));
    ctx.markComplaintsSeen(LISTS['/admin/complaints'].complaints);
    await ctx.loadAttention();
    assert.ok(!lines(els.attentionCard.innerHTML).some(l => /new complaint/.test(l)));
});

test('a tapped line shows only what waits; the next visit shows everything', () => {
    const { ctx, els, opened } = home();
    ctx.openAttention('messages');
    assert.equal(els.messageFilterStatus.value, 'unread');
    ctx.showSection('messages');
    assert.equal(els.messageFilterStatus.value, '');
    els.messageFilterStatus.value = 'read';
    ctx.showSection('messages');
    assert.equal(els.messageFilterStatus.value, 'read', 'the admin\'s own choice stays');
    ctx.openAttention('tempStops');
    assert.equal(els.tempStopFilterStatus.value, 'pending_admin_approval');
    assert.equal(opened.at(-1), 'temp-stop-logs');
});

test('the first steps of a new college go away when done, or when hidden', async () => {
    const { ctx, els, opened, store } = home();
    const totals = { total_routes: 1, total_stops: 0, total_drivers: 0, total_buses: 0, total_students: 0 };
    vm.runInContext(`setupTotals = ${JSON.stringify(totals)}; renderSetup()`, ctx);
    assert.equal(els.setupCard.innerHTML, '', 'waits for all answers');
    await ctx.loadAttention();
    assert.match(els.setupCard.innerHTML, /1 of 6 done/);
    assert.match(els.setupCard.innerHTML, /<b>Add its stops<\/b>/);
    assert.doesNotMatch(els.setupCard.innerHTML, /Add a route/, 'only what is left');
    ctx.openSetupStep('fees');
    assert.deepEqual(opened, ['fees', 'plans']);
    vm.runInContext('setupTotals = { total_routes: 1, total_stops: 2, total_drivers: 1, total_buses: 1, total_students: 3 }; setupFeePlans = 1; renderSetup()', ctx);
    assert.equal(els.setupCard.innerHTML, '');
    assert.equal(store.kambus_setup_done_2, '1');
    const other = home();
    vm.runInContext(`setupTotals = ${JSON.stringify(totals)}; setupFeePlans = 0; hideSetup()`, other.ctx);
    assert.equal(other.els.setupCard.innerHTML, '');
});

test('a menu item opens its first page that the plan includes', () => {
    const tab = (section, gated, hidden) => ({ dataset: { section }, classList: { contains: () => hidden }, querySelector: () => gated || null });
    const opened = [];
    const ctx = vm.createContext({ showSection: s => opened.push(s), document: { querySelectorAll: () => ctx.tabs } });
    vm.runInContext(cut('function openGroup', 'function showSection'), ctx);
    for (const tabs of [[tab('messages', true), tab('temp-stop-logs', true), tab('complaints')], [tab('a', false, true), tab('b')], [tab('only', true)]]) {
        ctx.tabs = tabs;
        ctx.openGroup('x');
    }
    assert.deepEqual(opened, ['complaints', 'b', 'only']);
});
