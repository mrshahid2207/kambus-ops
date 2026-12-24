// The office answers a group request once, for all students behind it.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const admin = fs.readFileSync(path.join(__dirname, "../app/src/main/assets/admin.js"), "utf8");
const part = (from, to) => admin.slice(admin.indexOf(from), admin.indexOf(to));
const escapeHtml = value => String(value ?? "").replace(/</g, "&lt;");

test("the card shows who asks, escaped, and buttons only while waiting", () => {
    const card = new Function("escapeHtml", "parseServerTime", `${part("function groupRequestCard(", "// Requests stand in Messages")}; return groupRequestCard;`)(escapeHtml, v => new Date(v));
    const request = { id: 7, message: "<b>Start at 5", author_name: "Asha", status: "open", students: [{ name: "<i>Asha", roll_number: "B1" }, { name: "Ravi", roll_number: "B2" }] };
    const html = card(request);
    assert.ok(html.includes("2 students") && html.includes("&lt;b>Start") && html.includes("&lt;i>Asha (B1)"));
    assert.match(html, /answerGroupRequest\(7, true, this\)/);
    assert.ok(card({ ...request, status: "expired" }).includes("answerGroupRequest"));
    assert.ok(card({ ...request, kind: "complaint", about: "Bus 4" }).includes("Action taken</button>"));
    assert.ok(!card({ ...request, status: "accepted" }).includes("answerGroupRequest"));
});

test("declining needs a reason before anything is sent", async () => {
    const calls = [], toasts = [], field = { value: " ", focus() {} };
    const run = new Function("document", "apiRequest", "showToast", "loadGroupRequests",
        `${part("async function answerGroupRequest(", "async function loadMessages(")}; return answerGroupRequest;`)(
        { getElementById: () => field }, async (...args) => { calls.push(args); return { message: "ok" }; }, (...args) => toasts.push(args), () => {});
    await run(7, false, {});
    assert.strictEqual(calls.length, 0);
    await run(7, true, {});
    assert.deepStrictEqual(JSON.parse(calls[0][1].body), { accepted: true, reply: null });
});
