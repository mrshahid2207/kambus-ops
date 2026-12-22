/* College choice on the sign-in screen. It appears only when the server has more
   than one college; roll numbers and driver IDs repeat between colleges. */
(function () {
    "use strict";

    const LIST_KEY = "kambus_college_list";
    const CHOICE_KEY = "kambus_college_id";
    let colleges = [];

    function read(key) {
        try { return localStorage.getItem(key); } catch (_) { return null; }
    }

    function write(key, value) {
        try { localStorage.setItem(key, value); } catch (_) {}
    }

    function chosen() {
        if (colleges.length === 1) return colleges[0];
        const id = Number(read(CHOICE_KEY));
        return colleges.find(c => c.id === id) || null;
    }

    function show(list, onChange) {
        colleges = (Array.isArray(list) ? list : []).filter(c => c && Number.isInteger(c.id) && c.name);
        const row = document.getElementById("collegeRow");
        const select = document.getElementById("collegeSelect");
        if (row && select) {
            select.replaceChildren(new Option(select.dataset.placeholder || "Choose your college", ""),
                ...colleges.map(c => new Option(c.name, String(c.id))));
            select.value = String(chosen()?.id || "");
            row.hidden = colleges.length < 2;
        }
        const college = chosen();
        if (college) write("kambus_campus_type", college.campus_type || "college");
        onChange?.(college);
    }

    async function init(apiBase, onChange) {
        document.getElementById("collegeSelect")?.addEventListener("change", event => {
            write(CHOICE_KEY, event.target.value);
            show(colleges, onChange);
        });
        try { show(JSON.parse(read(LIST_KEY) || "[]"), onChange); } catch (_) {}
        try {
            const response = await fetch(`${apiBase}/auth/campuses`, { headers: { "Accept": "application/json" } });
            if (!response.ok) return;
            const list = await response.json();
            write(LIST_KEY, JSON.stringify(list));
            show(list, onChange);
        } catch (_) { /* offline: keep the last list */ }
    }

    window.KambusCollege = {
        init,
        chosen,
        /** True when the person still has to pick one. */
        missing: () => colleges.length > 1 && !chosen(),
        /** Add to a sign-in or sign-up request. */
        field: () => (chosen() ? { campus_id: chosen().id } : {}),
        focus: () => document.getElementById("collegeSelect")?.focus(),
        setPlaceholder(text) {
            const select = document.getElementById("collegeSelect");
            if (!select) return;
            select.dataset.placeholder = text;
            if (select.options[0]) select.options[0].textContent = text;
        }
    };
})();
