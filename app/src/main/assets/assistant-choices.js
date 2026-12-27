// Under an answer of the assistant: "Did you mean ...?" buttons and "Wrong answer".
// The assistant itself is trained by the KAMBUS team, for every college at once.
(function () {
    const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g,
        c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

    function html(answer) {
        if (["confirm", "cancel", "greeting", "thanks"].includes(answer.intent)) return "";
        const choices = (answer.choices || []).map(choice =>
            `<button type="button" class="aic-choice" data-skill="${escapeHtml(choice.skill)}">${escapeHtml(choice.title)}</button>`).join("");
        if (choices) return `<div class="aic-choices">${choices}</div>`;
        // What was not understood reaches the KAMBUS team by itself.
        return answer.intent === "unknown" ? "" : `<button type="button" class="aic-report">Wrong answer?</button>`;
    }

    function wire(card, question) {
        card.addEventListener("click", async event => {
            const choice = event.target.closest?.(".aic-choice");
            if (choice) {
                choice.parentElement.remove();
                return window.KambusAdmin.askAi(question, choice.dataset.skill);
            }
            const report = event.target.closest?.(".aic-report");
            if (!report || report.disabled) return;
            report.disabled = true;
            try {
                const answer = await window.KambusAdmin.apiRequest("/admin/ai/report", { method: "POST", body: JSON.stringify({ question }) });
                report.textContent = answer.message;
            } catch (error) {
                report.disabled = false;
                report.textContent = "Not sent. Try again";
            }
        });
    }

    // The server keeps one change waiting for a "yes". Cards of older changes lose their buttons.
    function closeReplaced(cards, answer) {
        if (!("waiting" in answer)) return;  // an older server
        for (const card of cards) {
            if (card.getAttribute("data-ai-pending") === answer.waiting) continue;
            card.removeAttribute("data-ai-pending");
            card.className = "mt-2 p-2 rounded-lg bg-slate-100 text-slate-500 text-[11px] italic";
            card.textContent = "No longer waiting. Nothing was changed.";
        }
    }

    // Where the question stood: what was done, one change a line. "partly" when one of them failed.
    function showOutcome(card, text, outcome) {
        card.className = outcome === "partly" ? "aic-outcome aic-partly" : "aic-outcome";
        card.textContent = text;
    }

    window.KambusAiChoices = { html, wire, closeReplaced, showOutcome };
})();
