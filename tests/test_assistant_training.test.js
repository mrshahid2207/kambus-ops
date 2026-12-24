// Teaching the assistant in the ops app.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const read = name => fs.readFileSync(path.join(__dirname, "..", "app/src/main/assets", name), "utf-8");

const scope = { window: {}, document: { getElementById: () => null } };
vm.runInNewContext(read("assistant-training.js"), scope);
const { listHtml, modelHtml, sentenceHtml, correctionHtml, wireCorrection } = scope.window.KambusTraining;
const skills = [{ skill: "bus_late", group: "Buses", title: "Is a bus late" }];
const model = { available: true, training: false, new: 2, right: 173, total: 184, problem: null };

test("sentences are escaped and names are shown as placeholders", () => {
    const html = sentenceHtml("<b> bus of [student] [n]");
    assert.ok(html.startsWith("&lt;b&gt;") && html.includes(">student<") && html.includes(">number<"));
    const list = listHtml({ skills, waiting: [{ id: 4, text: '"><img>', seen: 3 }], waiting_count: 1, taught: [{ id: 5, text: "x", title: "<i>" }] });
    assert.ok(!list.includes("<img>") && !list.includes("<i>") && list.includes("asked 3 times"));
    assert.match(list, /<option value="bus_late">Is a bus late/);
});

test("training is offered only when there is something new", () => {
    assert.ok(modelHtml(model).includes("94%") && !modelHtml(model).includes("disabled"));
    assert.ok(modelHtml({ ...model, new: 0 }).includes("disabled"));
    assert.ok(modelHtml({ ...model, training: true }).includes("Training…"));
    assert.ok(modelHtml({ ...model, problem: "Not used" }).includes("Not used"));
});

test("an unsure answer gives choices, yes and no give none", () => {
    const html = correctionHtml({ intent: "unsure", choices: [{ skill: "bus_late", title: "Is a bus late" }] });
    assert.ok(html.includes('data-ait-skill="bus_late"') && html.includes("Something else"));
    assert.ok(correctionHtml({ intent: "bus_status" }).includes("Not what I meant"));
    assert.equal(correctionHtml({ intent: "confirm" }), "");
});

test("tapping a choice asks the same question with that meaning", () => {
    const asked = [];
    scope.window.KambusAdmin = { askAi: (...what) => asked.push(what) };
    let click;
    wireCorrection({ addEventListener: (_, run) => { click = run; }, querySelectorAll: () => [] }, "bus 4 late?");
    click({ target: { closest: what => what === "[data-ait-skill]" ? { dataset: { aitSkill: "bus_late" } } : null } });
    assert.deepEqual(asked, [["bus 4 late?", "bus_late"]]);
});

test("the page loads the file and has the panel", () => {
    const html = read("admin.html");
    assert.ok(html.includes('src="assistant-training.js"') && html.includes('id="aiTrainingPanel"') && html.includes("KambusTraining.open()"));
});
