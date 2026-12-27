// "Did you mean ...?" and "Wrong answer?" under the assistant's answers.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const read = name => fs.readFileSync(path.join(__dirname, "..", "app/src/main/assets", name), "utf-8");

const scope = { window: {} };
vm.runInNewContext(read("assistant-choices.js"), scope);
const { html, wire, closeReplaced } = scope.window.KambusAiChoices;

test("an unsure answer gives choices, other answers can be reported", () => {
    const unsure = html({ intent: "unsure", choices: [{ skill: "bus_late", title: "<i>Late" }] });
    assert.ok(unsure.includes('data-skill="bus_late"') && unsure.includes("&lt;i&gt;Late") && !unsure.includes("Wrong"));
    assert.ok(html({ intent: "bus_status" }).includes("Wrong answer?"));
    assert.equal(html({ intent: "confirm" }) + html({ intent: "unknown" }), "");
});

test("a choice asks the same question with that meaning, a report sends it once", async () => {
    const asked = [], sent = [];
    scope.window.KambusAdmin = { askAi: (...what) => asked.push(what), apiRequest: async (...what) => { sent.push(what); return { message: "Thank you." }; } };
    let click;
    wire({ addEventListener: (_, run) => { click = run; } }, "bus 4 late?");
    const on = (selector, element) => ({ target: { closest: what => what === selector ? element : null } });
    await click(on(".aic-choice", { dataset: { skill: "bus_late" }, parentElement: { remove() {} } }));
    assert.deepEqual(asked, [["bus 4 late?", "bus_late"]]);
    const report = { disabled: false };
    await click(on(".aic-report", report));
    await click(on(".aic-report", report));
    assert.equal(sent.length, 1);
    assert.equal(sent[0][0], "/admin/ai/report");
    assert.equal(report.textContent, "Thank you.");
});

test("only the change that is still waiting keeps its buttons", () => {
    const card = token => ({ token, getAttribute() { return this.token; }, removeAttribute() { this.token = null; } });
    const old = card("a"), latest = card("b");
    closeReplaced([old, latest], {});
    assert.equal(old.token, "a");
    closeReplaced([old, latest], { waiting: "b" });
    assert.deepEqual([old.token, latest.token], [null, "b"]);
    assert.ok(old.textContent.startsWith("No longer waiting"));
    closeReplaced([latest], { waiting: null });
    assert.equal(latest.token, null);
});

test("the ops app has no training in it", () => {
    const page = read("admin.html");
    assert.ok(page.includes('src="assistant-choices.js"') && !page.includes("Teach"));
});

test("what was done is shown line by line, and a part that failed looks different", () => {
    const card = {};
    scope.window.KambusAiChoices.showOutcome(card, "Done.\n✓ <b>Bus 3</b>", "done");
    assert.equal(card.textContent, "Done.\n✓ <b>Bus 3</b>");  // as text, never as HTML
    assert.equal(card.className, "aic-outcome");
    scope.window.KambusAiChoices.showOutcome(card, "Only a part of it was done.", "partly");
    assert.ok(card.className.includes("aic-partly"));
    assert.match(read("admin.css"), /\.aic-outcome \{[^}]*white-space: pre-line/);
});
