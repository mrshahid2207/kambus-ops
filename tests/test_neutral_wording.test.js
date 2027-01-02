// KAMBUS serves many colleges: no page carries the places of one, and it is a Transport Operating System.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ASSETS = path.join(__dirname, '..', 'app/src/main/assets');
const read = f => fs.readFileSync(path.join(ASSETS, f), 'utf8');

test('no page names one college\'s places, or calls KAMBUS bus tracking', () => {
    for (const f of fs.readdirSync(ASSETS).filter(f => /\.(html|js)$/.test(f)))
        assert.doesNotMatch(read(f), /hanamkonda|kazipet|subedari|dps-|bus tracking|live gps tracking/i, f);
});

test('the Stop Change announcement names the stops the admin typed', () => {
    const ADMIN = read('admin.js'), els = {
        announcementTemplateSelect: { value: 'TEMPLATE_G' }, announcementTitle: {}, announcementMessage: {},
        annFieldOldStop: { value: ' Temple $& Gate ' }, annFieldNewStop: { value: '' } };
    const ctx = vm.createContext({ document: { getElementById: id => els[id] || null } });
    vm.runInContext(ADMIN.slice(ADMIN.indexOf('const ANNOUNCEMENT_TEMPLATES'), ADMIN.indexOf('let composerReady')) +
        ADMIN.slice(ADMIN.indexOf('function previewAnnouncementText'), ADMIN.indexOf('async function calculateAffectedStudents')), ctx);
    vm.runInContext('previewAnnouncementText()', ctx);
    assert.match(els.announcementMessage.value, /Temple \$& Gate crew.*boarding at \[new stop\]/);
    els.annFieldNewStop.value = 'Clock Tower';
    vm.runInContext('previewAnnouncementText()', ctx);
    assert.match(els.announcementMessage.value, /boarding at Clock Tower\./);
});
