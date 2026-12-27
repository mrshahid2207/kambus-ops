// The KAMBUS team switches the smart assistant on for one college, with a monthly budget.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const js = fs.readFileSync(path.join(__dirname, "..", "app/src/main/assets/admin.js"), "utf-8");

async function open(college, problem = null, company = "Google") {
    const start = js.indexOf("    async function openCollegeAi(");
    const code = js.slice(start, js.indexOf("\n    }\n", start) + 7);
    const calls = [], toasts = [];
    const scope = {
        apiRequest: async (url, options) => {
            calls.push([url, options]);
            return options ? { name: "KITSW", budget: 300, enabled: options.body.enabled } : { problem, company, colleges: [{ campus_id: 1, name: "KITSW", used: 12.5, budget: 450, requests: 4, buses: 3, rupees_per_bus: 150, ...college }] };
        },
        openQuickForm: form => { scope.form = form; }, showToast: (...what) => toasts.push(what), rupees: n => `₹${n}`,
    };
    vm.runInNewContext(`${code}\nthis.run = openCollegeAi;`, scope);
    await scope.run(1);
    return { form: scope.form, calls, toasts };
}
const field = (form, name) => form.fields.find(one => one.name === name);

test("switching on asks whether the college agreed", async () => {
    const { form, calls, toasts } = await open({ enabled: false });
    assert.equal(field(form, "enabled").value, "off");
    assert.ok(field(form, "enabled").hint.includes("₹12.5 of ₹450"));
    assert.equal(field(form, "enabled").label, "Smart assistant (Google)");
    // Both companies are named while KAMBUS uses Google, because it plans to change later.
    assert.match(field(form, "college_agreed").hint, /sent to Google.*Anthropic/);
    await form.onSubmit({ enabled: "on", rupees_per_bus: "100", college_agreed: "yes" });
    assert.equal(calls[1][0], "/super-admin/campuses/1/ai-assistant");
    assert.deepEqual({ ...calls[1][1].body }, { enabled: true, rupees_per_bus: 100, college_agreed: true });
    assert.equal(toasts[0][1], "Smart assistant on");
    await form.onSubmit({ enabled: "on", rupees_per_bus: "100", college_agreed: null });
    assert.equal(calls[2][1].body.college_agreed, false);  // the server refuses this
});

test("it says what is missing on the server, and does not ask for consent again", async () => {
    const { form } = await open({ enabled: true }, "GEMINI_API_KEY is not set on the server.");
    assert.ok(field(form, "enabled").hint.includes("GEMINI_API_KEY"));
    assert.equal(field(form, "college_agreed"), undefined);
});

test("after the change to Claude only its maker is named", async () => {
    const { form } = await open({ enabled: false }, null, "Anthropic");
    assert.match(field(form, "college_agreed").hint, /sent to Anthropic, whose AI answers\.$/);
});
