// A replacement bus or stop change that moves a student on a running trip
// must refresh the driver's stop list at once, not after the 60 s poll.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const driverJs = fs.readFileSync(path.join(__dirname, '..', 'app/src/main/assets/driver.js'), 'utf8');

test('bus_roster_changed reloads the driver bus and stop list', () => {
    const start = driverJs.indexOf('driverSocket.onmessage');
    assert.ok(start > 0);
    const handler = driverJs.slice(start, driverJs.indexOf('route_rerouted', start));
    assert.match(handler, /data\.type === "bus_roster_changed"/);
    const branch = handler.slice(handler.indexOf('bus_roster_changed'));
    assert.match(branch, /loadDriverRouteStops\(\)/);
    assert.match(branch, /loadDriverBus\(\)/);
});
