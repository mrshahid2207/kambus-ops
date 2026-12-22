// Phones show each table row as a card. CSS does the layout (kambus-theme.css,
// .kx-stack-table); this copies the column headings onto the cells as labels.
(function () {
    "use strict";
    function label(table) {
        const heads = table.tHead && table.tHead.rows[0] ? Array.from(table.tHead.rows[0].cells) : [];
        if (!heads.length) return;
        table.classList.add("kx-stack-table");
        for (const body of table.tBodies) for (const row of body.rows) {
            let lead = false;
            Array.from(row.cells).forEach((cell, i) => {
                if (cell.hasAttribute("data-l")) return;
                const text = heads[i] ? heads[i].textContent.trim() : "";
                cell.setAttribute("data-l", text);
                if (cell.colSpan > 1) return;
                if (!text && cell.querySelector('input[type="checkbox"]')) cell.classList.add("kx-pick");
                else if (!lead) { cell.classList.add("kx-lead"); lead = true; }
            });
        }
    }
    let queued = false;
    function run() {
        queued = false;
        document.querySelectorAll(".admin-section table").forEach(label);
    }
    new MutationObserver(function () {
        if (!queued) { queued = true; requestAnimationFrame(run); }
    }).observe(document.body, { childList: true, subtree: true });
    run();
})();
