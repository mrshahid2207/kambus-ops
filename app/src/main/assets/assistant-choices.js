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

    window.KambusAiChoices = { html, wire };
})();
