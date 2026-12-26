(function () {

    const API_BASE = "https://kambus-backend.onrender.com";
    let open = false;

    const escape = value =>
        String(value ?? "").replace(/[&<>"']/g, c =>
            ({
                "&": "&amp;",
                "<": "&lt;",
                ">": "&gt;",
                '"': "&quot;",
                "'": "&#39;"
            })[c]
        );

    function timeAgo(value) {
        const then = new Date(value).getTime();
        if (!Number.isFinite(then)) return "";
        const seconds = Math.max(0, Math.round((Date.now() - then) / 1000));
        if (seconds < 45) return "Just now";
        if (seconds < 3600) return Math.round(seconds / 60) + " min ago";
        if (seconds < 86400) return Math.round(seconds / 3600) + " h ago";
        if (seconds < 604800) return Math.round(seconds / 86400) + " d ago";
        return new Date(then).toLocaleDateString();
    }

    async function request(path, options = {}) {

        const token = window.KambusAuth.getToken();

        if (!token) {
            throw Error("Session expired. Please login again.");
        }

        const response = await fetch(API_BASE + path, {
            ...options,
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${token}`,
                ...(options.headers || {})
            }
        });

        const data = await response.json();

        if (!response.ok) {
            throw Error(
                data.detail || "Notifications are unavailable."
            );
        }

        return data;
    }


    function mount() {

        if (document.getElementById("kambusNotificationCenter")) {
            return;
        }

        const shell = document.createElement("div");

        shell.id = "kambusNotificationCenter";

        shell.innerHTML = `
            <section id="kambusNotificationPanel" hidden>

                <header>
                    <strong>Notifications</strong>

                    <div style="display:flex;align-items:center;gap:8px;">
                        <button id="kambusReadAll" type="button">
                            Mark all read
                        </button>
                        <button id="kambusNotifClose" type="button" aria-label="Close notifications" style="background:#EEF2F2;border:none;width:36px;height:36px;border-radius:50%;display:flex;align-items:center;justify-content:center;cursor:pointer;color:#173541;"><svg class="w-4 h-4 shrink-0" aria-hidden="true"><use href="icons.svg#icon-xmark"/></svg></button>
                    </div>
                </header>

                <div id="kambusNotificationList" aria-busy="true">
                    <div class="kambus-skeleton-row"><i></i><i></i></div>
                    <div class="kambus-skeleton-row"><i></i><i></i></div>
                    <div class="kambus-skeleton-row"><i></i><i></i></div>
                </div>

            </section>
        `;

        document.body.appendChild(shell);


        // TOP BELL FROM STUDENT DASHBOARD
        const topBell =
            document.getElementById("notificationBell");

        const panel =
            document.getElementById(
                "kambusNotificationPanel"
            );


        if (topBell && panel) {
            topBell.addEventListener("click", async () => {
                try {
                    window.AndroidTTS?.requestNotificationPermission?.();
                } catch (e) {}
                open = !open;
                panel.hidden = !open;
                if (open) {
                    // Sit just under the bell, whatever the header height
                    const bellBottom = topBell.getBoundingClientRect?.().bottom;
                    if (bellBottom > 0) {
                        const top = Math.round(bellBottom + 16);
                        panel.style.top = `${top}px`;
                        panel.style.maxHeight = `min(560px, calc(100vh - ${top + 16}px))`;
                    }
                    await refresh();
                }
            });
        }

        // Close button (X)
        const closeBtn = document.getElementById("kambusNotifClose");
        if (closeBtn && panel) {
            closeBtn.addEventListener("click", () => {
                open = false;
                panel.hidden = true;
            });
        }

        // Click-outside-to-close
        document.addEventListener("click", (e) => {
            if (!open) return;
            const panelEl = document.getElementById("kambusNotificationPanel");
            const bellEl = document.getElementById("notificationBell");
            if (panelEl && !panelEl.contains(e.target) && bellEl && !bellEl.contains(e.target)) {
                open = false;
                panelEl.hidden = true;
            }
        }, true);

        const readAll = document.getElementById("kambusReadAll");
        if (readAll) {
            readAll.addEventListener("click", async () => {
                try {
                    await request(
                        "/notifications/read-all",
                        { method: "PATCH" }
                    );
                    await refresh();
                } catch (error) {}
            });
        }

    }


    async function refresh() {

        try {

            const data =
                await request(
                    "/notifications?limit=30"
                );


            // USE EXISTING TOP BADGE (RED DOT)
            const badge =
                document.getElementById(
                    "notificationBadge"
                );

            if (badge) {
                const hasUnread = Boolean(data && data.unread_count && data.unread_count > 0);
                badge.hidden = !hasUnread;
                if (hasUnread) {
                    badge.classList.remove("hidden");
                } else {
                    badge.classList.add("hidden");
                }
                badge.textContent = "";
            }


            const list =
                document.getElementById(
                    "kambusNotificationList"
                );


            if (!list) {
                return;
            }


            list.removeAttribute("aria-busy");

            if (data.notifications.length) {

                list.innerHTML =
                    data.notifications
                        .map(n => {
                            const isPoll = n.type === "driver_complaint_poll";
                            const p = n.payload || {};
                            const driverSuffix = p.driver_name ? ` • Driver: ${escape(p.driver_name)}` : "";
                            const busSuffix = (p.bus || p.bus_number) ? ` • Bus ${escape(p.bus || p.bus_number)}` : "";
                            const fallbackText = "Driver complaint, tap to review";
                            const text = String(n.message || (isPoll ? fallbackText : "")).replace(/^(\w*\d\w*) has /, "Bus $1 has ");
                            return `
                            <button
                                class="kambus-notification-item ${
                                    n.is_read ? "" : "is-unread"
                                }"
                                data-id="${n.id}"
                                data-type="${escape(n.type || "")}"
                                data-payload="${escape(JSON.stringify(n.payload || {}))}"
                            >

                                <strong>
                                    ${escape(n.title || (isPoll ? "Driver Complaint Verification" : "Notification"))}
                                </strong>

                                <span>
                                    ${escape(text)}${driverSuffix}${busSuffix}
                                </span>

                                <small>
                                    ${timeAgo(n.created_at)}
                                </small>

                            </button>
                            `;
                        })
                        .join("");

            } else {

                list.innerHTML =
                    '<div class="kambus-notification-empty"><div class="kambus-notification-empty__icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9a6 6 0 0 1 12 0c0 6 2.5 7.5 2.5 7.5h-17S6 15 6 9z"/><path d="M10 20a2 2 0 0 0 4 0"/></svg></div><strong>You\'re all caught up</strong><span>New alerts will appear here.</span></div>';

            }


            list
                .querySelectorAll("[data-id]")
                .forEach(item => {

                    item.addEventListener(
                        "click",
                        async () => {

                            try {

                                const markedRead = request(
                                    `/notifications/${item.dataset.id}/read`,
                                    {
                                        method: "PATCH"
                                    }
                                ).catch(() => {});  // the screen opens all the same

                                // For driver complaint polls, open the Yes/No widget
                                // instead of just marking read and disappearing.
                                if (item.dataset.type === "driver_complaint_poll") {
                                    try {
                                        const payload = JSON.parse(
                                            item.dataset.payload || "{}"
                                        );
                                        if (typeof window.showDriverComplaintAlert === "function") {
                                            window.showDriverComplaintAlert({
                                                ...payload,
                                                notificationId: Number(item.dataset.id),
                                                complaintId: payload.complaint_id || payload.verification_id,
                                                message: item.querySelector("span")?.textContent?.trim() || null,
                                                force: true
                                            });
                                        }
                                    } catch (_) {}
                                    // Close the notification panel after triggering the poll
                                    const panel = document.getElementById("kambusNotificationPanel");
                                    if (panel) panel.hidden = true;
                                    open = false;
                                    return;
                                }

                                if (await openScreen(item.dataset.type, JSON.parse(item.dataset.payload || "{}"))) {
                                    open = false;
                                    const panel = document.getElementById("kambusNotificationPanel");
                                    if (panel) panel.hidden = true;
                                }

                                await markedRead;
                                await refresh();

                            } catch (error) {}

                        }
                    );

                });



        } catch (error) {

            const list =
                document.getElementById(
                    "kambusNotificationList"
                );

            if (list) {
                list.removeAttribute("aria-busy");
                const note = document.createElement("p");
                note.className = "kambus-notification-empty";
                note.textContent = error.message;
                list.replaceChildren(note);
            }

        }

    }


    /** Each page says in kambusOpenNotification which screen belongs to a type. */
    async function openScreen(type, payload) {
        try {
            return Boolean(await window.kambusOpenNotification?.(type, payload || {}));
        } catch (error) {
            console.error("Opening a notification failed:", error);
            return false;
        }
    }


    /** The notification that was tapped in the phone's own list (MainActivity.kt). */
    async function openTapped() {
        const tapped = window.AndroidSession?.takeTappedNotification?.();
        if (!tapped) return;
        const payload = JSON.parse(tapped);
        await openScreen(payload.type, payload);
    }


    document.addEventListener(
        "DOMContentLoaded",
        () => {

            mount();

            refresh();

            // After the page's own start, which chooses the first screen.
            window.setTimeout(openTapped, 0);

            window.setInterval(
                refresh,
                30000
            );

        }
    );


    window.KambusNotificationCenter = {
        refresh,
        openTapped
    };

})();