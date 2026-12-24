// Teaching the assistant: sentences it did not understand get a meaning, and
// training makes it understand similar ones. Lives inside the assistant drawer.
(function () {
    const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g,
        c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    const NAMES = { student: "student", driver: "driver", person: "name", place: "place", n: "number" };

    // "[student]" stands where a name was; names are never stored.
    const sentenceHtml = text => escapeHtml(text).replace(/\[(student|driver|person|place|n)\]/g,
        (_, kind) => `<span class="ait-name">${NAMES[kind]}</span>`);

    function skillSelect(skills, label, chosen = "") {
        const groups = {};
        (skills || []).forEach(skill => (groups[skill.group] = groups[skill.group] || []).push(skill));
        return `<select class="ait-select" aria-label="${escapeHtml(label)}"><option value="">What does it mean?</option>${
            Object.entries(groups).map(([group, list]) => `<optgroup label="${escapeHtml(group)}">${list.map(skill =>
                `<option value="${escapeHtml(skill.skill)}"${skill.skill === chosen ? " selected" : ""}>${escapeHtml(skill.title)}</option>`).join("")}</optgroup>`).join("")}</select>`;
    }

    function modelHtml(model) {
        if (!model.available) return `<p class="ait-note is-bad">Training is not available on this server. What you teach still works for the same sentence.</p>`;
        const percent = model.total ? Math.round(100 * model.right / model.total) : 0;
        const news = model.new ? `${model.new} new ${model.new === 1 ? "sentence" : "sentences"} to learn from` : "Nothing new to learn";
        return `<div class="ait-score"><div><b>${percent}%</b><span>of ${Number(model.total)} test sentences understood</span></div>
                <button type="button" class="ait-main" data-ait="train"${model.training || !model.new ? " disabled" : ""}>${model.training ? "Training…" : "Train now"}</button></div>
            <p class="ait-note">${model.training ? "This takes up to a few minutes. You can keep using the assistant." : news}</p>
            ${model.problem && !model.training ? `<p class="ait-note is-bad">${escapeHtml(model.problem)}</p>` : ""}`;
    }

    function listHtml(data) {
        const waiting = data.waiting.map(row => `<form class="ait-row" data-text="${escapeHtml(row.text)}" data-id="${Number(row.id)}">
            <p>${sentenceHtml(row.text)}${row.seen > 1 ? ` <small>asked ${Number(row.seen)} times</small>` : ""}</p>
            ${skillSelect(data.skills, "Meaning")}
            <div class="ait-acts"><button type="submit" class="ait-main">Save</button><button type="button" data-ait="forget" data-id="${Number(row.id)}">Ignore</button></div></form>`).join("");
        const taught = data.taught.map(row => `<div class="ait-row"><p>${sentenceHtml(row.text)} <small>${escapeHtml(row.title)}</small></p>
            <div class="ait-acts"><button type="button" data-ait="forget" data-id="${Number(row.id)}">Remove</button></div></div>`).join("");
        return `<h4>Not understood${data.waiting_count ? ` (${Number(data.waiting_count)})` : ""}</h4>${waiting || `<p class="ait-note">Nothing here. Sentences the assistant does not understand appear here.</p>`}
            <details><summary>Taught by you (${data.taught.length})</summary>${taught || `<p class="ait-note">Nothing yet.</p>`}</details>`;
    }

    const part = id => document.getElementById(id);
    const api = (path, options) => window.KambusAdmin.apiRequest(`/admin/ai/training${path}`, options);
    let data = null;
    let timer = null;

    async function load() {
        clearTimeout(timer);
        const wasTraining = data?.model.training;
        data = await api("");
        const panel = part("aiTrainingPanel");
        if (!panel || panel.classList.contains("hidden")) return data;
        part("aitModel").innerHTML = modelHtml(data.model);
        const select = part("aitNew").querySelector("select");
        if (!select) part("aitNewSkill").innerHTML = skillSelect(data.skills, "Meaning");
        // A meaning somebody is choosing right now must not vanish.
        if (![...panel.querySelectorAll("#aitList select")].some(one => one.value)) part("aitList").innerHTML = listHtml(data);
        if (wasTraining && !data.model.training && !data.model.problem) say("Training is done.");
        if (data.model.training) timer = setTimeout(() => load().catch(() => {}), 3000);
        return data;
    }

    function say(message, bad = false) {
        const line = part("aitMessage");
        line.textContent = message;
        line.classList.toggle("is-bad", bad);
    }

    async function change(button, work) {
        if (button.disabled) return false;
        button.disabled = true;
        try {
            const saved = await work();
            await load();
            say(saved.message);
            return true;
        } catch (error) {
            say(error.message || "That did not work. Please try again.", true);
            return false;
        } finally {
            button.disabled = false;
        }
    }

    const teach = (text, skill) => api("", { method: "POST", body: JSON.stringify({ text, skill }) });

    function wire(panel) {
        panel.dataset.wired = "1";
        panel.addEventListener("submit", async event => {
            event.preventDefault();
            const form = event.target;
            const select = form.querySelector("select");
            const text = form.id === "aitNew" ? part("aitText").value.trim() : form.dataset.text;
            const skill = select?.value;
            if (!text) return say("Please write a sentence.", true);
            if (!skill) return say("Please choose what it means.", true);
            const button = form.querySelector("button[type=submit]");
            await change(button, async () => {
                const saved = await teach(text, skill);
                select.value = "";
                if (form.id === "aitNew") part("aitText").value = "";
                else form.remove();
                return saved;
            });
        });
        panel.addEventListener("click", event => {
            const button = event.target.closest?.("[data-ait]");
            if (!button) return;
            if (button.dataset.ait === "close") return close();
            if (button.dataset.ait === "train") return change(button, () => api("/run", { method: "POST" }));
            if (button.dataset.ait === "forget") return change(button, async () => {
                const saved = await api(`/${Number(button.dataset.id)}`, { method: "DELETE" });
                button.closest(".ait-row").remove();
                return saved;
            });
        });
    }

    async function open() {
        const panel = part("aiTrainingPanel");
        if (!panel.dataset.wired) wire(panel);
        panel.classList.remove("hidden");
        say("");
        try {
            await load();
        } catch (error) {
            say(error.message || "Could not load. Please try again.", true);
        }
    }

    function close() {
        clearTimeout(timer);
        part("aiTrainingPanel")?.classList.add("hidden");
    }

    // Under an answer: "Did you mean ...?" buttons, or "Not what I meant".
    function correctionHtml(answer) {
        const choices = (answer.choices || []).map(choice =>
            `<button type="button" class="ait-choice" data-ait-skill="${escapeHtml(choice.skill)}">${escapeHtml(choice.title)}</button>`).join("");
        if (answer.intent === "confirm" || answer.intent === "cancel") return "";
        const label = choices ? "Something else" : answer.intent === "unknown" ? "Teach me what you meant" : "Not what I meant";
        return `${choices ? `<div class="ait-choices">${choices}</div>` : ""}<div class="ait-fix"><button type="button" class="ait-link" data-ait-fix="1">${label}</button></div>`;
    }

    function wireCorrection(card, question) {
        card.addEventListener("click", async event => {
            const choice = event.target.closest?.("[data-ait-skill]");
            if (choice) return again(card, question, choice.dataset.aitSkill);
            const fix = event.target.closest?.("[data-ait-fix]");
            if (!fix || fix.disabled) return;
            fix.disabled = true;
            try {
                const skills = (data || await api("")).skills;
                const box = card.querySelector(".ait-fix");
                box.innerHTML = skillSelect(skills, "What did you mean?");
                box.querySelector("select").addEventListener("change", changed => {
                    if (changed.target.value) again(card, question, changed.target.value);
                });
            } catch (error) {
                fix.disabled = false;
                fix.textContent = "Could not load. Try again";
            }
        });
    }

    function again(card, question, skill) {
        card.querySelectorAll(".ait-choices, .ait-fix").forEach(one => one.remove());
        window.KambusAdmin.askAi(question, skill);
    }

    window.KambusTraining = { open, close, load, correctionHtml, wireCorrection, listHtml, modelHtml, sentenceHtml };
})();
