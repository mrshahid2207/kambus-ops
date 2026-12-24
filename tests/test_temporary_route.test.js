// The office plans a temporary route; the driver sees it in every language.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const read = name => fs.readFileSync(path.join(__dirname, "../app/src/main/assets", name), "utf8");
const admin = read("admin.js");

test("the card lists who has not chosen, with escaped names", () => {
    const source = admin.slice(admin.indexOf("function routeChangeCard("), admin.indexOf("async function loadRouteChanges("));
    const escapeHtml = value => String(value ?? "").replace(/</g, "&lt;");
    const card = new Function("escapeHtml", `${source}; return routeChangeCard;`)(escapeHtml);
    const change = { id: 5, bus_number: "4", route_name: "Ring road", start_date: "2026-12-25", end_date: "2026-12-25", status: "active",
        students: 3, chosen: 1, waiting: [{ name: "<i>Asha", roll_number: "B1", phone: "99" }] };
    const html = card(change);
    assert.match(html, /1 still to choose/);
    assert.match(html, /&lt;i>Asha \(B1\)/);
    assert.match(html, /cancelRouteChange\(5\)/);
    assert.ok(!card({ ...change, status: "ended", waiting: [] }).includes("cancelRouteChange"));
});

test("buttons, form and driver note exist", () => {
    const html = read("admin.html");
    for (const name of ["openRouteChangeModal", "submitRouteChange"]) {
        assert.ok(html.includes(`KambusAdmin.${name}(`));
        assert.match(admin, new RegExp(`^        ${name},$`, "m"));
    }
    assert.match(read("driver.html"), /id="driverRouteChangeNote"/);
    assert.strictEqual(read("driver.js").match(/^\s+other_route: "/gm).length, 3);
});
