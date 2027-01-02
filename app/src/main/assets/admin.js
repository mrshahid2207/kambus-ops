/**
 * KAMBUS — ADMIN DESK CONTROLLER
 * Authoritative Client Controller for Transport Management Desk
 * Fully integrated with FastAPI Backend & SQLite/PostgreSQL Database Models
 */

(function () {
    "use strict";

    const API_BASE = "https://kambus-backend.onrender.com";
    const WS_BASE = "wss://kambus-backend.onrender.com";
    // Only where a map opens when it has nothing better to show.
    const DEFAULT_MAP_CENTER = [18.054145359568437, 79.53558731724873];

    // State Variables
    let activeSection = "dashboard";
    let liveMap = null;
    let liveBusMarkers = {};
    let liveTrafficLayer = null;
    let liveMapFitted = false;
    let liveTrackingInterval = null;
    let stopPickerMap = null;
    let stopPickerMarker = null;
    let stopPickerDropMarker = null;
    let addStopPickMode = "pickup";
    let editStopPickerMap = null;
    let editStopPickerMarker = null;
    let editStopPickerDropMarker = null;
    let editStopPickMode = "pickup";
    let routeMap = null;
    let routeMapLayers = [];
    let adminSocket = null;
    let adminWsTimer = null;
    let cachedBuses = [];
    let cachedDrivers = [];
    let cachedStudents = [];
    let cachedAdmins = [];
    let cachedCampuses = [];
    let cachedRoutes = [];
    let cachedStops = [];
    let cachedComplaints = [];
    let currentViewingBusId = null;
    let selectedStudentIds = new Set();

    // =========================================================================
    // AUTHENTICATION & API REQUEST HELPERS
    // =========================================================================

    // Token access lives in kambus-auth.js (KambusAuth).
    function getToken() {
        return window.KambusAuth.getToken() || "";
    }

    function isSuperAdmin() {
        const role = localStorage.getItem("kambus_role") || localStorage.getItem("role") || "";
        if (role === "super_admin") return true;
        const token = getToken();
        if (!token) return false;
        try {
            const payload = JSON.parse(atob(token.split(".")[1]));
            return payload.role === "super_admin";
        } catch {
            return false;
        }
    }

    function getJwtPayload() {
        const token = getToken();
        if (!token) return null;
        try {
            const parts = token.split(".");
            if (parts.length < 2) return null;
            return JSON.parse(atob(parts[1]));
        } catch {
            return null;
        }
    }

    function isPlatformSuperAdmin() {
        if (!isSuperAdmin()) return false;
        const payload = getJwtPayload();
        // Platform super-admin has role === 'super_admin' AND campus_id == null
        if (payload && payload.campus_id != null) {
            return false;
        }
        return true;
    }

    function getSelectedCampusId() {
        const val = localStorage.getItem("kambus_active_campus_id");
        if (!val || val === "null" || val === "undefined") return null;
        const parsed = parseInt(val, 10);
        return isNaN(parsed) ? null : parsed;
    }

    function setSelectedCampusId(campusId) {
        if (!campusId) {
            localStorage.removeItem("kambus_active_campus_id");
        } else {
            localStorage.setItem("kambus_active_campus_id", String(campusId));
        }
    }

    function applyCampusScope(endpoint) {
        if (!isPlatformSuperAdmin()) return endpoint;
        const campusId = getSelectedCampusId();
        if (!campusId) return endpoint;

        // Everything inside one college, reads and changes alike. Managing the
        // colleges, admins and sessions themselves is platform-wide.
        const isCampusWork = /^\/(admin|parent)\//.test(endpoint) &&
            !/^\/admin\/(campuses|campus-location|campus-office-phone|profile|sessions|audit-logs?|ai|create|admins)(\/|\?|$)/.test(endpoint);
        if (!isCampusWork) return endpoint;

        if (/[?&]campus_id=/.test(endpoint)) return endpoint;

        const separator = endpoint.includes("?") ? "&" : "?";
        return `${endpoint}${separator}campus_id=${encodeURIComponent(campusId)}`;
    }

    // The website opens with a page about KAMBUS; in the app the first page is the sign-in.
    const LOGIN_PAGE = typeof location !== "undefined" && location.hostname === "appassets.androidplatform.net" ? "index.html" : "login.html";

    function checkAuth() {
        const token = getToken();
        const role = localStorage.getItem("kambus_role") || localStorage.getItem("role") || "";
        if (!token) {
            window.location.href = LOGIN_PAGE;
            return false;
        }
        if (role && role !== "admin" && role !== "super_admin") {
            if (role === "student") window.location.href = "student.html";
            else if (role === "driver") window.location.href = "driver.html";
            return false;
        }
        return true;
    }

    function escapeHtml(value) {
        return String(value ?? "").replace(/[&<>"']/g, c => ({
            "&": "&amp;",
            "<": "&lt;",
            ">": "&gt;",
            '"': "&quot;",
            "'": "&#39;"
        })[c]);
    }

    // Safe way to pass a text value into an inline onclick="..." attribute:
    // JSON-quote it (so quotes and backslashes cannot end the string), then HTML-escape it.
    function jsArg(value) {
        return escapeHtml(JSON.stringify(String(value ?? "")));
    }

    // A record id for an inline handler: integers stay bare numbers (so the
    // handler gets the same value as before); anything else is quoted by jsArg.
    function busTodayNote(s) {
        // The student is on another bus today: say which, why, and until when.
        if (!s.bus_today_number) return "";
        const until = s.bus_today_until ? ` until ${s.bus_today_until}` : "";
        const why = {
            missed_bus: "missed bus, until that trip ends",
            temporary: `temporary stop${until}`,
            admin_change: `bus change${until}`,
            breakdown: `Bus ${s.source_bus_number || ""} breakdown${until}`,
            wait_request: "wait request, until that trip ends"
        }[s.bus_today_reason] || "today";
        return `<p class="mt-0.5" style="font-size: 11px; color: #8A5F0A;">On Bus ${escapeHtml(s.bus_today_number)}: ${escapeHtml(why)}</p>`;
    }

    function idArg(value) {
        if (value === null || value === undefined || value === "") return "null";
        return /^-?\d+$/.test(String(value)) ? String(value) : jsArg(value);
    }

    // Some endpoints send naive UTC times ("2026-12-15T09:38:24"); read a
    // time with no zone as UTC rather than as this device's local time.
    function parseServerTime(value) {
        const text = String(value);
        const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(text);
        return new Date(hasZone || !/T\d{2}:/.test(text) ? text : `${text}Z`);
    }

    function formatDateTime(isoString) {
        if (!isoString) return "-";
        try {
            const d = parseServerTime(isoString);
            if (!Number.isFinite(d.getTime())) return isoString;
            return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: true }) +
                " &bull; " + d.toLocaleDateString([], { month: "short", day: "numeric" });
        } catch {
            return isoString;
        }
    }

    function showToast(type, title, message, duration = 5000) {
        const toast = document.createElement("div");
        toast.className = `fixed bottom-5 right-5 z-[9999] max-w-sm w-full p-4 rounded border flex items-start gap-3 transition-all duration-300 transform translate-y-2 opacity-0 ${
            type === "error"
                ? "bg-surface text-danger border-danger"
                : type === "warning"
                ? "bg-surface text-warn border-warn"
                : type === "success"
                ? "bg-surface text-ok border-ok"
                : "bg-surface text-ink border-line"
        }`;

        const iconSymbol = type === "error" ? "icon-alert" : type === "warning" ? "icon-alert" : type === "success" ? "icon-check" : "icon-bell";

        toast.innerHTML = `
            <svg class="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true"><use href="icons.svg#${iconSymbol}"/></svg>
            <div class="flex-1 min-w-0">
                <h4 class="text-xs font-black tracking-wide text-ink">${escapeHtml(title)}</h4>
                <p class="text-xs text-ink-muted mt-0.5 leading-relaxed">${escapeHtml(message)}</p>
            </div>
            <button class="text-ink-muted hover:text-ink w-5 h-5 flex items-center justify-center shrink-0" onclick="this.parentElement.remove()">
                <svg class="w-3.5 h-3.5"><use href="icons.svg#icon-xmark"/></svg>
            </button>
        `;

        document.body.appendChild(toast);
        setTimeout(() => {
            toast.classList.remove("translate-y-2", "opacity-0");
        }, 20);

        setTimeout(() => {
            toast.classList.add("opacity-0", "translate-y-2");
            setTimeout(() => toast.remove(), 350);
        }, duration);
    }

    async function apiRequest(endpoint, options = {}) {
        endpoint = applyCampusScope(endpoint);
        const changesData = (options.method || "GET").toUpperCase() !== "GET" && !READ_ONLY_POSTS.test(endpoint);
        if (changesData) clearResponseCache();
        const token = getToken();
        const isForm = options.body instanceof FormData;
        const headers = {
            // The browser writes the type of a form itself: it holds the boundary.
            ...(isForm ? {} : { "Content-Type": "application/json" }),
            "Authorization": `Bearer ${token}`,
            ...(options.headers || {})
        };

        const { asBlob, ...fetchOptions } = options;
        const config = {
            ...fetchOptions,
            headers
        };

        if (options.body && typeof options.body === "object" && !isForm) {
            config.body = JSON.stringify(options.body);
        }

        try {
            const res = await fetch(API_BASE + endpoint, config);
            if (asBlob && res.ok) return await res.blob();
            let data = {};
            try {
                data = await res.json();
            } catch {
                data = {};
            }

            if (!res.ok) {
                if (res.status === 401) {
                    window.KambusAuth.clearToken();
                    localStorage.removeItem("kambus_role");
                    localStorage.removeItem("kambus_ops_dashboard");
                    if (window.AndroidSession && typeof window.AndroidSession.clearSession === "function") {
                        try { window.AndroidSession.clearSession(); } catch (_) {}
                    }
                    window.location.href = LOGIN_PAGE;
                    return;
                }
                // A rejected form sends `detail` as a list and one readable line in `message`.
                const errorMsg = (typeof data.detail === "string" && data.detail) || data.message || `Server responded with status ${res.status}`;
                throw Object.assign(new Error(errorMsg), { status: res.status, data });
            }
            if (changesData) {
                clearResponseCache();  // drop anything read while the edit was on its way
                schedulePreload();
            }
            return data;
        } catch (error) {
            console.error(`API Request Error [${endpoint}]:`, error);
            throw error;
        }
    }

    // =========================================================================
    // INSTANT SECTIONS: KEEP THE LAST ANSWER, REFRESH IT QUIETLY
    // =========================================================================
    // Lists are loaded in the background after the dashboard and kept in memory
    // only. Opening a section shows what we have at once, asks the server again,
    // and redraws only if something changed. Any edit empties the store.

    const CACHE_FRESH_MS = 1500;       // just loaded: no need to ask again
    const PRELOAD_AT_ONCE = 3;
    const responseCache = new Map();   // scoped endpoint -> { data, text, at }
    const pendingGets = new Map();     // scoped endpoint -> { promise, listeners }
    let cacheEpoch = 0;                // an answer from before an edit is not kept
    let preloadTimer = null;

    function clearResponseCache() {
        cacheEpoch += 1;
        responseCache.clear();
        pendingGets.clear();
    }

    function fetchAndCache(endpoint) {
        const key = applyCampusScope(endpoint);
        const running = pendingGets.get(key);
        if (running) return running;

        const epoch = cacheEpoch;
        const request = { listeners: new Set() };
        pendingGets.set(key, request);
        request.promise = apiRequest(endpoint).then(data => {
            if (epoch !== cacheEpoch) return data;
            const text = JSON.stringify(data);
            const before = responseCache.get(key);
            responseCache.set(key, { data, text, at: Date.now() });
            if (before && before.text !== text) request.listeners.forEach(redraw => redraw());
            return data;
        }).finally(() => {
            if (pendingGets.get(key) === request) pendingGets.delete(key);
        });
        return request;
    }

    // Last known answer at once if there is one (then `redraw` runs only if the
    // server's new answer differs), otherwise the server's answer.
    function cachedGet(endpoint, redraw) {
        const saved = responseCache.get(applyCampusScope(endpoint));
        if (!saved) return fetchAndCache(endpoint).promise;
        if (Date.now() - saved.at > CACHE_FRESH_MS) {
            const request = fetchAndCache(endpoint);
            if (redraw) request.listeners.add(redraw);
            request.promise.catch(() => {});  // offline: keep showing what we have
        }
        return Promise.resolve(saved.data);
    }

    // A half-written reply must not disappear because the list was refreshed.
    function hasUnsentText(container) {
        return Array.from(container.querySelectorAll("textarea, input[type=text]"))
            .some(field => field === document.activeElement || field.value !== field.defaultValue);
    }

    // For lists on screen: shows "Loading" only when there is nothing better to
    // show, and lets the newest request win when filters change quickly.
    const listRequests = new WeakMap();
    async function loadList(container, endpoint, loadingHtml, redraw) {
        const scope = String(getSelectedCampusId());
        if (!responseCache.has(applyCampusScope(endpoint))) {
            if (container.dataset.loadedFor === scope) container.classList.add("is-refreshing");
            else if (loadingHtml) container.innerHTML = loadingHtml;
        }
        const request = cachedGet(endpoint, () => {
            if (!hasUnsentText(container)) redraw();
        });
        listRequests.set(container, request);
        try {
            const data = await request;
            const newest = listRequests.get(container);
            const result = newest === request ? data : await newest;
            container.dataset.loadedFor = scope;
            return result;
        } catch (error) {
            delete container.dataset.loadedFor;
            throw error;
        } finally {
            if (listRequests.get(container) === request) container.classList.remove("is-refreshing");
        }
    }

    function preloadEndpoints() {
        if (isPlatformSuperAdmin() && !getSelectedCampusId()) return [];
        const list = [
            "/admin/drivers", "/admin/buses", "/admin/students?status=active", "/admin/routes", "/admin/stops",
            "/admin/complaints", "/admin/alerts", "/admin/today-operations", "/admin/sessions",
            "/admin/geofence-logs", "/admin/activity-logs"
        ];
        if (hasAdminEntitlement("student_to_admin_query")) list.push("/admin/messages", "/admin/group-requests");
        if (hasAdminEntitlement("temporary_stop_change")) list.push("/admin/temporary-stop-requests", "/admin/permanent-stop-requests");
        if (hasAdminEntitlement("admin_broadcasts")) list.push("/admin/notifications/history", "/admin/bus-changes");
        if (isSuperAdmin()) list.push("/admin/admins");
        const parentsButton = document.getElementById("navBtnParents");
        if (parentsButton && !parentsButton.classList.contains("hidden")) list.push("/admin/parents");
        return list;
    }

    // A few at a time, so the page the admin is looking at is never held up.
    async function preloadSections() {
        if (document.visibilityState === "hidden" || !getToken()) return;
        const epoch = cacheEpoch;
        const queue = preloadEndpoints().filter(endpoint => !responseCache.has(applyCampusScope(endpoint)));
        const worker = async () => {
            while (queue.length && epoch === cacheEpoch) {
                try { await fetchAndCache(queue.shift()).promise; } catch (_) {}  // the section itself reports errors
            }
        };
        await Promise.all(Array.from({ length: PRELOAD_AT_ONCE }, worker));
    }

    function schedulePreload(delay = 1200) {
        clearTimeout(preloadTimer);
        preloadTimer = setTimeout(preloadSections, delay);
    }

    // POSTs that only calculate or mark something and change no list
    const READ_ONLY_POSTS = /^\/admin\/notifications\/calculate-recipients/;

    // =========================================================================
    // CAMPUS PLAN ENTITLEMENTS & FEATURE GATING
    // =========================================================================

    let adminCampusEntitlements = null;
    let entitlementsAsked = false;

    async function loadAdminCampusEntitlements(overrideCampusId = null) {
        try {
            const payload = getJwtPayload();
            const campusId = overrideCampusId !== null ? overrideCampusId : (getSelectedCampusId() || (payload ? payload.campus_id : null));
            const endpoint = campusId ? `/campus/me/entitlements?campus_id=${campusId}` : `/me/entitlements`;
            const data = await apiRequest(endpoint);
            if (data && Array.isArray(data.features)) {
                adminCampusEntitlements = data;
                applyAdminFeatureGating();
            }
        } catch (e) {
            console.warn("Could not load campus entitlements:", e);
        } finally {
            entitlementsAsked = true;
            attentionAt = 0;
            if (activeSection === "dashboard") loadAttention();
        }
    }

    function hasAdminEntitlement(featureName) {
        if (isSuperAdmin()) return true;
        if (!adminCampusEntitlements || !Array.isArray(adminCampusEntitlements.features)) {
            const basicAllowed = ["live_gps_tracking", "push_notifications", "peer_corroborated_driver_complaints"];
            return basicAllowed.includes(featureName);
        }
        return adminCampusEntitlements.features.includes(featureName);
    }

    function renderPlanUpgradeView(container, featureTitle, requiredTier, featureDescription, priceInfo) {
        if (!container || isSuperAdmin()) return;
        if (!container.dataset.originalContent) {
            container.dataset.originalContent = container.innerHTML;
        }
        const tierBadgeClass = requiredTier === "Premium" ? "bg-purple-100 text-purple-800 border-purple-200" : "bg-amber-100 text-amber-800 border-amber-200";
        container.innerHTML = `
            <div class="max-w-2xl mx-auto my-12 p-8 bg-surface rounded-2xl border border-line shadow-xs text-center">
                <div class="w-14 h-14 mx-auto mb-4 rounded-2xl bg-amber-500/10 text-amber-600 flex items-center justify-center">
                    <svg class="w-7 h-7" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z"/></svg>
                </div>
                <div class="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold border ${tierBadgeClass} mb-3">
                    <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 10V3L4 14h7v7l9-11h-7z"/></svg>
                    <span>Requires ${requiredTier} Plan</span>
                </div>
                <h2 class="text-xl font-bold text-navy tracking-tight">${escapeHtml(featureTitle)}</h2>
                <p class="text-xs text-ink-muted mt-2 max-w-md mx-auto leading-relaxed">${escapeHtml(featureDescription)}</p>
                
                <div class="mt-6 p-4 rounded-xl bg-bg border border-line text-xs text-ink max-w-md mx-auto flex items-center justify-between">
                    <span class="font-medium text-ink-muted">Plan tier required:</span>
                    <span class="font-bold text-navy">${requiredTier} (${priceInfo})</span>
                </div>

                <div class="mt-6 flex items-center justify-center gap-3">
                    <a href="mailto:support@kambus.in?subject=Upgrade%20Campus%20to%20${requiredTier}%20Plan" class="px-5 py-2.5 rounded-lg bg-brand text-white text-xs font-semibold hover:bg-brand/90 transition shadow-xs">
                        Contact Support to Upgrade
                    </a>
                </div>
            </div>
        `;
    }

    function restorePlanContent(container) {
        if (!container) return;
        if (container.dataset.originalContent) {
            container.innerHTML = container.dataset.originalContent;
            delete container.dataset.originalContent;
        }
    }

    function updateNavBadge(sectionName, requiredTier, isEntitled) {
        const btn = document.querySelector(`.page-tab[data-section="${sectionName}"]`);
        if (!btn) return;
        const existingBadge = btn.querySelector(".plan-gate-badge");
        if (isEntitled || isSuperAdmin()) {
            if (existingBadge) existingBadge.remove();
            restorePlanContent(document.getElementById(`section-${sectionName}`));
        } else {
            if (!existingBadge) {
                const badge = document.createElement("span");
                const badgeColor = requiredTier === "Premium" ? "bg-purple-100 text-purple-800" : "bg-amber-100 text-amber-800";
                badge.className = `text-[9px] px-1.5 py-0.5 rounded ${badgeColor} font-bold uppercase tracking-wider inline-flex items-center gap-0.5 plan-gate-badge`;
                badge.innerHTML = `<svg class="w-2.5 h-2.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z"/></svg> ${requiredTier}`;
                btn.appendChild(badge);
            }
        }
    }

    function applyAdminFeatureGating() {
        if (isSuperAdmin()) {
            document.querySelectorAll(".plan-gate-badge").forEach(el => el.remove());
            document.querySelectorAll("[id^='section-']").forEach(sec => restorePlanContent(sec));
            return;
        }

        updateNavBadge("temp-stop-logs", "Top", hasAdminEntitlement("temporary_stop_change"));
        updateNavBadge("permanent-stop-requests", "Top", hasAdminEntitlement("temporary_stop_change"));
        updateNavBadge("notifications", "Top", hasAdminEntitlement("admin_broadcasts"));
        updateNavBadge("messages", "Premium", hasAdminEntitlement("student_to_admin_query"));

        // If currently viewing a section that was gated, reload that section view immediately
        if (activeSection === "temp-stop-logs" && hasAdminEntitlement("temporary_stop_change")) {
            loadTemporaryStopLogs();
        } else if (activeSection === "notifications" && hasAdminEntitlement("admin_broadcasts")) {
            initAnnouncementComposer();
        } else if (activeSection === "messages" && hasAdminEntitlement("student_to_admin_query")) {
            loadMessages();
        }
    }

    // =========================================================================
    // NAVIGATION & SECTIONS
    // =========================================================================

    // The menu has a few items; the pages of one item stand as tabs above the page.
    function markMenu(sectionName) {
        const mark = (el, on) => {
            el.classList.toggle("active", on);
            if (on) el.setAttribute("aria-current", "page");
            else el.removeAttribute("aria-current");
        };
        let group = "", current = null;
        document.querySelectorAll(".page-tab").forEach(tab => {
            const on = tab.dataset.section === sectionName || tab.dataset.also === sectionName;
            mark(tab, on);
            if (!on) return;
            current = current || tab;
            group = tab.closest(".page-tabs").dataset.group;
        });
        document.querySelectorAll(".page-tabs").forEach(row => row.classList.toggle("open", row.dataset.group === group));
        document.querySelectorAll(".admin-nav-btn[data-group], .admin-tab").forEach(button => mark(button, button.dataset.group === group));
        document.getElementById("stopChangeSwitch")?.classList.toggle("hidden", !["temp-stop-logs", "permanent-stop-requests"].includes(sectionName));
        current?.scrollIntoView?.({ block: "nearest", inline: "center" });
    }

    // Opens the first page of a menu item that the college's plan includes.
    function openGroup(group) {
        const tabs = Array.from(document.querySelectorAll(`.page-tabs[data-group="${group}"] .page-tab`)).filter(tab => !tab.classList.contains("hidden"));
        const first = tabs.find(tab => !tab.querySelector(".plan-gate-badge")) || tabs[0];
        if (first) showSection(first.dataset.section);
    }

    function showSection(sectionName) {
        if (sectionName !== activeSection) window.scrollTo?.(0, 0);  // a new page starts at its top
        activeSection = sectionName;
        applyAttentionFilter(sectionName);

        // Toggle section container visibility
        document.querySelectorAll(".admin-section").forEach(sec => {
            sec.classList.remove("active");
        });
        const target = document.getElementById(`section-${sectionName}`);
        if (target) {
            target.classList.add("active");
        }

        markMenu(sectionName);

        closeMobileSidebar();
        document.querySelectorAll('[data-modal="true"]:not(.hidden)').forEach(m => m.classList.add("hidden"));
        document.body.style.overflow = "";

        // Load section-specific data
        switch (sectionName) {
            case "dashboard":
                loadDashboard();
                break;
            case "buses":
                loadBuses();
                break;
            case "drivers":
                loadDrivers();
                break;
            case "students":
                loadStudents();
                break;
            case "parents":
                loadParents();
                break;
            case "routes":
                loadRoutes();
                break;
            case "stops":
                loadStops();
                break;
            case "complaints":
                loadComplaints();
                break;
            case "geofence-logs":
                loadGeofenceLogs();
                break;
            case "temp-stop-logs":
                if (!hasAdminEntitlement("temporary_stop_change")) {
                    renderPlanUpgradeView(
                        target,
                        "Temporary Stop Changes",
                        "Top",
                        "Allow students to select temporary pickup and dropoff locations along the route, with automatic route check and administrator approval workflows.",
                        "₹1,300/mo per bus"
                    );
                    break;
                }
                loadTemporaryStopLogs();
                break;
            case "permanent-stop-requests":
                if (!hasAdminEntitlement("temporary_stop_change")) {
                    renderPlanUpgradeView(
                        target,
                        "Permanent Stop Change Requests",
                        "Top",
                        "Review, approve, or reject student requests to permanently change their assigned pickup stop and bus route.",
                        "₹1,300/mo per bus"
                    );
                    break;
                }
                loadPermanentStopRequests();
                break;
            case "live-map":
                requestAnimationFrame(initLiveMap);
                break;
            case "messages":
                if (!hasAdminEntitlement("student_to_admin_query")) {
                    renderPlanUpgradeView(
                        target,
                        "Student Messages & Queries",
                        "Premium",
                        "Direct communication inbox allowing students to message campus administrators for inquiries, lost property, and transport feedback.",
                        "₹1,800/mo per bus"
                    );
                    break;
                }
                loadMessages();
                break;
            case "notifications":
                if (!hasAdminEntitlement("admin_broadcasts")) {
                    renderPlanUpgradeView(
                        target,
                        "Announcements & Broadcasts",
                        "Top",
                        "Send real-time broadcast push notifications, route updates, and announcements to students, parents, and drivers across your campus fleet.",
                        "₹1,300/mo per bus"
                    );
                    break;
                }
                composerReady = initAnnouncementComposer();
                loadAnnouncementHistory();
                loadAdminBusChanges();
                break;
            case "alerts":
                loadAlerts();
                break;
            case "speed-alerts":
                loadSpeedAlerts();
                break;
            case "analytics":
                loadAnalytics();
                break;
            case "sos-alerts":
                loadSOSAlerts();
                break;
            case "trip-replay":
                replayTripsReady = loadReplayTrips();
                break;
            case "fees":
                reloadFees();
                break;
            case "compliance":
                showComplianceTab(document.querySelector(".compliance-tab.active")?.dataset.ctab || "overview");
                break;
            case "today-operations":
                loadTodayOperations();
                break;
            case "activity-logs":
                loadActivityLogs();
                break;
            case "campuses":
                loadCampuses();
                break;
            case "enquiries":
                loadEnquiries();
                break;
            case "admins":
                loadAdmins();
                break;
            case "sessions":
                loadSessions();
                break;
            case "account":
                loadAccount();
                break;
            case "search":
                document.getElementById("globalSearchInput")?.focus();
                break;
        }
    }

    // =========================================================================
    // SCROLL LOCK / UNLOCK HELPERS (FIX-2)
    // =========================================================================

    function lockScroll() {
        document.body.style.overflow = "hidden";
    }

    function unlockScroll() {
        const hasOpenModal = document.querySelector('[data-modal="true"]:not(.hidden)');
        const sidebarOpen = document.getElementById("adminSidebar")?.classList.contains("open");
        if (!hasOpenModal && !sidebarOpen) {
            document.body.style.overflow = "";
        }
    }

    function toggleMobileSidebar() {
        const sidebar = document.getElementById("adminSidebar");
        const overlay = document.getElementById("sidebarOverlay");
        if (sidebar && overlay) {
            const isOpen = sidebar.classList.contains("open");
            if (isOpen) {
                sidebar.classList.remove("open");
                overlay.classList.add("hidden");
                unlockScroll();
            } else {
                sidebar.classList.add("open");
                overlay.classList.remove("hidden");
                lockScroll();
            }
        }
    }

    function closeMobileSidebar() {
        const sidebar = document.getElementById("adminSidebar");
        const overlay = document.getElementById("sidebarOverlay");
        if (sidebar) sidebar.classList.remove("open");
        if (overlay) overlay.classList.add("hidden");
        unlockScroll();
    }

    // =========================================================================
    // DROPDOWN LOADERS (BUG-001, BUG-002, BUG-004, BUG-005, BUG-006)
    // =========================================================================

    // Nothing for a bus whose seats nobody entered, or from a server that does not count them yet.
    const seatsNote = bus => bus.capacity && Number.isInteger(bus.registered_count) ? `, ${bus.registered_count} of ${bus.capacity} seats` : "";
    // An empty box means that the number of seats is not known.
    const seatsFrom = field => field?.value ? Number(field.value) : null;

    async function loadBusesDropdown() {
        if (isPlatformSuperAdmin() && !getSelectedCampusId()) {
            cachedBuses = [];
            document.querySelectorAll(".bus-select-dropdown").forEach(select => {
                select.innerHTML = `<option value="">Select Campus First</option>`;
            });
            return;
        }

        try {
            const data = await cachedGet("/admin/buses", loadBusesDropdown);
            cachedBuses = data.buses || [];

            // Populate all bus select dropdowns
            const busSelects = document.querySelectorAll(".bus-select-dropdown");
            busSelects.forEach(select => {
                const currentVal = select.value;
                select.innerHTML = `<option value="">No bus</option>` +
                    cachedBuses.map(b => `<option value="${escapeHtml(b.bus_id)}">Bus ${escapeHtml(b.bus_number)} (${escapeHtml(b.route_name || 'No route')})${select.id === "addStudentBus" ? seatsNote(b) : ""}</option>`).join("");
                if (currentVal) select.value = currentVal;
            });

            // Populate Student Directory Filter dropdown (#studentFilterBus)
            const filterBus = document.getElementById("studentFilterBus");
            if (filterBus) {
                const curFilter = filterBus.value;
                filterBus.innerHTML = `<option value="">All Buses</option>` +
                    cachedBuses.map(b => `<option value="${escapeHtml(b.bus_id)}">Bus ${escapeHtml(b.bus_number)}</option>`).join("");
                if (curFilter) filterBus.value = curFilter;
            }

            // Populate Announcement Target Bus dropdown (#announcementTargetBus)
            const annBus = document.getElementById("announcementTargetBus");
            if (annBus) {
                const curAnnBus = annBus.value;
                annBus.innerHTML = `<option value="">Select Bus</option>` +
                    cachedBuses.map(b => `<option value="${escapeHtml(b.bus_id)}">Bus ${escapeHtml(b.bus_number)} (${escapeHtml(b.route_name || 'No route')})</option>`).join("");
                if (curAnnBus) annBus.value = curAnnBus;
            }
        } catch (e) {
            console.warn("Failed to load buses dropdown:", e);
        }
    }

    async function loadDriversDropdown() {
        try {
            const data = await cachedGet("/admin/drivers", loadDriversDropdown);
            cachedDrivers = data.drivers || [];
            const selects = document.querySelectorAll(".driver-select-dropdown");
            selects.forEach(select => {
                const currentVal = select.value;
                select.innerHTML = `<option value="">${/filter/i.test(select.id) ? "All drivers" : "No driver"}</option>` +
                    cachedDrivers.map(d => `<option value="${escapeHtml(d.driver_id)}">${escapeHtml(d.name || d.driver_code)} (${escapeHtml(d.driver_code)})</option>`).join("");
                if (currentVal) select.value = currentVal;
            });
        } catch (e) {
            console.warn("Failed to load drivers dropdown:", e);
        }
    }

    async function loadRoutesDropdown() {
        if (isPlatformSuperAdmin() && !getSelectedCampusId()) {
            cachedRoutes = [];
            document.querySelectorAll(".route-select-dropdown").forEach(select => {
                select.innerHTML = `<option value="">Select Campus First</option>`;
            });
            return;
        }

        try {
            const data = await cachedGet("/admin/routes", loadRoutesDropdown);
            cachedRoutes = data.routes || [];
            const selects = document.querySelectorAll(".route-select-dropdown");
            selects.forEach(select => {
                const currentVal = select.value;
                select.innerHTML = `<option value="">${/filter/i.test(select.id) ? "All routes" : "No route"}</option>` +
                    cachedRoutes.map(r => `<option value="${escapeHtml(r.route_id)}">${escapeHtml(r.name)} (${r.stops_count} stops)</option>`).join("");
                if (currentVal) select.value = currentVal;
            });

            // Populate Announcement Target Route dropdown (#announcementTargetRoute)
            const annRoute = document.getElementById("announcementTargetRoute");
            if (annRoute) {
                const curAnnRoute = annRoute.value;
                annRoute.innerHTML = `<option value="">Select Route</option>` +
                    cachedRoutes.map(r => `<option value="${escapeHtml(r.route_id)}">${escapeHtml(r.name)}</option>`).join("");
                if (curAnnRoute) annRoute.value = curAnnRoute;
            }
        } catch (e) {
            console.warn("Failed to load routes dropdown:", e);
        }
    }

    async function loadStopsDropdown() {
        if (isPlatformSuperAdmin() && !getSelectedCampusId()) {
            cachedStops = [];
            document.querySelectorAll(".stop-select-dropdown").forEach(select => {
                select.innerHTML = `<option value="">Select Campus First</option>`;
            });
            return;
        }

        try {
            const data = await cachedGet("/admin/stops", loadStopsDropdown);
            cachedStops = data.stops || [];
            onAddStudentBusChanged();
            onAssignBusChanged();
        } catch (e) {
            console.warn("Failed to load stops dropdown:", e);
        }
    }

    // A student only gets a stop of the route the chosen bus drives. While a bus
    // drives another route for some days, that is still its usual route.
    const routeOfBus = busId => {
        const bus = (cachedBuses || []).find(b => String(b.bus_id) === String(busId));
        return bus ? bus.usual_route_id ?? bus.route_id ?? null : null;
    };

    // `now` is the stop the student has already. A bus change keeps it, unless the admin chooses another.
    function fillStopsOfBus(busId, stopSelect, newStopButton, now = null) {
        const routeId = routeOfBus(busId);
        const stops = routeId === null ? [] : (cachedStops || []).filter(s => s.route_id === routeId && !s.is_custom);
        const listed = now && stops.some(s => s.stop_id === now.id);
        const before = stopSelect.options.length ? stopSelect.value : null;
        stopSelect.innerHTML = `<option value="">${!busId ? "Choose the bus first" : routeId === null ? "This bus has no route yet" : "No stop"}</option>` +
            (busId && now && !listed ? `<option value="keep">Keep the stop: ${escapeHtml(now.name || "now")}</option>` : "") +
            stops.map(s => `<option value="${escapeHtml(s.stop_id)}">${escapeHtml(s.name)}</option>`).join("");
        const has = value => [...stopSelect.options].some(o => o.value === value);
        stopSelect.value = before !== null && has(before) ? before : busId && now ? (listed ? String(now.id) : "keep") : "";
        newStopButton.disabled = routeId === null;
    }

    function onAddStudentBusChanged() {
        const bus = document.getElementById("addStudentBus"), stop = document.getElementById("addStudentStop");
        if (bus && stop) fillStopsOfBus(bus.value, stop, document.getElementById("addStudentNewStop"));
    }

    // Modal Pre-Load Openers
    async function openAddBusModal() {
        await Promise.all([loadDriversDropdown(), loadRoutesDropdown()]);
        const form = document.querySelector("#addBusModal form");
        if (form) form.reset();
        document.getElementById("addBusModal")?.classList.remove("hidden");
    }

    // A student can be added even when the plans cannot be read.
    async function loadStudentFeePlans(selectId = "addStudentFeePlan") {
        const select = document.getElementById(selectId);
        if (!select) return;
        const plans = await activePlanOptions().catch(() => null);
        const none = plans === null ? "Couldn’t load fee plans" : plans.length ? "No fee for now" : "No fee plan yet (add one in Bus Fees)";
        select.innerHTML = `<option value="">${none}</option>` +
            (plans || []).map(p => `<option value="${escapeHtml(p.value)}">${escapeHtml(p.label)}</option>`).join("");
    }

    function toggleStudentFeeDate() {
        const chosen = Boolean(document.getElementById("addStudentFeePlan")?.value);
        document.getElementById("addStudentFeeDateRow")?.classList.toggle("hidden", !chosen);
        const due = document.getElementById("addStudentFeeDate");
        if (due) due.required = chosen;
        const submit = document.getElementById("addStudentSubmit");
        if (submit) submit.textContent = chosen ? "Create and go to payment" : "Create Student";
    }

    // ── Import students from a spreadsheet: the server checks the file first, then saves all of it or nothing ──

    const IMPORT_ROWS_SHOWN = 100;
    const IMPORT_FIELDS = { name: "Name", roll_number: "Roll number", email: "Email", phone: "Phone", gender: "Gender", department: "Department", bus_number: "Bus number", stop_name: "Stop name" };
    const studentCount = n => `${n} ${n === 1 ? "student" : "students"}`;
    let importRun = 0;       // an answer for an earlier file, or for a closed window, is dropped
    let importReady = null;  // the checked file and its number of students, while it can be saved
    let importSaving = false;

    function drawImport(html, ready = null) {
        importReady = ready;
        document.getElementById("importStudentsResult").innerHTML = html;
        const button = document.getElementById("importStudentsConfirm");
        button.classList.toggle("hidden", !ready);
        button.disabled = false;
        if (ready) button.textContent = `Add ${studentCount(ready.count)}`;
    }

    const importError = text => `<p role="alert" class="text-xs text-rose-600 font-semibold">${escapeHtml(text)}</p>`;

    function importReport(report, fileName) {
        const rows = new Map();
        for (const e of report.errors) rows.set(e.row, [...(rows.get(e.row) || []), e]);
        const sorted = [...rows].sort((a, b) => a[0] - b[0]);
        const line = (label, value) => `<div class="flex justify-between gap-3"><span class="text-ink-muted">${label}</span><span class="font-bold text-navy">${Number(value)}</span></div>`;
        return `<div class="kx-card p-4 space-y-1 border-l-4 ${sorted.length ? "border-amber-500" : "border-emerald-500"}">
                <p class="font-semibold text-navy" style="overflow-wrap:anywhere">${escapeHtml(fileName)}</p>
                ${line("Students in the file", report.total_rows)}${line("Ready to add", report.ready_count)}${line("Rows with errors", sorted.length)}
                ${sorted.length ? '<p class="text-ink-muted">Correct these rows in the file, save it and choose it again. Students are only added when every row is right.</p>' : ""}
            </div>
            ${(report.full_buses || []).length ? `<div class="kx-card p-4 space-y-1 border-l-4 border-amber-500">
                <p class="font-semibold text-navy">Not enough seats</p>
                ${report.full_buses.map(b => `<p>Bus ${escapeHtml(b.bus_number)}: ${studentCount(Number(b.registered_count) + Number(b.new_count))} for ${Number(b.capacity)} seats</p>`).join("")}
                ${sorted.length ? "" : '<p class="text-ink-muted">You can still add the students.</p>'}
            </div>` : ""}
            ${sorted.slice(0, IMPORT_ROWS_SHOWN).map(([row, errors]) => `<div class="py-2 border-t border-line">
                <p class="font-semibold text-navy">Row ${Number(row)}</p>
                ${errors.map(e => `<p class="text-rose-600">${escapeHtml(IMPORT_FIELDS[e.field] || e.field)}: ${escapeHtml(e.reason)}</p>`).join("")}
            </div>`).join("")}
            ${sorted.length > IMPORT_ROWS_SHOWN ? `<p class="text-ink-muted">And ${sorted.length - IMPORT_ROWS_SHOWN} more rows with errors.</p>` : ""}`;
    }

    function sendImport(file, dryRun, fee = "") {
        const body = new FormData();
        body.append("file", file, file.name);
        return apiRequest(`/admin/students/import?dry_run=${dryRun}${fee}`, { method: "POST", body });
    }

    function toggleImportFeeDate() {
        document.getElementById("importFeeDateRow").classList.toggle("hidden", !document.getElementById("importFeePlan").value);
    }

    function openImportStudents() {
        if (importSaving) return;
        importRun += 1;
        document.getElementById("importStudentsFile").value = "";
        document.getElementById("importStudentsFile").disabled = false;
        document.getElementById("importFeePlan").innerHTML = '<option value="">Loading fee plans…</option>';
        document.getElementById("importFeeDate").value = "";
        toggleImportFeeDate();
        loadStudentFeePlans("importFeePlan");
        drawImport("");
        document.getElementById("importStudentsModal").classList.remove("hidden");
        lockScroll();
    }

    function closeImportStudents() {
        document.getElementById("importStudentsModal").classList.add("hidden");
        unlockScroll();
    }

    // A WebView cannot download, so the Android app asks where to save the file and writes it.
    const savesInApp = new Map();
    window.KambusFiles = {
        saved(id, result) {
            savesInApp.get(id)?.(result);
            savesInApp.delete(id);
        },
    };

    async function saveInApp(blob, fileName) {
        const dataUrl = await new Promise((done, fail) => {
            const reader = new FileReader();
            reader.onload = () => done(reader.result);
            reader.onerror = () => fail(reader.error);
            reader.readAsDataURL(blob);
        });
        const id = `${Date.now()}-${Math.random()}`;
        const result = new Promise(done => savesInApp.set(id, done));
        window.AndroidFiles.save(id, fileName, blob.type, dataUrl.slice(dataUrl.indexOf(",") + 1));
        return result;
    }

    async function downloadFile(buttonId, endpoint, fileName, failed) {
        const button = document.getElementById(buttonId);
        button.disabled = true;
        try {
            const blob = await apiRequest(endpoint, { asBlob: true });
            if (window.AndroidFiles) {
                const result = await saveInApp(blob, fileName);
                if (result === "failed") throw new Error("The phone could not save the file.");
                if (result === "saved") showToast("success", "File saved", fileName);
                return;
            }
            const link = document.createElement("a");
            link.href = URL.createObjectURL(blob);
            link.download = fileName;
            link.click();
            setTimeout(() => URL.revokeObjectURL(link.href), 10000);
        } catch (err) {
            showToast("error", failed, err.message);
        } finally {
            button.disabled = false;
        }
    }

    const getImportTemplate = () => downloadFile("importTemplateButton", "/admin/students/import-template", "kambus-students.xlsx", "Couldn’t get the template");

    async function exportStudents() {
        if (!await confirm("Download all students of your college, deactivated ones too? The file holds their phone numbers and emails, so keep it safe.")) return;
        // The date where the admin is, as YYYY-MM-DD.
        const today = new Date().toLocaleDateString("en-CA");
        await downloadFile("exportStudentsButton", "/admin/students/export", `kambus-students-${today}.xlsx`, "Couldn’t export the students");
    }

    async function checkImportFile() {
        const input = document.getElementById("importStudentsFile");
        const file = input.files[0];
        const run = ++importRun;
        if (!file) { drawImport(""); return; }
        if (file.size > 2 * 1024 * 1024) { input.value = ""; drawImport(importError("The file is larger than 2 MB.")); return; }
        drawImport('<p class="text-ink-muted">Checking the file…</p>');
        try {
            const report = await sendImport(file, true);
            if (run === importRun) drawImport(importReport(report, file.name), report.errors.length ? null : { file, count: report.ready_count });
        } catch (err) {
            if (run === importRun) drawImport(importError(err.status ? err.message : "The file could not be sent. Check your internet connection. If you have just changed the file, choose it again."));
        }
        // Choosing the same file again after correcting it must count as a change.
        if (run === importRun) input.value = "";
    }

    async function confirmImportStudents() {
        const ready = importReady;
        if (!ready || importSaving) return;
        importSaving = true;
        const run = importRun, button = document.getElementById("importStudentsConfirm"), input = document.getElementById("importStudentsFile");
        const plan = document.getElementById("importFeePlan"), due = document.getElementById("importFeeDate");
        try {
            if (plan.value && !due.reportValidity()) return;
            const fee = plan.value ? `&fee_plan_id=${encodeURIComponent(plan.value)}&fee_due_date=${encodeURIComponent(due.value)}` : "";
            const withFee = fee ? `, each with the bus fee ${plan.selectedOptions[0].textContent}, due ${due.value.split("-").reverse().join("/")}` : "";
            if (!await confirm(`Add ${studentCount(ready.count)}${withFee}? They set their own password with “Forgot password” in the student app.`)) return;
            button.disabled = input.disabled = plan.disabled = due.disabled = true;
            button.textContent = "Adding…";
            const saved = await sendImport(ready.file, false, fee);
            closeImportStudents();
            showToast("success", "Students added", `${studentCount(saved.imported_count)} added${saved.fees_assigned ? ", each with a bus fee" : ""}.`);
            loadDashboard();
        } catch (err) {
            // Without an answer nobody knows whether the server finished. Checking the file again tells.
            const text = err.status ? err.message : "No answer from the server, so the students may or may not have been added. Choose the file again: if they were, it says “already registered”.";
            const report = Array.isArray(err.data?.errors) ? importReport(err.data, ready.file.name) : "";
            if (run === importRun) drawImport(importError(text) + report);
        } finally {
            importSaving = false;
            input.disabled = plan.disabled = due.disabled = false;
        }
        loadStudents();
    }

    async function openAddStudentModal() {
        await Promise.all([loadBusesDropdown(), loadStopsDropdown(), loadStudentFeePlans()]);
        const form = document.querySelector("#addStudentModal form");
        if (form) form.reset();
        toggleStudentFeeDate();
        onAddStudentBusChanged();
        document.getElementById("addStudentModal")?.classList.remove("hidden");
    }

    // "+ New stop" beside a student's stop: the route is that of the bus, and the new stop is chosen at once.
    let newStopFor = null;

    async function openNewStopFor(who) {
        const bus = document.getElementById(who === "addStudent" ? "addStudentBus" : "assignStudentBusSelect");
        const routeId = routeOfBus(bus.value);
        if (routeId === null) return;
        await openAddStopModal({ who, routeId });
    }

    async function openAddStopModal(forStudent = null) {
        await loadRoutesDropdown();
        newStopFor = forStudent;
        const form = document.querySelector("#addStopModal form");
        if (form) {
            form.reset();
            form.route_id.disabled = Boolean(forStudent);
            if (forStudent) form.route_id.value = String(forStudent.routeId);
        }
        addStopPickMode = "pickup";
        document.getElementById("addStopEveningLat").value = "";
        document.getElementById("addStopEveningLng").value = "";
        document.getElementById("addStopDropCoordsDisplay").textContent = "Drop: not set";
        if (stopPickerDropMarker && stopPickerMap) {
            stopPickerMap.removeLayer(stopPickerDropMarker);
        }
        stopPickerDropMarker = null;
        document.getElementById("addStopPickupModeBtn").onclick = () => {
            addStopPickMode = "pickup";
            updateAddStopModeButtons();
        };
        document.getElementById("addStopDropModeBtn").onclick = () => {
            addStopPickMode = "drop";
            updateAddStopModeButtons();
        };
        updateAddStopModeButtons();
        document.getElementById("addStopModal")?.classList.remove("hidden");
        setTimeout(() => initStopMapPicker(), 150);
    }

    // =========================================================================
    // 1. DASHBOARD OVERVIEW
    // =========================================================================

    function renderDashboardNoCampusSelected() {
        const headline = document.getElementById("dashboardHeadline");
        if (headline) headline.textContent = "Choose a campus to begin";
        document.getElementById("statTotalBuses").textContent = "--";
        document.getElementById("statActiveBuses").textContent = "--";
        document.getElementById("statOfflineBuses").textContent = "--";
        document.getElementById("statTotalDrivers").textContent = "--";
        document.getElementById("statTotalStudents").textContent = "--";
        document.getElementById("statTravellingToday").textContent = "--";
        document.getElementById("statTotalRoutes").textContent = "--";
        document.getElementById("statTotalStops").textContent = "--";
        clearAttention();

        const activeTripsContainer = document.getElementById("dashboardActiveTrips");
        if (activeTripsContainer) {
            activeTripsContainer.innerHTML = `
                <div class="p-8 text-center text-xs text-navy bg-surface border border-line rounded-xl shadow-xs">
                    <p class="font-bold text-sm text-navy">No Campus Selected</p>
                    <p class="mt-1 text-ink-muted">Please choose a campus from the dropdown in the top navigation to view active trips and dashboard statistics.</p>
                </div>
            `;
        }

        const recentAlertsContainer = document.getElementById("dashboardRecentAlerts");
        if (recentAlertsContainer) {
            recentAlertsContainer.innerHTML = `
                <div class="p-8 text-center text-xs text-navy bg-surface border border-line rounded-xl shadow-xs">
                    <p class="font-bold text-sm text-navy">No Campus Selected</p>
                    <p class="mt-1 text-ink-muted">Please choose a campus from the dropdown in the top navigation to view recent alerts.</p>
                </div>
            `;
        }
    }

    function getInitialOpsDashboard() {
        try {
            const raw = localStorage.getItem("kambus_ops_dashboard");
            return raw ? JSON.parse(raw) : null;
        } catch {
            return null;
        }
    }

    // =========================================================================
    // HOME: WHAT NEEDS THE ADMIN, AND THE FIRST STEPS OF A NEW COLLEGE
    // =========================================================================

    const ATTENTION_EVERY_MS = 60000;   // sooner after any edit or push message
    let attentionAt = 0;
    let attentionEpoch = -1;
    let attentionRun = 0;
    let attentionTap = "";              // the page a tapped line is about to open
    let setupTotals = null;             // the counts of the dashboard
    let setupFeePlans = null;           // null until the server has answered

    // Only what waits is shown when a line is tapped; everything again on the next visit.
    const ATTENTION_FILTERS = {
        "temp-stop-logs": ["tempStopFilterStatus", "pending_admin_approval", "all"],
        messages: ["messageFilterStatus", "unread", ""],
    };

    const ATTENTION_LINES = [
        { key: "sos", page: "sos-alerts", one: "student SOS", many: "student SOS alerts", urgent: true },
        { key: "driverSos", page: "alerts", one: "driver SOS", many: "driver SOS alerts", urgent: true },
        { key: "brokenBuses", page: "alerts", one: "bus broken down", many: "buses broken down", urgent: true },
        { key: "tempStops", page: "temp-stop-logs", one: "stop change for a few days to approve", many: "stop changes for a few days to approve" },
        { key: "permStops", page: "permanent-stop-requests", one: "permanent stop change to approve", many: "permanent stop changes to approve" },
        { key: "messages", page: "messages", filter: true, one: "unread message", many: "unread messages" },
        { key: "groupRequests", page: "messages", one: "group request to answer", many: "group requests to answer" },
        { key: "complaints", page: "complaints", one: "new complaint", many: "new complaints" },
        { key: "groupComplaints", page: "complaints", one: "group complaint to answer", many: "group complaints to answer" },
    ];

    function setCount(name, count) {
        document.querySelectorAll(`[data-count="${name}"]`).forEach(el => {
            el.textContent = count > 99 ? "99+" : String(count || 0);
            el.classList.toggle("hidden", !count);
        });
    }

    function putHtml(el, html) {
        if (!el) return;
        if (el.dataset.html !== html) { el.dataset.html = html; el.innerHTML = html; }  // a tap is not lost to a redraw
        el.classList.toggle("hidden", !html);
    }

    function campusKey(name) {
        const payload = getJwtPayload() || {};
        return `kambus_${name}_${getSelectedCampusId() || payload.campus_id || 0}`;
    }

    // Single complaints have no answer button, so one is new until the list was opened on this device.
    function complaintsSeenKey() { return `${campusKey("complaints_seen")}_${(getJwtPayload() || {}).sub || 0}`; }

    function markComplaintsSeen(complaints) {
        const newest = Math.max(0, ...complaints.map(c => Number(c.complaint_id) || 0));
        if (newest > Number(localStorage.getItem(complaintsSeenKey()) || 0)) {
            localStorage.setItem(complaintsSeenKey(), String(newest));
            attentionAt = 0;
        }
    }

    function countAttention(answers) {
        const count = (list, test) => (list || []).filter(test).length;
        const waits = r => r.status === "pending_admin_approval";
        const group = kind => r => r.kind === kind && (r.status === "open" || r.status === "expired");
        const alerts = answers["/admin/alerts"]?.alerts;
        const requests = answers["/admin/group-requests"]?.group_requests;
        const seen = Number(localStorage.getItem(complaintsSeenKey()) || 0);
        const broken = (alerts || []).filter(a => a.type === "bus_breakdown" && a.incident_id && a.breakdown_status !== "resolved");
        return {
            sos: (answers["/admin/sos-alerts?status=active"] || []).length,
            driverSos: count(alerts, a => a.type === "emergency_sos" && !a.is_read),
            brokenBuses: new Set(broken.map(a => a.bus_id || a.incident_id)).size,
            tempStops: count(answers["/admin/temporary-stop-requests"], r => waits(r) && r.request_type !== "permanent"),
            permStops: count(answers["/admin/permanent-stop-requests"], waits),
            messages: count(answers["/admin/messages"]?.messages, m => m.status === "unread"),
            groupRequests: count(requests, group("request")),
            complaints: count(answers["/admin/complaints"]?.complaints, c => Number(c.complaint_id) > seen),
            groupComplaints: count(requests, group("complaint")),
        };
    }

    function renderAttention(n, failed) {
        setCount("sos", n.sos);
        setCount("alerts-open", n.driverSos + n.brokenBuses);
        setCount("alerts", n.sos + n.driverSos + n.brokenBuses);
        setCount("inbox", n.messages + n.groupRequests);
        setCount("temp-stops", n.tempStops);
        setCount("perm-stops", n.permStops);
        setCount("stops", n.tempStops + n.permStops);
        setCount("complaints", n.complaints + n.groupComplaints);
        setCount("messages", n.messages + n.groupRequests + n.tempStops + n.permStops + n.complaints + n.groupComplaints);

        const lines = ATTENTION_LINES.filter(line => n[line.key] > 0);
        const arrow = `<svg aria-hidden="true"><use href="icons.svg#icon-chevron-right"/></svg>`;
        const list = lines.map(line => `
            <button type="button" class="todo-line${line.urgent ? " urgent" : ""}" onclick="window.KambusAdmin.openAttention('${line.key}')">
                <span class="todo-num">${n[line.key]}</span><span class="todo-name">${n[line.key] === 1 ? line.one : line.many}</span>${arrow}
            </button>`).join("");
        const missing = failed
            ? `<p class="todo-note">Some of it could not be checked. <button type="button" class="todo-link" onclick="window.KambusAdmin.recheckAttention()">Try again</button></p>` : "";
        putHtml(document.getElementById("attentionCard"), lines.length || failed
            ? `<h3 class="todo-title">Needs attention</h3>${list}${missing}`
            : `<div class="todo-line is-done" style="border-top: 0"><span class="todo-num"><svg aria-hidden="true"><use href="icons.svg#icon-check"/></svg></span><span class="todo-name"><b>All done</b><small>Nothing is waiting for you.</small></span></div>`);
    }

    function clearAttention() {
        attentionRun += 1;
        attentionAt = 0;
        setupTotals = null;
        setupFeePlans = null;
        ["sos", "alerts-open", "alerts", "inbox", "temp-stops", "perm-stops", "stops", "complaints", "messages"].forEach(name => setCount(name, 0));
        putHtml(document.getElementById("attentionCard"), "");
        putHtml(document.getElementById("setupCard"), "");
    }

    async function loadAttention() {
        if (document.visibilityState === "hidden" || !getToken()) return;
        if (isPlatformSuperAdmin() && !getSelectedCampusId()) return;
        if (!isSuperAdmin() && !entitlementsAsked) return;  // the plan says what there is to count
        if (attentionEpoch === cacheEpoch && Date.now() - attentionAt < ATTENTION_EVERY_MS) return;
        attentionAt = Date.now();
        attentionEpoch = cacheEpoch;
        const run = ++attentionRun;

        const queue = ["/admin/sos-alerts?status=active", "/admin/alerts", "/admin/complaints"];
        if (hasAdminEntitlement("temporary_stop_change")) queue.push("/admin/temporary-stop-requests", "/admin/permanent-stop-requests");
        if (hasAdminEntitlement("student_to_admin_query")) queue.push("/admin/messages", "/admin/group-requests");
        if (!localStorage.getItem(campusKey("setup_done"))) queue.push("/admin/fee-plans");
        const answers = {};
        let failed = false;
        const worker = async () => {
            while (queue.length && run === attentionRun) {
                const endpoint = queue.shift();
                try { answers[endpoint] = await fetchAndCache(endpoint).promise; } catch (_) { failed = failed || endpoint !== "/admin/fee-plans"; }
            }
        };
        await Promise.all(Array.from({ length: PRELOAD_AT_ONCE }, worker));
        if (run !== attentionRun) return;  // another college, or a newer count
        renderAttention(countAttention(answers), failed);
        if (answers["/admin/fee-plans"]) setupFeePlans = answers["/admin/fee-plans"].filter(p => p.is_active).length;
        renderSetup();
    }

    function openAttention(key) {
        const line = ATTENTION_LINES.find(l => l.key === key);
        if (!line) return;
        attentionTap = key === "groupRequests" ? "" : line.page;
        showSection(line.page);
    }

    function applyAttentionFilter(sectionName) {
        const tapped = attentionTap === sectionName;
        attentionTap = "";
        const [id, waiting, all] = ATTENTION_FILTERS[sectionName] || [];
        const select = id && document.getElementById(id);
        if (!select) return;
        if (tapped) {
            select.value = waiting;
            select.dataset.byAttention = "1";
        } else if (select.dataset.byAttention) {
            select.value = all;
            delete select.dataset.byAttention;
        }
    }

    const SETUP_STEPS = [
        { key: "routes", total: "total_routes", name: "Add a route", why: "The way a bus takes each day" },
        { key: "stops", total: "total_stops", name: "Add its stops", why: "Where students get on" },
        { key: "drivers", total: "total_drivers", name: "Add a driver", why: "They sign in to the driver app" },
        { key: "buses", total: "total_buses", name: "Add a bus", why: "Give it the route and the driver" },
        { key: "students", total: "total_students", name: "Add students", why: "One by one, or a whole list at once" },
        { key: "fees", total: "", name: "Set the bus fee", why: "A fee plan students can be given" },
    ];

    function renderSetup() {
        const card = document.getElementById("setupCard");
        if (!card || !setupTotals || setupFeePlans === null) return;
        const isDone = step => (step.key === "fees" ? setupFeePlans : setupTotals[step.total]) > 0;
        const done = SETUP_STEPS.filter(isDone).length;
        if (done === SETUP_STEPS.length) localStorage.setItem(campusKey("setup_done"), "1");
        if (localStorage.getItem(campusKey("setup_done"))) { putHtml(card, ""); return; }
        const left = SETUP_STEPS.filter(step => !isDone(step));
        putHtml(card, `<h3 class="todo-title">Set up your college <span>${done} of ${SETUP_STEPS.length} done</span></h3>` + left.map((step, i) => `
            <button type="button" class="todo-line" onclick="window.KambusAdmin.openSetupStep('${step.key}')">
                <span class="todo-num">${done + i + 1}</span><span class="todo-name">${i ? step.name : `<b>${step.name}</b>`}<small>${step.why}</small></span>
                <svg aria-hidden="true"><use href="icons.svg#icon-chevron-right"/></svg></button>`).join("") +
            `<button type="button" class="todo-link" onclick="window.KambusAdmin.hideSetup()">Hide this list</button>`);
    }

    function openSetupStep(key) {
        showSection(key);
        if (key === "fees") showFeeTab("plans");
    }

    function hideSetup() {
        localStorage.setItem(campusKey("setup_done"), "1");
        renderSetup();
    }

    function renderDashboardData(data) {
        if (!data) return;

        const setVal = (id, val) => {
            const el = document.getElementById(id);
            if (el) el.textContent = val ?? 0;
        };
        setVal("statTotalBuses", data.total_buses);
        setVal("statActiveBuses", data.active_buses);
        setVal("statOfflineBuses", data.offline_buses);
        setVal("statTotalDrivers", data.total_drivers);
        setVal("statTotalStudents", data.total_students);
        setVal("statTravellingToday", data.students_travelling_today);
        setVal("statTotalRoutes", data.total_routes);
        setVal("statTotalStops", data.total_stops);
        setupTotals = data;
        renderSetup();

        const headline = document.getElementById("dashboardHeadline");
        if (headline) {
            const onRoad = (data.active_trips || []).length;
            headline.textContent = onRoad === 0
                ? "No buses on the road right now"
                : `${onRoad} ${onRoad === 1 ? "bus" : "buses"} on the road right now`;
        }
        const dateLine = document.getElementById("dashboardDate");
        if (dateLine) {
            const today = new Date().toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long" });
            dateLine.textContent = myAccount ? `Hello, ${myAccount.name} \u00b7 ${today}` : today;
        }

        // Render Active Trips
        const activeTripsContainer = document.getElementById("dashboardActiveTrips");
        if (activeTripsContainer) {
            if (!data.active_trips || data.active_trips.length === 0) {
                activeTripsContainer.innerHTML = `<div class="empty"><svg aria-hidden="true"><use href="icons.svg#icon-bus"/></svg><b>No trips in progress</b>Buses appear here when drivers start a trip.</div>`;
            } else {
                activeTripsContainer.innerHTML = data.active_trips.map(trip => `
                    <div class="kx-card-sub p-3 flex items-center justify-between gap-2">
                        <div>
                            <div class="flex items-center gap-2">
                                <span class="w-2 h-2 rounded-full animate-pulse" style="background-color: var(--success);"></span>
                                <span class="font-bold text-xs whitespace-nowrap" style="color: var(--navy-900);">Bus ${escapeHtml(trip.bus_number)}</span>
                                <span style="color: var(--border);">&bull;</span>
                                <span class="text-xs font-semibold" style="color: var(--text-muted);">${escapeHtml(trip.route_name || 'Campus Route')}</span>
                            </div>
                            <p class="text-[11px] mt-0.5" style="color: var(--text-muted);">Driver: <strong style="color: var(--text);">${escapeHtml(trip.driver_name)}</strong> &bull; Started: ${formatDateTime(trip.started_at)}</p>
                        </div>
                        <button onclick="window.KambusAdmin.openBusModal(${idArg(trip.bus_id)})" class="btn-secondary" style="padding: 4px 10px; font-size: 11px;">
                            View Bus
                        </button>
                    </div>
                `).join("");
            }
        }

        // Render Recent Alerts
        const recentAlertsContainer = document.getElementById("dashboardRecentAlerts");
        if (recentAlertsContainer && data.recent_alerts) {
            if (data.recent_alerts.length === 0) {
                recentAlertsContainer.innerHTML = `<div class="empty"><svg aria-hidden="true"><use href="icons.svg#icon-check"/></svg><b>All clear</b>No recent alerts.</div>`;
            } else {
                recentAlertsContainer.innerHTML = data.recent_alerts.slice(0, 4).map(alert => `
                    <div class="py-2.5 flex items-start justify-between gap-3 text-xs" style="border-bottom: 1px solid var(--border);">
                        <div class="min-w-0">
                            <div class="flex items-center gap-1.5">
                                <span class="w-4 h-4 shrink-0 flex items-center justify-center">${alert.type === 'emergency_sos' || alert.type === 'sos_alert' ? '<svg class="w-4 h-4" style="color: var(--danger);"><use href="icons.svg#icon-alert"/></svg>' : '<svg class="w-4 h-4" style="color: var(--warning);"><use href="icons.svg#icon-alert"/></svg>'}</span>
                                <span class="font-bold truncate" style="color: var(--text);">${escapeHtml(alert.title)}</span>
                            </div>
                            <p class="text-[11px] truncate mt-0.5" style="color: var(--text-muted);">${escapeHtml(alert.message)}</p>
                        </div>
                        <span class="text-[10px] shrink-0" style="color: var(--text-muted);">${formatDateTime(alert.created_at)}</span>
                    </div>
                `).join("");
            }
        }
    }

    async function loadDashboard(isBackground = false) {
        if (isPlatformSuperAdmin() && !getSelectedCampusId()) {
            renderDashboardNoCampusSelected();
            return;
        }

        if (!isBackground && !window.__opsDashboardLoadedFromLogin) {
            const initialOps = getInitialOpsDashboard();
            if (initialOps) {
                window.__opsDashboardLoadedFromLogin = true;
                renderDashboardData(initialOps);  // without alerts, so ask at once as well
            }
        }

        try {
            const data = await apiRequest("/admin/dashboard");
            renderDashboardData(data);
        } catch (error) {
            console.error("Dashboard load failed:", error);
            if (!isBackground) {
                showToast("error", "Error", "Could not refresh overview stats.");
            }
        }
    }

    // =========================================================================
    // 2. BUS FLEET MANAGEMENT
    // =========================================================================

    async function loadBuses() {
        const container = document.getElementById("busesList");
        if (!container) return;

        if (isPlatformSuperAdmin() && !getSelectedCampusId()) {
            cachedBuses = [];
            container.innerHTML = `<div class="p-8 text-center text-xs text-amber-800 bg-amber-50/60 border border-amber-200/80 rounded-xl col-span-full font-semibold">No campus selected. Please select a campus from the top navigation to view its bus fleet.</div>`;
            document.getElementById("noBusDaysList")?.classList.add("hidden");
            return;
        }
        loadNoBusDays();

        try {
            const data = await loadList(container, "/admin/buses", `<div class="p-8 text-center text-xs text-slate-400">Loading bus fleet...</div>`, loadBuses);
            cachedBuses = data.buses || [];
            renderBusesList(cachedBuses);
        } catch (error) {
            container.innerHTML = `<div class="p-8 text-center text-xs text-red-500">Failed to load buses: ${escapeHtml(error.message)}</div>`;
        }
    }

    // Days on which one bus, or every bus, does not run. Students and parents are told by the server.
    const dayText = day => new Date(`${day}T00:00:00`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" }).replace(",", "");
    const noBusDayBus = entry => entry.bus_id ? `Bus ${entry.bus_number}` : "all buses";
    let noBusDays = [];

    async function loadNoBusDays() {
        const container = document.getElementById("noBusDaysList");
        if (!container) return;
        try {
            noBusDays = (await loadList(container, "/admin/no-bus-days", null, loadNoBusDays)).no_bus_days || [];
            container.innerHTML = noBusDays.length ? `<h3 class="text-sm font-semibold text-navy">No-bus days</h3>` + noBusDays.map(entry => `
                <div class="kx-card p-3 flex items-center justify-between gap-3">
                    <div class="min-w-0">
                        <p class="text-sm font-semibold text-navy">${escapeHtml(`${dayText(entry.day)}: ${noBusDayBus(entry)}`)}</p>
                        <p class="text-xs text-ink-muted">${escapeHtml(entry.reason)}${entry.added_by ? ` · added by ${escapeHtml(entry.added_by)}` : ""}</p>
                    </div>
                    <button type="button" onclick="window.KambusAdmin.cancelNoBusDay(${idArg(entry.id)})" class="px-3 py-2 bg-white text-danger border border-danger/20 hover:bg-danger/10 rounded text-xs font-bold shrink-0">Cancel</button>
                </div>`).join("") : "";
            container.classList.toggle("hidden", !noBusDays.length);
        } catch (error) {
            showLoadError(container, error);
            container.classList.remove("hidden");
        }
    }

    async function showAddNoBusDay() {
        if (isPlatformSuperAdmin() && !getSelectedCampusId()) {
            showToast("error", "Choose a college first", "A no-bus day belongs to one college.");
            return;
        }
        let buses;
        try {
            buses = (await cachedGet("/admin/buses")).buses || [];
        } catch (error) {
            showToast("error", "Couldn’t load the buses", error.message);
            return;
        }
        const india = days => new Date(Date.now() + (days * 24 + 5.5) * 3600000).toISOString().slice(0, 10);
        openQuickForm({
            title: "No-bus day",
            fields: [
                { name: "day", label: "Day", type: "date", required: true, value: india(1) },
                { name: "bus", label: "Which bus?", type: "select", required: true, options: [
                    { value: "all", label: "All buses" },
                    ...buses.filter(b => b.is_active !== false).map(b => ({ value: b.bus_id, label: `Bus ${b.bus_number}${b.route_name ? ` (${b.route_name})` : ""}` })),
                ] },
                { name: "reason", label: "Reason", required: true, maxlength: 200, hint: "Students and parents read this. For example: Holiday" },
            ],
            submitLabel: "Save and tell everyone",
            busyLabel: "Saving…",
            onSubmit: async v => {
                const saved = await apiRequest("/admin/no-bus-days", {
                    method: "POST", body: { day: v.day, bus_id: v.bus === "all" ? null : Number(v.bus), reason: v.reason },
                });
                showToast("success", "No-bus day saved", saved.message);
                loadNoBusDays();
            },
        });
        document.getElementById("quickField_day").min = india(0);
    }

    async function cancelNoBusDay(entryId) {
        const entry = noBusDays.find(e => e.id === Number(entryId));
        if (!entry || !await confirm(`Cancel the no-bus day on ${dayText(entry.day)} for ${noBusDayBus(entry)}? Students and parents will be told that the bus runs.`)) return;
        try {
            const res = await apiRequest(`/admin/no-bus-days/${entry.id}/cancel`, { method: "POST" });
            showToast("success", "No-bus day cancelled", res.message);
        } catch (error) {
            showToast("error", "Couldn’t cancel", error.message);
        }
        loadNoBusDays();
    }

    function renderBusesList(buses) {
        const container = document.getElementById("busesList");
        if (!container) return;

        if (buses.length === 0) {
            container.innerHTML = `<div class="kx-empty-card text-xs text-slate-400 col-span-full">No buses registered in fleet. Click "Add Bus" to create one.</div>`;
            return;
        }

        container.innerHTML = buses.map(bus => `
            <div class="kx-card kx-card-interactive p-4 flex flex-col justify-between" onclick="window.KambusAdmin.openBusModal(${idArg(bus.bus_id)})">
                <div>
                    <div class="flex items-start justify-between gap-2">
                        <div>
                            <div class="flex items-center gap-1.5 flex-wrap">
                                <span class="text-base font-black text-slate-900">Bus ${escapeHtml(bus.bus_number)}</span>
                                ${bus.gender_restriction === 'girls_only' ? '<span class="px-2 py-0.5 rounded text-[10px] font-black bg-pink-50 text-pink-700 border border-pink-200">Girls only</span>' :
                                  bus.gender_restriction === 'boys_only' ? '<span class="px-2 py-0.5 rounded text-[10px] font-black bg-blue-50 text-blue-700 border border-blue-200">Boys only</span>' :
                                  ''}
                            </div>
                            <p class="text-[11px] font-mono text-slate-400">${escapeHtml(bus.registration_number || 'No reg number')}</p>
                        </div>
                        <span class="px-2.5 py-0.5 rounded-full text-[10px] font-black inline-flex items-center gap-1 ${bus.trip_status === 'active' ? 'bg-ok/10 text-ok' : 'bg-surface text-ink-muted border border-line'}">
                            ${bus.trip_status === 'active' ? '<span class="w-1.5 h-1.5 rounded-full bg-ok inline-block shrink-0"></span>On a trip' : 'Not running'}
                        </span>
                    </div>

                    <div class="mt-3.5 space-y-1.5 text-xs">
                        <div class="flex items-center gap-1.5 text-slate-700">
                            <svg class="w-4 h-4 shrink-0 text-ink-muted inline" aria-hidden="true"><use href="icons.svg#icon-route"/></svg>
                            <span class="truncate font-semibold">${escapeHtml(bus.route_name || 'No Route Assigned')}</span>
                        </div>
                        <div class="flex items-center gap-1.5 text-slate-700">
                            <svg class="w-4 h-4 shrink-0 text-ink-muted inline" aria-hidden="true"><use href="icons.svg#icon-user-tie"/></svg>
                            <span class="truncate">${escapeHtml(bus.driver_name ? `${bus.driver_name} (${bus.driver_code})` : 'No Driver Assigned')}</span>
                        </div>
                    </div>
                </div>

                <div class="pt-3.5 mt-3.5 border-t border-slate-100 flex items-center justify-between text-xs">
                    <span class="text-ink-muted font-bold inline-flex items-center gap-1.5">
                        <svg class="w-3.5 h-3.5 text-ink-muted shrink-0"><use href="icons.svg#icon-users"/></svg>
                        <span><strong>${bus.student_count}</strong> students (${bus.travelling_today_count} today)</span>
                    </span>
                    <button type="button" onclick="event.stopPropagation(); window.KambusAdmin.deleteBus(${idArg(bus.bus_id)}, ${jsArg(bus.bus_number)})" class="text-slate-500 hover:text-danger p-1 transition" title="Delete Bus">
                        <svg class="w-4 h-4 shrink-0" aria-hidden="true"><use href="icons.svg#icon-trash"/></svg>
                    </button>
                </div>
            </div>
        `).join("");
    }

    async function openBusModal(busId) {
        currentViewingBusId = busId;
        try {
            // The list already has everything except the students: open with that at
            // once, then complete it when the server answers.
            const known = cachedBuses.find(b => Number(b.bus_id) === Number(busId));
            const quick = known && cachedDrivers.length > 0 && cachedRoutes.length > 0;
            if (quick) renderBusModal({ ...known, students: null });
            loadRecords("vehicle", busId);

            const [bus] = await Promise.all([
                apiRequest(`/admin/buses/${busId}`),
                loadDriversDropdown(),
                loadRoutesDropdown()
            ]);
            if (currentViewingBusId !== busId) return;  // another bus was opened meanwhile
            if (quick && document.getElementById("busDetailsModal")?.classList.contains("hidden")) return;  // closed again
            renderBusModal(bus, quick ? known : null);
        } catch (error) {
            showToast("error", "Error", "Could not load bus details: " + error.message);
        }
    }

    // `shown` is the bus the form was first filled with: a field the admin has
    // already changed since then keeps the admin's value.
    function renderBusModal(bus, shown = null) {
        const setField = (id, value, before) => {
            const field = document.getElementById(id);
            if (field && (!shown || field.value === String(before ?? ""))) field.value = value ?? "";
        };

        document.getElementById("modalBusId").value = bus.bus_id;
        document.getElementById("modalBusTitle").textContent = `Bus ${bus.bus_number}`;
        document.getElementById("modalBusReg").textContent = bus.registration_number ? `Reg: ${bus.registration_number}` : "No registration number";

        // Editable general fields (BUG-008)
        setField("modalEditBusNumber", bus.bus_number, shown?.bus_number);
        setField("modalEditBusReg", bus.registration_number, shown?.registration_number);
        setField("modalEditBusStatus", bus.status || "active", shown?.status || "active");
        setField("modalEditBusGender", bus.gender_restriction, shown?.gender_restriction);
        setField("modalEditBusSeats", bus.capacity, shown?.capacity);

        const badge = document.getElementById("modalBusStatusBadge");
        if (badge) {
            badge.className = `px-2.5 py-1 rounded-full text-xs font-black inline-flex items-center gap-1.5 ${bus.trip_status === 'active' ? 'bg-ok/10 text-ok' : 'bg-surface text-ink-muted border border-line'}`;
            badge.innerHTML = bus.trip_status === 'active' ? '<span class="w-1.5 h-1.5 rounded-full bg-ok inline-block shrink-0"></span>On a trip' : 'Not running';
        }

        document.getElementById("modalBusStudentCount").textContent = bus.student_count || 0;
        document.getElementById("modalBusTravellingCount").textContent = bus.travelling_today_count || 0;

        document.getElementById("modalBusDriverName").textContent = bus.driver_name || "Unassigned";
        document.getElementById("modalBusDriverPhone").textContent = bus.driver_phone ? bus.driver_phone : "";
        setField("modalBusDriverSelect", bus.driver_id, shown?.driver_id);
        const openDriver = document.getElementById("modalBusOpenDriver");
        openDriver.classList.toggle("hidden", !bus.driver_id);
        openDriver.onclick = () => openDriverModal(bus.driver_id);

        document.getElementById("modalBusRouteName").textContent = bus.route_name || "Unassigned";
        setField("modalBusRouteSelect", bus.route_id, shown?.route_id);

        // Render Assigned Students List
        const studentsContainer = document.getElementById("modalBusStudentsList");
        const students = bus.students || [];
        if (bus.students === null) {
            studentsContainer.innerHTML = `<div class="p-3 text-center text-slate-400">Loading students...</div>`;
        } else if (students.length === 0) {
            studentsContainer.innerHTML = `<div class="p-3 text-center text-slate-400">No students assigned to this bus.</div>`;
        } else {
            studentsContainer.innerHTML = students.map(s => `
                <div class="py-1.5 flex items-center justify-between gap-2">
                    <span class="font-bold text-slate-900">${escapeHtml(s.name)} (${escapeHtml(s.roll_number)})</span>
                    <span class="text-[11px] text-slate-500 font-semibold">${escapeHtml(s.stop_name || 'No Stop')}</span>
                </div>
            `).join("");
        }

        // Hook Save General Props Button (BUG-008)
        const btnGeneral = document.getElementById("btnSaveBusGeneralProps");
        if (btnGeneral) {
            btnGeneral.onclick = () => submitUpdateBusGeneralProps(bus.bus_id);
        }

        // Hook Driver and Route Save Buttons
        const btnDriver = document.getElementById("btnSaveBusDriver");
        if (btnDriver) {
            btnDriver.onclick = async () => {
                const newDriverId = document.getElementById("modalBusDriverSelect").value;
                try {
                    const saved = await apiRequest(`/admin/buses/${bus.bus_id}/assign-driver`, {
                        method: "POST",
                        body: { driver_id: newDriverId ? parseInt(newDriverId) : null }
                    });
                    showSaved(saved, "Driver Updated", newDriverId ? `Assigned driver to Bus ${bus.bus_number}` : `Bus ${bus.bus_number} has no driver now`);
                    openBusModal(bus.bus_id);
                    loadBuses();
                } catch (e) {
                    showToast("error", "Failed", e.message);
                }
            };
        }

        const btnRoute = document.getElementById("btnSaveBusRoute");
        if (btnRoute) {
            btnRoute.onclick = async () => {
                const newRouteId = document.getElementById("modalBusRouteSelect").value;
                try {
                    await apiRequest(`/admin/buses/${bus.bus_id}/assign-route`, {
                        method: "POST",
                        body: { route_id: newRouteId ? parseInt(newRouteId) : null }
                    });
                    showToast("success", "Route Updated", `Assigned route to Bus ${bus.bus_number}`);
                    openBusModal(bus.bus_id);
                    loadBuses();
                } catch (e) {
                    showToast("error", "Failed", e.message);
                }
            };
        }

        document.getElementById("busDetailsModal")?.classList.remove("hidden");
    }

    async function submitUpdateBusGeneralProps(busId) {
        const busNumber = document.getElementById("modalEditBusNumber")?.value.trim();
        const regNumber = document.getElementById("modalEditBusReg")?.value.trim();
        const status = document.getElementById("modalEditBusStatus")?.value;
        const genderRestriction = document.getElementById("modalEditBusGender")?.value || null;
        const seats = document.getElementById("modalEditBusSeats");

        if (!busNumber) {
            showToast("error", "Validation", "Bus Number is required.");
            return;
        }
        if (seats && !seats.reportValidity()) return;

        try {
            await apiRequest(`/admin/buses/${busId}`, {
                method: "PATCH",
                body: {
                    bus_number: busNumber,
                    registration_number: regNumber,
                    status: status,
                    gender_restriction: genderRestriction,
                    capacity: seatsFrom(seats)
                }
            });
            showToast("success", "Bus Updated", `Bus ${busNumber} properties updated successfully.`);
            openBusModal(busId);
            loadBuses();
        } catch (error) {
            showToast("error", "Update Failed", error.message);
        }
    }

    function replaceCurrentBus() {
        if (!currentViewingBusId) return;
        const busId = currentViewingBusId;
        document.getElementById("busDetailsModal")?.classList.add("hidden");
        unlockScroll();
        openBusReplacement(busId);
    }

    // Announcements, ready to move this bus's students to another bus.
    async function openBusReplacement(busId) {
        const template = document.getElementById("announcementTemplateSelect");
        if (template) template.value = "TEMPLATE_B";
        showSection("notifications");
        await composerReady;  // it rebuilds the fields once the bus list is in
        const source = document.getElementById("annFieldSourceBus");
        if (!source) return;
        source.value = String(busId);
        previewAnnouncementText();
        calculateAffectedStudents();
    }

    async function submitAddBus(event) {
        event.preventDefault();
        const form = event.target;
        const busNumber = form.bus_number.value.trim();
        const regNumber = form.registration_number.value.trim();
        const driverId = form.driver_id.value ? parseInt(form.driver_id.value) : null;
        const routeId = form.route_id.value ? parseInt(form.route_id.value) : null;
        const genderRestriction = form.gender_restriction ? form.gender_restriction.value || null : null;

        try {
            const saved = await apiRequest("/admin/buses", {
                method: "POST",
                body: {
                    bus_number: busNumber,
                    registration_number: regNumber,
                    driver_id: driverId,
                    route_id: routeId,
                    status: "active",
                    gender_restriction: genderRestriction,
                    capacity: seatsFrom(form.capacity)
                }
            });
            showSaved(saved, "Bus Added", `Bus ${busNumber} registered successfully.`);
            document.getElementById("addBusModal")?.classList.add("hidden");
            form.reset();
            loadBuses();
            loadDashboard();
        } catch (error) {
            showToast("error", "Failed to Add Bus", error.message);
        }
    }

    async function deleteBus(busId, busNumber) {
        const confirmed = await confirm(`Are you sure you want to delete Bus ${busNumber}? Students assigned will be unassigned.`);
        if (!confirmed) return;
        try {
            await apiRequest(`/admin/buses/${busId}`, { method: "DELETE" });
            showToast("info", "Bus Deleted", `Bus ${busNumber} removed.`);
            loadBuses();
            loadDashboard();
        } catch (error) {
            showToast("error", "Delete Failed", error.message);
        }
    }

    // =========================================================================
    // 3. DRIVER MANAGEMENT
    // =========================================================================

    async function loadDrivers() {
        const container = document.getElementById("driversList");
        if (!container) return;

        try {
            const data = await loadList(container, "/admin/drivers", `<div class="p-8 text-center text-xs text-slate-400">Loading drivers...</div>`, loadDrivers);
            cachedDrivers = data.drivers || [];
            renderDriversList(cachedDrivers);
        } catch (error) {
            container.innerHTML = `<div class="p-8 text-center text-xs text-red-500">Failed to load drivers: ${escapeHtml(error.message)}</div>`;
        }
    }

    function renderDriversList(drivers) {
        const container = document.getElementById("driversList");
        if (!container) return;

        if (drivers.length === 0) {
            container.innerHTML = `<div class="kx-empty-card text-xs text-slate-400 col-span-full">No drivers registered. Click "Add Driver" to create one.</div>`;
            return;
        }

        container.innerHTML = drivers.map(d => `
            <div class="kx-card kx-card-interactive p-4 flex flex-col justify-between" onclick="window.KambusAdmin.openDriverModal(${idArg(d.driver_id)})">
                <div>
                    <div class="flex items-start justify-between gap-2">
                        <div>
                            <span class="text-base font-black text-slate-900">${escapeHtml(d.name || 'Driver')}</span>
                            <p class="text-[11px] font-mono font-bold text-brand uppercase">${escapeHtml(d.driver_code)}</p>
                        </div>
                        <span class="px-2.5 py-0.5 rounded-full text-[10px] font-black inline-flex items-center gap-1 ${d.is_online ? 'bg-ok/10 text-ok' : 'bg-surface text-ink-muted border border-line'}">
                            ${d.is_online ? '<span class="w-1.5 h-1.5 rounded-full bg-ok inline-block shrink-0"></span>Online' : 'Offline'}
                        </span>
                    </div>

                    <div class="mt-3.5 space-y-1.5 text-xs text-slate-600">
                        <p class="inline-flex items-center gap-1.5"><svg class="w-3.5 h-3.5 text-ink-muted shrink-0"><use href="icons.svg#icon-phone"/></svg> <strong>${escapeHtml(d.phone || '-')}</strong></p>
                        <p>Assigned: <strong>${escapeHtml(d.bus_number ? `Bus ${d.bus_number}` : 'Unassigned')}</strong></p>
                        <p>Route: <strong>${escapeHtml(d.route_name || '-')}</strong></p>
                        ${(d.complaints_count || 0) > 0 ? `
                            <p class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-lg bg-warn/10 border border-warn/20 text-warn font-bold text-[11px] mt-1">
                                <svg class="w-4 h-4 shrink-0 text-warn inline mr-1" aria-hidden="true"><use href="icons.svg#icon-alert"/></svg> ${d.complaints_count} ${d.complaints_count === 1 ? 'Complaint' : 'Complaints'}
                            </p>
                        ` : ''}
                    </div>
                </div>

                <div class="pt-3.5 mt-3.5 border-t border-slate-100 flex items-center justify-between text-xs">
                    <span class="text-slate-400 text-[11px]">License: ${escapeHtml(d.license_number || 'N/A')}</span>
                    <div class="flex items-center gap-1">
                        <button type="button" onclick="event.stopPropagation(); window.KambusAdmin.openEditDriverModal(${idArg(d.driver_id)})" class="text-slate-400 hover:text-brand p-1 transition" title="Edit Driver">
                            <svg class="w-4 h-4 shrink-0" aria-hidden="true"><use href="icons.svg#icon-pen"/></svg>
                        </button>
                        <button type="button" onclick="event.stopPropagation(); window.KambusAdmin.deleteDriver(${idArg(d.driver_id)}, ${jsArg(d.name || d.driver_code)})" class="text-slate-500 hover:text-danger p-1 transition" title="Delete Driver">
                            <svg class="w-4 h-4 shrink-0" aria-hidden="true"><use href="icons.svg#icon-trash"/></svg>
                        </button>
                    </div>
                </div>
            </div>
        `).join("");
    }

    let viewingDriverId = null;

    async function openDriverModal(driverId) {
        viewingDriverId = driverId;
        try {
            // Open at once with what the list knows; the trip history follows.
            const known = cachedDrivers.find(d => Number(d.driver_id) === Number(driverId));
            if (known) renderDriverModal(driverId, { ...known, trip_history: null });
            loadRecords("driver", driverId);

            const driver = await apiRequest(`/admin/drivers/${driverId}`);
            if (viewingDriverId !== driverId) return;
            if (known && document.getElementById("driverDetailsModal")?.classList.contains("hidden")) return;
            renderDriverModal(driverId, driver);
        } catch (e) {
            showToast("error", "Error", "Could not load driver details: " + e.message);
        }
    }

    function renderDriverModal(driverId, driver) {
        document.getElementById("modalDriverName").textContent = driver.name || "Driver Profile";
        document.getElementById("modalDriverCode").textContent = `Code: ${driver.driver_code}`;
        document.getElementById("modalDriverPhone").textContent = driver.phone || "No phone";
        document.getElementById("modalDriverBus").textContent = driver.bus_number ? `Assigned to Bus ${driver.bus_number} (${driver.route_name || 'No route'})` : "No Bus Assigned";

        document.getElementById("modalDriverLicense").textContent = `Licence: ${driver.license_number || "not entered"}`;
        const openBus = document.getElementById("modalDriverOpenBus");
        openBus.classList.toggle("hidden", !driver.bus_id);
        openBus.onclick = () => {
            document.getElementById("driverDetailsModal").classList.add("hidden");  // it lies above the bus window
            openBusModal(driver.bus_id);
        };

        const editBtn = document.getElementById("modalEditDriverBtn");
        if (editBtn) {
            editBtn.onclick = () => {
                document.getElementById("driverDetailsModal")?.classList.add("hidden");
                openEditDriverModal(driverId);
            };
        }

        // Trip history
        const tripsContainer = document.getElementById("modalDriverTrips");
        const trips = driver.trip_history || [];
        if (driver.trip_history === null) {
            tripsContainer.innerHTML = `<div class="p-3 text-center text-slate-400">Loading trips...</div>`;
        } else if (trips.length === 0) {
            tripsContainer.innerHTML = `<div class="p-3 text-center text-slate-400">No recorded trips.</div>`;
        } else {
            tripsContainer.innerHTML = trips.map(t => `
                <div class="p-2.5 flex items-center justify-between gap-2">
                    <div>
                        <span class="font-bold text-slate-800">Trip #${escapeHtml(t.trip_id)}</span>
                        <p class="text-[11px] text-slate-400">${formatDateTime(t.started_at)}</p>
                    </div>
                    <span class="flex items-center gap-2 shrink-0">
                        <span class="px-2 py-0.5 rounded text-[10px] font-bold ${t.status === 'completed' ? 'bg-slate-100 text-slate-700' : 'bg-ok/10 text-ok'}">
                            ${escapeHtml(t.status.toUpperCase())}
                        </span>
                        ${replayButton(t.trip_id)}
                    </span>
                </div>
            `).join("");
        }

        document.getElementById("driverDetailsModal")?.classList.remove("hidden");
    }

    async function openEditDriverModal(driverId) {
        try {
            let driver = cachedDrivers.find(d => d.driver_id === driverId);
            if (!driver || !driver.phone) {
                driver = await apiRequest(`/admin/drivers/${driverId}`);
            }

            document.getElementById("editDriverId").value = driver.driver_id || driverId;
            document.getElementById("editDriverName").value = driver.name || "";
            document.getElementById("editDriverCode").value = driver.driver_code || "";
            document.getElementById("editDriverPhone").value = driver.phone || "";
            document.getElementById("editDriverPassword").value = "";
            document.getElementById("editDriverLicense").value = driver.license_number || "";

            document.getElementById("editDriverModal")?.classList.remove("hidden");
        } catch (e) {
            showToast("error", "Error", "Could not load driver details for editing: " + e.message);
        }
    }

    async function submitEditDriver(event) {
        event.preventDefault();
        const form = event.target;
        const driverId = form.driver_id.value;
        const name = form.name.value.trim();
        const driverCode = form.driver_code.value.trim().toUpperCase();
        const phone = form.phone.value.trim();
        const password = form.password.value;
        const licenseNumber = form.license_number.value.trim();

        const body = {
            name,
            driver_code: driverCode,
            phone,
            license_number: licenseNumber || null
        };
        if (password) {
            body.password = password;
        }

        try {
            await apiRequest(`/admin/drivers/${driverId}`, {
                method: "PATCH",
                body
            });
            showToast("success", "Driver Updated", `Driver ${name} (${driverCode}) updated.`);
            document.getElementById("editDriverModal")?.classList.add("hidden");
            form.reset();
            loadDrivers();
            loadDriversDropdown();
            loadDashboard();
        } catch (error) {
            showToast("error", "Update Failed", error.message);
        }
    }

    async function submitAddDriver(event) {
        event.preventDefault();
        const form = event.target;
        const name = form.name.value.trim();
        const driverCode = form.driver_code.value.trim().toUpperCase();
        const phone = form.phone.value.trim();
        const password = form.password.value;
        const licenseNumber = form.license_number.value.trim();

        try {
            await apiRequest("/admin/drivers", {
                method: "POST",
                body: {
                    name,
                    driver_code: driverCode,
                    phone,
                    password,
                    license_number: licenseNumber
                }
            });
            showToast("success", "Driver Registered", `Driver ${name} (${driverCode}) created.`);
            document.getElementById("addDriverModal")?.classList.add("hidden");
            form.reset();
            loadDrivers();
            loadDashboard();
        } catch (error) {
            showToast("error", "Failed to Add Driver", error.message);
        }
    }

    async function deleteDriver(driverId, name) {
        const confirmed = await confirm(`Are you sure you want to remove driver ${name}?`);
        if (!confirmed) return;
        try {
            await apiRequest(`/admin/drivers/${driverId}`, { method: "DELETE" });
            showToast("info", "Driver Removed", `Driver ${name} deleted.`);
            loadDrivers();
            loadDashboard();
        } catch (error) {
            showToast("error", "Delete Failed", error.message);
        }
    }

    // =========================================================================
    // 4. STUDENT MANAGEMENT
    // =========================================================================

    async function loadStudents() {
        const container = document.getElementById("studentsList");
        if (!container) return;
        // Only for a college's own admin, as on the server.
        document.getElementById("studentFileButtons")?.classList.toggle("hidden", isSuperAdmin());

        if (isPlatformSuperAdmin() && !getSelectedCampusId()) {
            cachedStudents = [];
            container.innerHTML = `<div class="p-8 text-center text-xs text-amber-800 bg-amber-50/60 border border-amber-200/80 rounded-xl font-semibold">No campus selected. Please select a campus from the top navigation to view student records.</div>`;
            return;
        }

        const search = document.getElementById("studentSearchInput")?.value.trim();
        const statusFilter = document.getElementById("studentFilterStatus")?.value || "active";
        const busId = document.getElementById("studentFilterBus")?.value;
        const travelling = document.getElementById("studentFilterTravelling")?.value;
        const reallocated = document.getElementById("studentFilterReallocated")?.value;

        let query = "/admin/students?";
        const params = [];
        if (statusFilter) params.push(`status=${encodeURIComponent(statusFilter)}`);
        if (search) params.push(`search=${encodeURIComponent(search)}`);
        if (busId) params.push(`bus_id=${busId}`);
        if (travelling) params.push(`travelling=${travelling}`);
        if (reallocated) params.push(`reallocated=${reallocated}`);
        query += params.join("&");

        try {
            const data = await loadList(container, query, null, loadStudents);
            const students = data.students || [];
            cachedStudents = students;

            if (students.length === 0) {
                container.innerHTML = `<div class="kx-empty-card text-xs text-slate-400">No students match these filters</div>`;
                return;
            }

            container.innerHTML = `
                <div class="kx-table-card">
                    <div class="overflow-x-auto">
                        <table class="students-table w-full text-left text-xs border-collapse whitespace-nowrap">
                            <thead>
                                <tr>
                                    <th class="w-10 text-center">
                                        <label class="kx-check-hit" title="Select All Students">
                                            <input type="checkbox" id="selectAllStudentsCheckbox" onchange="window.KambusAdmin.toggleSelectAllStudents(this.checked)" class="rounded cursor-pointer" style="border-color: var(--border);" aria-label="Select all students">
                                        </label>
                                    </th>
                                    <th class="p-3.5">Student</th>
                                    <th class="p-3.5">Roll No</th>
                                    <th class="p-3.5">Department</th>
                                    <th class="p-3.5">Gender</th>
                                    <th class="p-3.5">Assigned Bus</th>
                                    <th class="p-3.5">Assigned Stop</th>
                                    <th class="p-3.5">Today Status</th>
                                    <th class="p-3.5 text-right">Actions</th>
                                </tr>
                            </thead>
                            <tbody>
                                ${students.map(s => `
                                    <tr>
                                        <td class="w-10 text-center" onclick="event.stopPropagation()">
                                            <label class="kx-check-hit">
                                                <input type="checkbox" class="student-select-chk rounded cursor-pointer" data-student-id="${escapeHtml(s.student_id)}" ${selectedStudentIds.has(s.student_id) ? 'checked' : ''} onchange="window.KambusAdmin.toggleStudentSelect(${idArg(s.student_id)}, this.checked)" style="border-color: var(--border);" aria-label="Select ${escapeHtml(s.name)}">
                                            </label>
                                        </td>
                                        <td class="p-3.5">
                                            <span class="font-bold" style="color: var(--text);">${escapeHtml(s.name)}</span>
                                            ${s.is_active === false ? '<span class="badge-pill badge-pill-danger ml-1.5" style="font-size: 10px; padding: 1px 6px;">Deactivated</span>' : ''}
                                            ${unfinishedNote(s)}
                                            <p class="text-[11px] font-mono" style="color: var(--text-muted);">${escapeHtml(s.phone)}</p>
                                            ${studentEmailLine(s)}
                                        </td>
                                        <td class="p-3.5 font-mono font-bold uppercase" style="color: var(--navy-700);">${escapeHtml(s.roll_number)}</td>
                                        <td class="p-3.5 font-medium" style="color: var(--text);">${escapeHtml(s.department || '-')}</td>
                                        <td class="p-3.5 capitalize font-medium" style="color: var(--text);">${escapeHtml(s.gender || '-')}</td>
                                        <td class="p-3.5">
                                            ${s.bus_number ? `<span class="badge-pill badge-pill-info">Bus ${escapeHtml(s.bus_number)}</span>` : '<span style="color: var(--text-muted); opacity: 0.6;">Unassigned</span>'}
                                            ${busTodayNote(s)}
                                        </td>
                                        <td class="p-3.5">
                                            ${s.stop_name ? `
                                                <div>
                                                    <span class="font-medium" style="color: var(--text);">${escapeHtml(s.stop_name)}</span>
                                                    ${s.is_reallocated ? `
                                                        <div class="mt-0.5">
                                                            <span class="badge-pill inline-flex items-center gap-1 font-semibold" style="background-color: #FBF1DC; color: #8A5F0A; border: 1px solid #E8B04A; font-size: 10px; padding: 2px 6px;">
                                                                <svg class="w-2.5 h-2.5 fill-current shrink-0" viewBox="0 0 16 16"><path d="M8 1a7 7 0 100 14A7 7 0 008 1zm0 2.5a.75.75 0 01.75.75v4a.75.75 0 01-1.5 0v-4A.75.75 0 018 3.5zm0 8a1 1 0 110-2 1 1 0 010 2z"/></svg>
                                                                Extra Pickup ${s.source_bus_number ? `(From Bus ${escapeHtml(s.source_bus_number)})` : ''}
                                                            </span>
                                                        </div>
                                                    ` : ''}
                                                </div>
                                            ` : '<span style="color: var(--text-muted); opacity: 0.6;">No Stop</span>'}
                                        </td>
                                        <td class="p-3.5">
                                            <span class="badge-pill ${s.travelling_today ? 'badge-pill-success' : 'badge-pill-danger'}">
                                                ${s.travelling_today ? 'Travelling' : 'Not Travelling'}
                                            </span>
                                        </td>
                                        <td class="p-3.5 text-right space-x-1">
                                            <button type="button" onclick="window.KambusAdmin.openStudentFees(${Number(s.student_id)}, ${jsArg(s.name)}, ${jsArg(s.roll_number)})" class="btn-secondary" style="padding: 4px 10px; font-size: 11px;">
                                                Fees
                                            </button>
                                            ${s.is_active === false ? `
                                                <button type="button" onclick="window.KambusAdmin.reactivateStudent(${Number(s.student_id)}, ${jsArg(s.roll_number)})" class="btn-secondary" style="padding: 4px 10px; font-size: 11px; border-color: #256B4C; color: #256B4C; background-color: #E4F2EB;" title="Reactivate Student">
                                                    Reactivate
                                                </button>
                                                <button type="button" onclick="window.KambusAdmin.permanentlyDeleteStudent(${Number(s.student_id)}, ${jsArg(s.roll_number)})" class="btn-secondary" style="padding: 4px 10px; font-size: 11px; border-color: #B02A34; color: #B02A34; background-color: #FBE6E7;" title="Permanent Delete">
                                                    Permanent Delete
                                                </button>
                                            ` : `
                                                <button type="button" onclick="window.KambusAdmin.openEditStudentModal(${Number(s.student_id)})" class="btn-secondary" style="padding: 4px 10px; font-size: 11px;">
                                                    Edit
                                                </button>
                                                ${s.is_reallocated ? `
                                                    ${s.source_bus_id ? `
                                                        <button type="button" onclick="window.KambusAdmin.revertStudentToOriginal(${idArg(s.student_id)})" class="btn-secondary" style="padding: 4px 10px; font-size: 11px; border-color: #4A6F79; color: #4A6F79; background-color: #E8EFF1;" title="One-click revert back to original Bus ${escapeHtml(s.source_bus_number || s.source_bus_id)} and stop">
                                                            Revert
                                                        </button>
                                                    ` : ''}
                                                    <button type="button" onclick="window.KambusAdmin.openNormalizeStopModal(${idArg(s.student_id)}, ${jsArg(s.name)}, ${idArg(s.bus_id)}, ${idArg(s.stop_id)})" class="btn-secondary" style="padding: 4px 10px; font-size: 11px; border-color: #E8B04A; color: #8A5F0A; background-color: #FBF1DC;" title="Revert to original or assign a different stop on this bus route">
                                                        Normalize
                                                    </button>
                                                ` : `
                                                    <button type="button" onclick="window.KambusAdmin.openAssignStudentModal(${idArg(s.student_id)}, ${jsArg(s.name)}, ${idArg(s.bus_id)}, ${idArg(s.stop_id)})" class="btn-secondary" style="padding: 4px 10px; font-size: 11px;">
                                                        Assign
                                                    </button>
                                                `}
                                                <button type="button" onclick="window.KambusAdmin.deleteStudent(${idArg(s.student_id)}, ${jsArg(s.roll_number)})" class="p-1 hover:text-danger transition inline-flex items-center" title="Deactivate Student" style="color: var(--text-muted);">
                                                    <svg class="w-4 h-4 shrink-0" aria-hidden="true"><use href="icons.svg#icon-trash"/></svg>
                                                </button>
                                            `}
                                        </td>
                                    </tr>
                                `).join("")}
                            </tbody>
                        </table>
                    </div>
                </div>
            `;
            updateBulkStudentToolbar();
        } catch (error) {
            container.innerHTML = `<div class="p-8 text-center text-xs text-red-500">Failed to load students: ${escapeHtml(error.message)}</div>`;
        }
    }

    // Registered in the student app, but never typed the code from the email.
    function unfinishedNote(s) {
        return s.registration_unfinished ? '<span class="badge-pill inline-flex font-semibold ml-1.5" style="background-color: #FBF1DC; color: #8A5F0A; font-size: 10px; padding: 1px 6px;">Registration not finished</span>' : "";
    }

    /** Without an address "Forgot password" cannot reach the student. An older server says nothing about it. */
    function studentEmailLine(s) {
        if (s.email) return `<p class="text-[11px]" style="color: var(--text-muted);">${escapeHtml(s.email)}</p>`;
        return s.email === null ? '<span class="badge-pill inline-flex font-semibold" style="background-color: #FBF1DC; color: #8A5F0A; font-size: 10px; padding: 1px 6px;">No email saved</span>' : "";
    }

    function toggleStudentSelect(studentId, isChecked) {
        if (isChecked) {
            selectedStudentIds.add(studentId);
        } else {
            selectedStudentIds.delete(studentId);
        }
        updateBulkStudentToolbar();
    }

    function toggleSelectAllStudents(isChecked) {
        if (isChecked) {
            cachedStudents.forEach(s => selectedStudentIds.add(s.student_id));
        } else {
            selectedStudentIds.clear();
        }
        document.querySelectorAll(".student-select-chk").forEach(chk => {
            chk.checked = isChecked;
        });
        updateBulkStudentToolbar();
    }

    function clearStudentSelection() {
        selectedStudentIds.clear();
        const masterChk = document.getElementById("selectAllStudentsCheckbox");
        if (masterChk) masterChk.checked = false;
        document.querySelectorAll(".student-select-chk").forEach(chk => {
            chk.checked = false;
        });
        updateBulkStudentToolbar();
    }

    function updateBulkStudentToolbar() {
        const toolbar = document.getElementById("bulkStudentToolbar");
        const countEl = document.getElementById("bulkStudentCount");
        const masterChk = document.getElementById("selectAllStudentsCheckbox");
        const count = selectedStudentIds.size;

        if (masterChk && cachedStudents.length > 0) {
            masterChk.checked = count > 0 && count === cachedStudents.length;
            masterChk.indeterminate = count > 0 && count < cachedStudents.length;
        }

        if (toolbar) {
            if (count > 0) {
                toolbar.classList.remove("hidden");
                if (countEl) countEl.textContent = `${count} student${count === 1 ? '' : 's'} selected`;
            } else {
                toolbar.classList.add("hidden");
            }
        }
    }

    async function openBulkAssignBusModal() {
        if (selectedStudentIds.size === 0) {
            showToast("warning", "No Selection", "Please select at least one student to reassign.");
            return;
        }

        const countEl = document.getElementById("bulkAssignStudentCount");
        if (countEl) countEl.textContent = selectedStudentIds.size;

        const subtitleEl = document.getElementById("bulkAssignSubtitle");
        if (subtitleEl) subtitleEl.textContent = `Reassigning ${selectedStudentIds.size} student${selectedStudentIds.size === 1 ? '' : 's'} to a target bus`;

        const alertEl = document.getElementById("bulkAssignResultAlert");
        if (alertEl) {
            alertEl.className = "hidden p-3 rounded-lg border text-xs";
            alertEl.innerHTML = "";
        }

        const busSelect = document.getElementById("bulkAssignBusSelect");
        if (busSelect) {
            busSelect.innerHTML = `<option value="">Loading buses...</option>`;
            try {
                if (cachedBuses.length === 0) {
                    const data = await cachedGet("/admin/buses");
                    cachedBuses = data.buses || [];
                }
                const activeBuses = cachedBuses.filter(b => b.is_active !== false && b.status !== "inactive");
                if (activeBuses.length === 0) {
                    busSelect.innerHTML = `<option value="">No active buses available</option>`;
                } else {
                    busSelect.innerHTML = `<option value="">Choose Target Bus</option>` + activeBuses.map(b => {
                        let restrLabel = "Mixed / Unrestricted";
                        if (b.gender_restriction === "girls_only") restrLabel = "Girls Only";
                        else if (b.gender_restriction === "boys_only") restrLabel = "Boys Only";
                        return `<option value="${escapeHtml(b.bus_id)}">Bus ${escapeHtml(b.bus_number)} (${escapeHtml(b.route_name || 'No Route')}) — [${restrLabel}]</option>`;
                    }).join("");
                }
            } catch (err) {
                busSelect.innerHTML = `<option value="">Error loading buses</option>`;
            }
        }

        const previewContainer = document.getElementById("bulkAssignStudentsPreview");
        if (previewContainer) {
            const selectedStudents = cachedStudents.filter(s => selectedStudentIds.has(s.student_id));
            previewContainer.innerHTML = selectedStudents.map(s => `
                <div class="py-1.5 flex items-center justify-between gap-2">
                    <div class="flex items-center gap-1.5 min-w-0">
                        <span class="font-bold text-slate-900 truncate">${escapeHtml(s.name)}</span>
                        <span class="font-mono text-[10px] text-brand uppercase font-bold shrink-0">${escapeHtml(s.roll_number)}</span>
                    </div>
                    <div class="flex items-center gap-1.5 shrink-0">
                        <span class="px-1.5 py-0.5 rounded text-[10px] font-semibold ${s.gender === 'female' ? 'bg-pink-50 text-pink-700' : s.gender === 'male' ? 'bg-blue-50 text-blue-700' : 'bg-slate-100 text-slate-600'}">${escapeHtml(s.gender || 'unspecified')}</span>
                        <span class="text-slate-400 text-[10px]">${s.bus_number ? `Bus ${escapeHtml(s.bus_number)}` : 'Unassigned'}</span>
                    </div>
                </div>
            `).join("");
        }

        document.getElementById("bulkAssignBusModal")?.classList.remove("hidden");
    }

    async function submitBulkAssignBus(event) {
        event.preventDefault();
        const busSelect = document.getElementById("bulkAssignBusSelect");
        const busId = busSelect?.value;
        const submitBtn = document.getElementById("btnSubmitBulkAssign");
        const alertEl = document.getElementById("bulkAssignResultAlert");

        if (!busId) {
            showToast("warning", "Select Bus", "Please choose a target bus.");
            return;
        }

        if (selectedStudentIds.size === 0) {
            showToast("warning", "No Selection", "No students selected.");
            return;
        }

        const studentIds = Array.from(selectedStudentIds);
        try {
            if (submitBtn) {
                submitBtn.disabled = true;
                submitBtn.textContent = "Reassigning...";
            }
            if (alertEl) {
                alertEl.classList.add("hidden");
                alertEl.innerHTML = "";
            }

            const res = await moveKeepingStops("/admin/students/bulk-reassign-bus", "POST", { student_ids: studentIds, bus_id: parseInt(busId) });
            if (!res) return;

            if (res.failure_count === 0) {
                showToast("success", "Bulk Reassignment Complete", `${res.success_count} student${res.success_count === 1 ? '' : 's'} assigned to Bus ${res.target_bus_number}.`);
                document.getElementById("bulkAssignBusModal")?.classList.add("hidden");
                clearStudentSelection();
                loadStudents();
            } else {
                const failDetails = res.failed.map(f => `<li><strong>${escapeHtml(f.name)} (${escapeHtml(f.roll_number)})</strong>: ${escapeHtml(f.reason)}</li>`).join("");
                if (alertEl) {
                    alertEl.className = "p-3 rounded-lg border text-xs bg-amber-50 text-amber-900 border-amber-200 block space-y-1.5";
                    alertEl.innerHTML = `
                        <div class="font-bold flex items-center gap-1.5">
                            <svg class="w-4 h-4 text-warn shrink-0" aria-hidden="true"><use href="icons.svg#icon-alert"/></svg>
                            <span>${res.success_count} succeeded, ${res.failure_count} skipped due to restrictions:</span>
                        </div>
                        <ul class="list-disc pl-4 space-y-1 text-[11px] text-amber-800">
                            ${failDetails}
                        </ul>
                    `;
                }
                showToast("warning", "Partial Reassignment", `${res.success_count} student(s) reassigned, ${res.failure_count} skipped.`);
                clearStudentSelection();
                loadStudents();
            }
        } catch (e) {
            if (alertEl) {
                alertEl.className = "p-3 rounded-lg border text-xs bg-danger/10 text-danger border-danger/20 block";
                alertEl.textContent = e.message || "Failed to reassign students";
            }
            showToast("error", "Reassignment Failed", e.message);
        } finally {
            if (submitBtn) {
                submitBtn.disabled = false;
                submitBtn.textContent = "Apply Reassignment";
            }
        }
    }

    function onAssignBusChanged() {
        const busSelect = document.getElementById("assignStudentBusSelect");
        const stopSelect = document.getElementById("assignStudentStopSelect");
        if (!busSelect || !stopSelect) return;
        fillStopsOfBus(busSelect.value, stopSelect, document.getElementById("assignStudentNewStop"), assignStopNow);
    }

    // The saved stop of the student in the Assign window: { id, name } or null.
    let assignStopNow = null;

    // Moves students to another bus with their old stop. A stop the new route lacks
    // is added to it after a yes; after a no nothing changes and the answer is null.
    async function moveKeepingStops(endpoint, method, body) {
        try {
            return await apiRequest(endpoint, { method, body: { ...body, add_missing_stops: false } });
        } catch (err) {
            const { missing_stops: missing, bus_number: bus } = err.data?.detail || {};
            if (!missing) throw err;
            const names = missing.slice(0, 6).map(m => `${m.name} (${studentCount(m.students)})`).join(", ") + (missing.length > 6 ? ` and ${missing.length - 6} more` : "");
            const one = missing.length === 1;
            if (!await confirm(`The route of Bus ${bus} does not have ${one ? "this stop" : "these stops"} yet: ${names}. Add ${one ? "it" : "them"} to the route, so that the students keep their stop?`)) return null;
            return apiRequest(endpoint, { method, body: { ...body, add_missing_stops: true } });
        }
    }

    async function openAssignStudentModal(studentId, name, currentBusId, currentStopId, isNormalize = false) {
        document.getElementById("assignStudentId").value = studentId;
        const isNormEl = document.getElementById("assignIsNormalize");
        if (isNormEl) isNormEl.value = isNormalize ? "true" : "false";
        document.getElementById("assignStudentName").textContent = `Student: ${name}`;

        const student = (cachedStudents || []).find(s => s.student_id === studentId);
        const isRealloc = isNormalize || Boolean(student && student.is_reallocated);

        const titleEl = document.getElementById("assignStudentModalTitle");
        const submitBtn = document.getElementById("assignStudentSubmitBtn");
        const noticeEl = document.getElementById("assignStudentReallocatedNotice");

        if (isRealloc) {
            if (titleEl) titleEl.textContent = "Normalize Student Stop";
            if (submitBtn) submitBtn.textContent = "Normalize Stop";
            if (noticeEl) {
                const stopRouteText = student && student.stop_route_name ? ` (${escapeHtml(student.stop_route_name)})` : "";
                const busNum = student && student.bus_number ? `Bus ${escapeHtml(student.bus_number)}` : "the assigned bus";
                const origBusLabel = student && (student.source_bus_number || student.source_bus_id)
                    ? `Bus ${escapeHtml(student.source_bus_number || student.source_bus_id)}`
                    : null;
                const origStopLabel = escapeHtml(student?.stop_name || "Original Stop");
                const revertBtnHtml = origBusLabel
                    ? `<button type="button" onclick="window.KambusAdmin.revertStudentToOriginal(${Number(studentId)})" style="width:100%;margin-top:8px;padding:8px 12px;border-radius:8px;border:none;background:#4A6F79;color:#ffffff;font-weight:700;font-size:12px;cursor:pointer;">Revert to Original (${origBusLabel} ? ${origStopLabel})</button>
                       <div style="margin-top:6px;text-align:center;font-size:10px;color:#8A5F0A;font-weight:600;">Or choose a different official stop on ${busNum} below:</div>`
                    : "";
                noticeEl.innerHTML = `<div><strong>Extra Pickup Active:</strong> Currently an extra pickup at <em>${origStopLabel}${stopRouteText}</em> on <strong>${busNum}</strong>.</div>${revertBtnHtml}`;
                noticeEl.classList.remove("hidden");
            }
        } else {
            if (titleEl) titleEl.textContent = "Assign Bus & Stop";
            if (submitBtn) submitBtn.textContent = "Save Assignment";
            if (noticeEl) noticeEl.classList.add("hidden");
        }

        await Promise.all([loadBusesDropdown(), loadStopsDropdown()]);

        assignStopNow = currentStopId ? { id: currentStopId, name: student?.stop_name } : null;
        document.getElementById("assignStudentBusSelect").value = currentBusId || "";
        document.getElementById("assignStudentStopSelect").innerHTML = "";  // forget the choice for the student before
        onAssignBusChanged();

        document.getElementById("assignStudentModal")?.classList.remove("hidden");
    }

    function openNormalizeStopModal(studentId, name, currentBusId, currentStopId) {
        openAssignStudentModal(studentId, name, currentBusId, currentStopId, true);
    }

    async function revertStudentToOriginal(studentId) {
        try {
            const res = await apiRequest(`/admin/students/${studentId}/normalize-stop`, {
                method: "POST",
                body: { revert_to_original: true }
            });
            document.getElementById("assignStudentModal")?.classList.add("hidden");
            showToast("success", "Reverted to Original", res?.message || "Student restored to their original home bus and stop.");
            loadStudents();
        } catch (e) {
            showToast("error", "Revert Failed", e.message);
        }
    }

    async function submitAssignStudent(event) {
        event.preventDefault();
        const studentId = document.getElementById("assignStudentId").value;
        const isNormalize = document.getElementById("assignIsNormalize")?.value === "true";
        const busId = document.getElementById("assignStudentBusSelect").value;
        const stopId = document.getElementById("assignStudentStopSelect").value;

        if (isNormalize && !Number(stopId)) {
            showToast("warning", "Choose a stop", "Choose a stop on the route of this bus.");
            return;
        }
        try {
            if (isNormalize) {
                await apiRequest(`/admin/students/${studentId}/normalize-stop`, {
                    method: "POST",
                    body: { stop_id: parseInt(stopId) }
                });
                showToast("success", "Student Normalized", "Student has been assigned to the route stop. The extra pickup badge has been cleared.");
            } else {
                if (stopId === "keep") {
                    if (!await moveKeepingStops(`/admin/students/${studentId}/bus`, "PATCH", { bus_id: parseInt(busId) })) return;
                } else {
                    await apiRequest(`/admin/students/${studentId}/bus`, {
                        method: "PATCH",
                        body: { bus_id: busId ? parseInt(busId) : null }
                    });
                    // Without a bus the stop stays saved, for the next bus.
                    if (busId && (stopId || assignStopNow)) {
                        await apiRequest(`/admin/students/${studentId}/stop`, {
                            method: "PATCH",
                            body: { stop_id: stopId ? parseInt(stopId) : null }
                        });
                    }
                }
                showToast("success", "Assigned", "Student bus and stop assignments updated.");
            }

            document.getElementById("assignStudentModal")?.classList.add("hidden");
            loadStudents();
        } catch (e) {
            showToast("error", isNormalize ? "Normalization Failed" : "Assignment Failed", e.message);
        }
    }

    function openEditStudentModal(studentId) {
        const student = cachedStudents.find(s => s.student_id === studentId);
        if (!student) {
            showToast("error", "Error", "Student not found. Refresh the list and try again.");
            return;
        }

        document.getElementById("editStudentId").value = student.student_id;
        document.getElementById("editStudentName").value = student.name || "";
        document.getElementById("editStudentRoll").value = student.roll_number || "";
        document.getElementById("editStudentDepartment").value = student.department || "";
        document.getElementById("editStudentPhone").value = student.phone || "";
        document.getElementById("editStudentEmail").value = student.email || "";
        document.getElementById("editStudentPassword").value = "";
        const genderEl = document.getElementById("editStudentGender");
        if (genderEl) genderEl.value = student.gender || "";

        document.getElementById("editStudentModal")?.classList.remove("hidden");
    }

    async function submitEditStudent(event) {
        event.preventDefault();
        const form = event.target;
        const studentId = form.elements.student_id.value;
        const name = form.elements.name.value.trim();
        const rollNumber = form.elements.roll_number.value.trim().toUpperCase();
        const department = form.elements.department.value.trim();
        const phone = form.elements.phone.value.trim();
        const password = form.elements.password.value;
        const gender = form.elements.gender ? form.elements.gender.value : null;

        const body = { name, roll_number: rollNumber, department, phone, email: form.elements.email.value.trim(), gender: gender || null };
        if (password) {
            body.password = password;
        }

        try {
            await apiRequest(`/admin/students/${studentId}`, {
                method: "PATCH",
                body
            });
            showToast("success", "Student Updated", `Student ${rollNumber} updated.`);
            document.getElementById("editStudentModal")?.classList.add("hidden");
            form.reset();
            loadStudents();
        } catch (e) {
            showToast("error", "Update Failed", e.message);
        }
    }

    async function submitAddStudent(event) {
        event.preventDefault();
        const form = event.target;
        const name = form.name.value.trim();
        const rollNumber = form.roll_number.value.trim().toUpperCase();
        const gender = form.gender ? form.gender.value : null;
        const department = form.department.value.trim();
        const phone = form.phone.value.trim();
        const password = form.password.value;
        const busId = form.bus_id.value ? parseInt(form.bus_id.value) : null;
        const stopId = form.stop_id.value ? parseInt(form.stop_id.value) : null;
        const feePlanId = form.fee_plan_id.value;
        const bus = busId ? cachedBuses.find(b => b.bus_id === busId) : null;

        if (bus?.capacity && bus.registered_count >= bus.capacity && !await confirm(`Bus ${bus.bus_number} is full: ${studentCount(bus.registered_count)} for ${bus.capacity} seats. Add this student anyway?`)) return;
        try {
            const created = await apiRequest("/admin/students", {
                method: "POST",
                body: {
                    name,
                    roll_number: rollNumber,
                    gender,
                    department,
                    phone,
                    email: form.email.value.trim() || null,
                    password,
                    bus_id: busId,
                    stop_id: stopId,
                    ...(feePlanId ? { fee_plan_id: Number(feePlanId), fee_due_date: form.fee_due_date.value } : {})
                }
            });
            document.getElementById("addStudentModal")?.classList.add("hidden");
            form.reset();
            if (created.fee) {
                feesById.set(created.fee.id, created.fee);
                openFeePayment(created.fee.id, true);
            } else {
                showToast("success", "Student Created", `Student ${rollNumber} created.`);
            }
            loadStudents();
            loadDashboard();
        } catch (e) {
            showToast("error", "Failed to Add Student", e.message);
        }
    }

    async function deleteStudent(studentId, rollNumber) {
        const confirmed = await confirm(
            `Deactivate student ${rollNumber}? They will be removed from active lists and blocked from logging in, while keeping their roll number, phone, and email reserved. You can reactivate or permanently delete them under Deactivated Students.`
        );
        if (!confirmed) return;
        try {
            const res = await apiRequest(`/admin/students/${studentId}`, { method: "DELETE" });
            selectedStudentIds.delete(studentId);
            const action = res?.action || "deactivated";
            if (action === "deleted") {
                showToast("success", "Student Deleted", res?.message || `Student ${rollNumber} deleted.`);
            } else {
                showToast("info", "Student Deactivated", res?.message || `Student ${rollNumber} deactivated.`);
            }
            loadStudents();
            loadDashboard();
        } catch (e) {
            showToast("error", "Delete Failed", e?.message || "Failed to deactivate student.");
        }
    }

    async function reactivateStudent(studentId, rollNumber) {
        const confirmed = await confirm(`Reactivate student ${rollNumber}? They will regain access to login and active lists.`);
        if (!confirmed) return;
        try {
            const res = await apiRequest(`/admin/students/${studentId}/reactivate`, { method: "POST" });
            showToast("success", "Student Reactivated", res?.message || `Student ${rollNumber} reactivated.`);
            loadStudents();
            loadDashboard();
        } catch (e) {
            showToast("error", "Reactivate Failed", e?.message || "Failed to reactivate student.");
        }
    }

    async function permanentlyDeleteStudent(studentId, rollNumber) {
        const confirmed = await confirm(
            `Permanently delete student ${rollNumber}? This also deletes their complaints, messages and requests, and frees their roll number, phone and email. It cannot be undone.`
        );
        if (!confirmed) return;
        try {
            const res = await apiRequest(`/admin/students/${studentId}/permanent`, { method: "DELETE" });
            selectedStudentIds.delete(studentId);
            const action = res?.action || "deleted";
            showToast(
                action === "deleted" ? "success" : "info",
                action === "deleted" ? "Permanently Deleted" : "Updated",
                res?.message || `Student ${rollNumber} permanently deleted.`
            );
            loadStudents();
            loadDashboard();
        } catch (e) {
            showToast("error", "Permanent Delete Failed", e?.message || "Failed to permanently delete student.");
        }
    }

    // =========================================================================
    // 4B. PARENT MANAGEMENT
    // =========================================================================

    let cachedParents = [];
    let selectedLinkParentId = null;
    let selectedLinkStudentId = null;
    let linkStudentSearchDebounceTimer = null;
    const expandedParentIds = new Set();

    async function loadParents() {
        const container = document.getElementById("parentsList");
        if (!container) return;

        const activeCampusId = isPlatformSuperAdmin() ? getSelectedCampusId() : (getJwtPayload()?.campus_id || 1);
        const activeCampus = (cachedCampuses || []).find(c => c.id === activeCampusId);
        if (activeCampus && (activeCampus.campus_type === 'college' || activeCampus.type === 'college')) {
            container.innerHTML = `
                <div class="p-8 text-center bg-white border border-slate-200/90 rounded-lg shadow-2xs">
                    <div class="w-12 h-12 mx-auto mb-3 rounded-full bg-blue-50 text-blue-600 flex items-center justify-center font-bold text-2xl">
                        <svg class="w-6 h-6 shrink-0" aria-hidden="true"><use href="icons.svg#icon-user-graduate"/></svg>
                    </div>
                    <h3 class="text-sm font-bold text-navy mb-1.5">Parent Portal Not Applicable for Colleges</h3>
                    <p class="text-xs text-ink-muted max-w-md mx-auto leading-relaxed">
                        <strong>${escapeHtml(activeCampus.name)}</strong> is registered as a <strong>College / University</strong>.
                        College students manage their own bus passes and live tracking directly.
                        Parent accounts and parent-student links are only supported for <strong>School</strong> campuses.
                    </p>
                </div>
            `;
            const addParentBtn = document.querySelector("button[onclick*='openAddParentModal']");
            if (addParentBtn) addParentBtn.disabled = true;
            return;
        } else {
            const addParentBtn = document.querySelector("button[onclick*='openAddParentModal']");
            if (addParentBtn) addParentBtn.disabled = false;
        }

        const search = document.getElementById("parentSearchInput")?.value.trim();
        let query = "/admin/parents";
        if (search) {
            query += `?q=${encodeURIComponent(search)}`;
        }

        try {
            const data = await loadList(container, query, null, loadParents);
            const parents = data.parents || [];
            cachedParents = parents;

            if (parents.length === 0) {
                container.innerHTML = `<div class="kx-empty-card text-xs text-slate-400">No parents matching criteria.</div>`;
                return;
            }

            container.innerHTML = `
                <div class="bg-white border border-slate-200/90 rounded overflow-hidden shadow-xs">
                    <div class="overflow-x-auto">
                        <table class="w-full text-left text-xs border-collapse">
                            <thead class="bg-slate-50 border-b border-slate-200/80 text-[11px] font-black text-slate-500 uppercase tracking-wider">
                                <tr>
                                    <th class="p-3.5">Parent</th>
                                    <th class="p-3.5">Phone</th>
                                    <th class="p-3.5">Email</th>
                                    <th class="p-3.5">Linked Children</th>
                                    <th class="p-3.5 text-right">Actions</th>
                                </tr>
                            </thead>
                            <tbody class="divide-y divide-slate-100">
                                ${parents.map(p => {
                                    const isExpanded = expandedParentIds.has(p.id);
                                    return `
                                    <tr class="hover:bg-slate-50/80 transition" id="parent-row-${escapeHtml(p.id)}">
                                        <td class="p-3.5">
                                            <span class="font-bold text-slate-900">${escapeHtml(p.name)}</span>
                                            <p class="text-[11px] text-slate-400 font-mono">${escapeHtml(p.login_id || '-')}</p>
                                        </td>
                                        <td class="p-3.5 font-mono font-semibold text-slate-700">${escapeHtml(p.phone)}</td>
                                        <td class="p-3.5 text-slate-600">${escapeHtml(p.email || '-')}</td>
                                        <td class="p-3.5">
                                            <span id="parent-child-count-badge-${escapeHtml(p.id)}" class="px-2 py-0.5 rounded-full text-[10px] font-black ${p.linked_children_count > 0 ? 'bg-ok/10 text-ok' : 'bg-slate-100 text-slate-500'}">
                                                ${p.linked_children_count} child${p.linked_children_count === 1 ? '' : 'ren'}
                                            </span>
                                        </td>
                                        <td class="p-3.5 text-right space-x-1">
                                            <button type="button" onclick="window.KambusAdmin.openEditParentModal(${idArg(p.id)})" class="px-2.5 py-1 bg-slate-100 hover:bg-slate-200 rounded text-[11px] font-bold text-slate-700 transition" title="Edit Parent Profile">
                                                Edit
                                            </button>
                                            <button type="button" onclick="window.KambusAdmin.toggleParentChildren(${idArg(p.id)}, ${jsArg(p.name)})" class="px-2.5 py-1 bg-slate-100 hover:bg-navy hover:text-white rounded text-[11px] font-bold text-slate-700 transition">
                                                ${isExpanded ? 'Hide Children' : 'Children'}
                                            </button>
                                            <button type="button" onclick="window.KambusAdmin.openLinkChildModal(${idArg(p.id)}, ${jsArg(p.name)})" class="px-2.5 py-1 bg-brand hover:bg-brandDark text-white rounded text-[11px] font-bold transition">
                                                Link Child
                                            </button>
                                        </td>
                                    </tr>
                                    <tr id="parent-children-row-${escapeHtml(p.id)}" class="${isExpanded ? '' : 'hidden'} bg-slate-50/70 border-b border-slate-200">
                                        <td colspan="5" class="p-3 sm:px-6">
                                            <div id="parent-children-container-${escapeHtml(p.id)}" class="space-y-2">
                                                ${isExpanded ? '<div class="text-slate-400 text-xs py-2">Loading children...</div>' : ''}
                                            </div>
                                        </td>
                                    </tr>
                                    `;
                                }).join("")}
                            </tbody>
                        </table>
                    </div>
                </div>
            `;

            for (const pid of expandedParentIds) {
                const parent = parents.find(p => p.id === pid);
                if (parent) {
                    loadParentChildrenList(parent.id, parent.name);
                }
            }
        } catch (error) {
            container.innerHTML = `<div class="p-8 text-center text-xs text-red-500">Failed to load parents: ${escapeHtml(error.message)}</div>`;
        }
    }

    async function toggleParentChildren(parentId, parentName) {
        const row = document.getElementById(`parent-children-row-${parentId}`);
        if (!row) return;

        if (expandedParentIds.has(parentId)) {
            expandedParentIds.delete(parentId);
            row.classList.add("hidden");
            const btn = document.querySelector(`#parent-row-${parentId} button:first-child`);
            if (btn) btn.textContent = "Children";
        } else {
            expandedParentIds.add(parentId);
            row.classList.remove("hidden");
            const btn = document.querySelector(`#parent-row-${parentId} button:first-child`);
            if (btn) btn.textContent = "Hide Children";
            await loadParentChildrenList(parentId, parentName);
        }
    }

    async function loadParentChildrenList(parentId, parentName) {
        const container = document.getElementById(`parent-children-container-${parentId}`);
        if (!container) return;

        container.innerHTML = `<div class="text-slate-400 text-xs py-2">Loading linked children...</div>`;

        try {
            const data = await apiRequest(`/admin/parents/${parentId}/children`);
            const children = data.children || [];

            const countBadge = document.getElementById(`parent-child-count-badge-${parentId}`);
            if (countBadge) {
                countBadge.className = `px-2 py-0.5 rounded-full text-[10px] font-black ${children.length > 0 ? 'bg-ok/10 text-ok' : 'bg-slate-100 text-slate-500'}`;
                countBadge.textContent = `${children.length} child${children.length === 1 ? '' : 'ren'}`;
            }

            if (children.length === 0) {
                container.innerHTML = `
                    <div class="flex items-center justify-between p-3 bg-white border border-slate-200 rounded text-xs">
                        <span class="text-slate-400">No children linked to this parent yet.</span>
                        <button type="button" onclick="window.KambusAdmin.openLinkChildModal(${idArg(parentId)}, ${jsArg(parentName)})" class="text-brand font-semibold hover:underline">
                            + Link a Student
                        </button>
                    </div>
                `;
                return;
            }

            container.innerHTML = `
                <div class="bg-white border border-slate-200 rounded overflow-hidden">
                    <div class="px-3 py-2 bg-slate-100/80 border-b border-slate-200 flex items-center justify-between">
                        <span class="text-[11px] font-black text-slate-600 uppercase tracking-wider">Linked Children (${children.length})</span>
                        <button type="button" onclick="window.KambusAdmin.openLinkChildModal(${idArg(parentId)}, ${jsArg(parentName)})" class="text-[11px] text-brand font-bold hover:underline">
                            + Link Another Child
                        </button>
                    </div>
                    <div class="divide-y divide-slate-100">
                        ${children.map(c => `
                            <div class="p-3 flex items-center justify-between gap-3 text-xs">
                                <div>
                                    <span class="font-bold text-slate-900">${escapeHtml(c.name || 'Unnamed Student')}</span>
                                    <span class="ml-2 font-mono font-bold text-brand uppercase text-[11px]">${escapeHtml(c.roll_number)}</span>
                                    <span class="ml-2 px-1.5 py-0.5 bg-slate-100 text-slate-600 rounded text-[10px] font-semibold">${escapeHtml(c.relationship_type || 'Child')}</span>
                                </div>
                                <button type="button" onclick="window.KambusAdmin.unlinkChild(${idArg(parentId)}, ${idArg(c.student_id)}, ${jsArg(c.name || c.roll_number)}, ${jsArg(parentName)})" class="px-2 py-1 text-danger hover:bg-danger/10 rounded font-semibold text-[11px] transition">
                                    Unlink
                                </button>
                            </div>
                        `).join("")}
                    </div>
                </div>
            `;
        } catch (error) {
            container.innerHTML = `<div class="p-3 text-xs text-red-500">Failed to load linked children: ${escapeHtml(error.message)}</div>`;
        }
    }

    function openAddParentModal() {
        const errorEl = document.getElementById("addParentError");
        if (errorEl) {
            errorEl.classList.add("hidden");
            errorEl.textContent = "";
        }
        const nameEl = document.getElementById("addParentName");
        const phoneEl = document.getElementById("addParentPhone");
        const passwordEl = document.getElementById("addParentPassword");
        const emailEl = document.getElementById("addParentEmail");
        const loginIdEl = document.getElementById("addParentLoginId");
        if (nameEl) nameEl.value = "";
        if (phoneEl) phoneEl.value = "";
        if (passwordEl) passwordEl.value = "";
        if (emailEl) emailEl.value = "";
        if (loginIdEl) loginIdEl.value = "";

        const campusRow = document.getElementById("addParentCampusRow");
        const campusSelect = document.getElementById("addParentCampusSelect");
        if (isPlatformSuperAdmin()) {
            if (campusRow) campusRow.classList.remove("hidden");
            if (campusSelect) {
                campusSelect.innerHTML = `<option value="">Select Campus</option>` +
                    (cachedCampuses || []).filter(c => c.is_active !== false).map(c =>
                        `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)} (ID: ${escapeHtml(c.id)})</option>`
                    ).join("");
                const activeId = getSelectedCampusId();
                if (activeId) campusSelect.value = String(activeId);
            }
        } else {
            if (campusRow) campusRow.classList.add("hidden");
        }

        document.getElementById("addParentModal")?.classList.remove("hidden");
    }

    async function submitAddParent(event) {
        event.preventDefault();
        const form = event.target;
        const errorEl = document.getElementById("addParentError");
        const submitBtn = document.getElementById("btnSubmitAddParent");

        if (errorEl) {
            errorEl.classList.add("hidden");
            errorEl.textContent = "";
        }

        const name = form.name.value.trim();
        const phone = form.phone.value.trim();
        const password = form.password.value;
        const email = form.email.value.trim();
        const loginId = form.login_id.value.trim();

        if (!name || !phone || !password) {
            if (errorEl) {
                errorEl.textContent = "Name, phone, and password are required.";
                errorEl.classList.remove("hidden");
            }
            return;
        }

        let campusId = null;
        if (isPlatformSuperAdmin()) {
            const campusSelect = document.getElementById("addParentCampusSelect");
            if (campusSelect && campusSelect.value) {
                campusId = parseInt(campusSelect.value, 10);
            } else {
                campusId = getSelectedCampusId();
            }
            if (!campusId) {
                if (errorEl) {
                    errorEl.textContent = "Please select a campus for the parent account.";
                    errorEl.classList.remove("hidden");
                }
                return;
            }
        }

        if (submitBtn) submitBtn.disabled = true;

        try {
            const body = {
                name,
                phone,
                password,
                email: email || null,
                login_id: loginId || null,
            };
            if (campusId) {
                body.campus_id = campusId;
            }

            const created = await apiRequest("/parent/create", {
                method: "POST",
                body,
            });

            document.getElementById("addParentModal")?.classList.add("hidden");
            showToast("success", "Parent Created", `Parent ${created.name} (${created.login_id}) successfully created.`);
            loadParents();
        } catch (error) {
            if (errorEl) {
                errorEl.textContent = error.message || "Failed to create parent account.";
                errorEl.classList.remove("hidden");
            } else {
                showToast("error", "Failed to Add Parent", error.message);
            }
        } finally {
            if (submitBtn) submitBtn.disabled = false;
        }
    }

    function openEditParentModal(parentId) {
        const parent = cachedParents.find(p => p.id === parentId);
        if (!parent) return;

        const errorEl = document.getElementById("editParentError");
        if (errorEl) {
            errorEl.classList.add("hidden");
            errorEl.textContent = "";
        }

        document.getElementById("editParentId").value = parent.id;
        document.getElementById("editParentLoginId").textContent = `ID: ${parent.login_id || '-'}`;
        document.getElementById("editParentName").value = parent.name || "";
        document.getElementById("editParentPhone").value = parent.phone || "";
        document.getElementById("editParentEmail").value = parent.email || "";
        document.getElementById("editParentPassword").value = "";

        document.getElementById("editParentModal")?.classList.remove("hidden");
    }

    async function submitEditParent(event) {
        event.preventDefault();
        const form = event.target;
        const parentId = form.parent_id.value;
        const name = form.name.value.trim();
        const phone = form.phone.value.trim();
        const email = form.email.value.trim();
        const password = form.password.value;
        const errorEl = document.getElementById("editParentError");
        const submitBtn = document.getElementById("btnSubmitEditParent");

        if (!name || !phone) {
            if (errorEl) {
                errorEl.textContent = "Name and phone number are required.";
                errorEl.classList.remove("hidden");
            }
            return;
        }

        const body = {
            name,
            phone,
            email: email || null
        };
        if (password) {
            body.password = password;
        }

        try {
            if (submitBtn) {
                submitBtn.disabled = true;
                submitBtn.textContent = "Saving...";
            }
            if (errorEl) errorEl.classList.add("hidden");

            await apiRequest(`/admin/parents/${parentId}`, {
                method: "PATCH",
                body
            });

            showToast("success", "Parent Updated", `Parent ${name} profile updated successfully.`);
            document.getElementById("editParentModal")?.classList.add("hidden");
            loadParents();
        } catch (error) {
            if (errorEl) {
                errorEl.textContent = error.message || "Failed to update parent profile";
                errorEl.classList.remove("hidden");
            } else {
                showToast("error", "Update Failed", error.message);
            }
        } finally {
            if (submitBtn) {
                submitBtn.disabled = false;
                submitBtn.textContent = "Save Changes";
            }
        }
    }

    function openLinkChildModal(parentId, parentName) {
        selectedLinkParentId = parentId;
        selectedLinkStudentId = null;

        const parentIdInput = document.getElementById("linkParentId");
        if (parentIdInput) parentIdInput.value = parentId;

        const studentIdInput = document.getElementById("linkSelectedStudentId");
        if (studentIdInput) studentIdInput.value = "";

        const parentInfo = document.getElementById("linkChildParentInfo");
        if (parentInfo) parentInfo.textContent = `Linking student for parent: ${parentName}`;

        const searchInput = document.getElementById("linkStudentSearchInput");
        if (searchInput) searchInput.value = "";

        const errorEl = document.getElementById("linkChildError");
        if (errorEl) {
            errorEl.classList.add("hidden");
            errorEl.textContent = "";
        }

        clearSelectedLinkStudent();
        document.getElementById("linkChildModal")?.classList.remove("hidden");
        searchStudentsForPicker("");
    }

    function onSearchLinkStudents(event) {
        const query = event.target.value.trim();
        clearTimeout(linkStudentSearchDebounceTimer);
        linkStudentSearchDebounceTimer = setTimeout(() => {
            searchStudentsForPicker(query);
        }, 300);
    }

    async function searchStudentsForPicker(query) {
        const container = document.getElementById("linkStudentResultsContainer");
        if (!container) return;

        container.innerHTML = `<div class="p-3 text-center text-xs text-slate-400">Searching students...</div>`;

        try {
            const baseEndpoint = "/admin/students?campus_type=school";
            const endpoint = query ? `${baseEndpoint}&search=${encodeURIComponent(query)}` : baseEndpoint;
            const data = await apiRequest(endpoint);
            const rawStudents = data.students || [];
            const students = rawStudents.filter(s => !s.campus_type || s.campus_type === "school");

            if (students.length === 0) {
                container.innerHTML = `<div class="p-3 text-center text-xs text-slate-400">No school students found matching "${escapeHtml(query)}".</div>`;
                return;
            }

            container.innerHTML = students.slice(0, 20).map(s => `
                <div class="p-2.5 flex items-center justify-between hover:bg-slate-50 cursor-pointer transition" onclick="window.KambusAdmin.selectLinkStudent(${idArg(s.student_id)}, ${jsArg(s.name)}, ${jsArg(s.roll_number)})">
                    <div>
                        <span class="font-bold text-navy text-xs">${escapeHtml(s.name)}</span>
                        <span class="ml-2 font-mono font-bold text-brand uppercase text-[11px]">${escapeHtml(s.roll_number)}</span>
                        <span class="ml-2 text-slate-400 text-[11px]">${escapeHtml(s.department || '')}</span>
                    </div>
                    <button type="button" class="px-2 py-0.5 bg-brand/10 hover:bg-brand hover:text-white text-brand rounded text-[11px] font-bold transition">
                        Select
                    </button>
                </div>
            `).join("");
        } catch (error) {
            container.innerHTML = `<div class="p-3 text-center text-xs text-red-500">Search error: ${escapeHtml(error.message)}</div>`;
        }
    }

    function selectLinkStudent(studentId, name, rollNumber) {
        selectedLinkStudentId = studentId;
        const studentIdInput = document.getElementById("linkSelectedStudentId");
        if (studentIdInput) studentIdInput.value = studentId;

        const preview = document.getElementById("selectedStudentPreview");
        const nameEl = document.getElementById("selectedStudentName");
        const rollEl = document.getElementById("selectedStudentRoll");

        if (nameEl) nameEl.textContent = name;
        if (rollEl) rollEl.textContent = rollNumber;
        if (preview) preview.classList.remove("hidden");

        const errorEl = document.getElementById("linkChildError");
        if (errorEl) errorEl.classList.add("hidden");
    }

    function clearSelectedLinkStudent() {
        selectedLinkStudentId = null;
        const studentIdInput = document.getElementById("linkSelectedStudentId");
        if (studentIdInput) studentIdInput.value = "";
        const preview = document.getElementById("selectedStudentPreview");
        if (preview) preview.classList.add("hidden");
    }

    async function submitLinkChild(event) {
        event.preventDefault();
        const errorEl = document.getElementById("linkChildError");
        const submitBtn = document.getElementById("btnSubmitLinkChild");

        if (errorEl) {
            errorEl.classList.add("hidden");
            errorEl.textContent = "";
        }

        if (!selectedLinkParentId) {
            if (errorEl) {
                errorEl.textContent = "No parent selected.";
                errorEl.classList.remove("hidden");
            }
            return;
        }

        if (!selectedLinkStudentId) {
            if (errorEl) {
                errorEl.textContent = "Please search and select a student to link.";
                errorEl.classList.remove("hidden");
            }
            return;
        }

        const relationshipType = document.getElementById("linkRelationshipType")?.value || "Child";

        if (submitBtn) submitBtn.disabled = true;

        try {
            await apiRequest("/parent/link-child", {
                method: "POST",
                body: {
                    parent_id: parseInt(selectedLinkParentId),
                    student_id: parseInt(selectedLinkStudentId),
                    relationship_type: relationshipType,
                },
            });

            document.getElementById("linkChildModal")?.classList.add("hidden");
            showToast("success", "Child Linked", "Student linked to parent successfully.");

            loadParents();
        } catch (error) {
            if (errorEl) {
                errorEl.textContent = error.message || "Failed to link child.";
                errorEl.classList.remove("hidden");
            } else {
                showToast("error", "Link Failed", error.message);
            }
        } finally {
            if (submitBtn) submitBtn.disabled = false;
        }
    }

    async function unlinkChild(parentId, studentId, childName, parentName) {
        // window.confirm is replaced by kambus-ui.js with a dialog that returns a Promise:
        // it must be awaited, or the (truthy) Promise skips the question.
        const confirmed = await window.confirm(`Are you sure you want to unlink "${childName}" from parent "${parentName}"?`);
        if (!confirmed) return;

        try {
            await apiRequest(`/parent/unlink-child?parent_id=${parentId}&student_id=${studentId}`, {
                method: "DELETE",
            });

            showToast("info", "Unlinked", `Child "${childName}" was unlinked.`);
            await loadParentChildrenList(parentId, parentName);
            loadParents();
        } catch (error) {
            showToast("error", "Unlink Failed", error.message);
        }
    }

    // =========================================================================
    // 5. STOP MANAGEMENT (WITH INTERACTIVE LEAFLET PICKER & RESIZE BUG-010)
    // =========================================================================

    async function loadStops() {
        const container = document.getElementById("stopsList");
        if (!container) return;

        if (isPlatformSuperAdmin() && !getSelectedCampusId()) {
            cachedStops = [];
            container.innerHTML = `<div class="p-8 text-center text-xs text-amber-800 bg-amber-50/60 border border-amber-200/80 rounded-xl font-semibold">No campus selected. Please select a campus from the top navigation to view its stops.</div>`;
            return;
        }


        try {
            const filterRouteSelect = document.getElementById("stopFilterRoute");
            const filterRouteId = filterRouteSelect && filterRouteSelect.value ? filterRouteSelect.value : "";
            const endpoint = filterRouteId ? `/admin/stops?route_id=${filterRouteId}` : "/admin/stops";

            const data = await loadList(container, endpoint, `<div class="p-8 text-center text-xs text-slate-400">Loading stops...</div>`, loadStops);
            const stops = data.stops || [];
            cachedStops = stops;

            if (stops.length === 0) {
                container.innerHTML = `<div class="kx-empty-card text-xs text-slate-400">No stops found. Click "Add Stop" to create one.</div>`;
                return;
            }

            container.innerHTML = stops.map(s => `
                <div class="kx-card p-4 flex items-center justify-between gap-3 text-xs">
                    <div class="flex items-center gap-3">
                        <span class="w-8 h-8 rounded bg-brand/10 text-brand font-black flex items-center justify-center text-xs shrink-0">
                            ${s.stop_order}
                        </span>
                        <div>
                            <h4 class="font-black text-slate-900 text-sm">${escapeHtml(s.name)}</h4>
                            <p class="text-slate-500 mt-0.5">${escapeHtml(s.route_name || 'No route')} &bull; ${s.student_count}&nbsp;${Number(s.student_count) === 1 ? 'student' : 'students'}</p>
                        </div>
                    </div>
                    <div class="flex items-center gap-1">
                        <button type="button" onclick="window.KambusAdmin.openEditStopModal(${idArg(s.stop_id)})" class="text-slate-400 hover:text-brand p-2 transition" title="Edit Stop">
                            <svg class="w-4 h-4 shrink-0" aria-hidden="true"><use href="icons.svg#icon-pen"/></svg>
                        </button>
                        <button type="button" onclick="window.KambusAdmin.deleteStop(${idArg(s.stop_id)}, ${jsArg(s.name)})" class="text-slate-500 hover:text-danger p-2 transition" title="Delete Stop">
                            <svg class="w-4 h-4 shrink-0" aria-hidden="true"><use href="icons.svg#icon-trash"/></svg>
                        </button>
                    </div>
                </div>
            `).join("");
        } catch (e) {
            container.innerHTML = `<div class="p-8 text-center text-xs text-red-500">Failed to load stops: ${escapeHtml(e.message)}</div>`;
        }
    }

    async function openEditStopModal(stopId) {
        try {
            await loadRoutesDropdown();
            let stop = cachedStops.find(s => s.stop_id === stopId);
            if (!stop) {
                stop = await apiRequest(`/admin/stops/${stopId}`);
            }

            document.getElementById("editStopId").value = stop.stop_id || stopId;
            document.getElementById("editStopName").value = stop.name || "";
            document.getElementById("editStopRouteId").value = stop.route_id || "";
            document.getElementById("editStopOrder").value = stop.stop_order || 1;

            const stopLat = Number(stop.latitude);
            const stopLng = Number(stop.longitude);
            const eveningLat = Number(stop.evening_latitude);
            const eveningLng = Number(stop.evening_longitude);
            const hasEveningCoordinates = stop.evening_latitude !== null
                && stop.evening_latitude !== undefined
                && stop.evening_longitude !== null
                && stop.evening_longitude !== undefined
                && Number.isFinite(eveningLat)
                && Number.isFinite(eveningLng);
            document.getElementById("editStopLat").value = stopLat;
            document.getElementById("editStopLng").value = stopLng;
            document.getElementById("editStopEveningLat").value = hasEveningCoordinates ? eveningLat : "";
            document.getElementById("editStopEveningLng").value = hasEveningCoordinates ? eveningLng : "";
            document.getElementById("editStopDropCoordsDisplay").textContent = hasEveningCoordinates
                ? `Drop: ${eveningLat.toFixed(5)}, ${eveningLng.toFixed(5)}`
                : "Drop: not set";
            editStopPickMode = "pickup";
            if (editStopPickerDropMarker && editStopPickerMap) {
                editStopPickerMap.removeLayer(editStopPickerDropMarker);
            }
            editStopPickerDropMarker = null;
            document.getElementById("editStopPickupModeBtn").onclick = () => {
                editStopPickMode = "pickup";
                updateEditStopModeButtons();
            };
            document.getElementById("editStopDropModeBtn").onclick = () => {
                editStopPickMode = "drop";
                updateEditStopModeButtons();
            };
            updateEditStopModeButtons();

            document.getElementById("editStopModal")?.classList.remove("hidden");

            setTimeout(() => {
                initEditStopMapPicker(stopLat, stopLng);
            }, 150);
        } catch (e) {
            showToast("error", "Error", "Could not load stop details for editing: " + e.message);
        }
    }

    function createStopPickerIcon(color) {
        return L.divIcon({
            className: "",
            html: `<div style="width:20px;height:20px;border-radius:50%;background:${color};border:3px solid #ffffff;box-shadow:0 1px 5px rgba(0,0,0,.35);"></div>`,
            iconSize: [20, 20],
            iconAnchor: [10, 10]
        });
    }

    function updateAddStopModeButtons() {
        const pickupButton = document.getElementById("addStopPickupModeBtn");
        const dropButton = document.getElementById("addStopDropModeBtn");

        [[pickupButton, addStopPickMode === "pickup"], [dropButton, addStopPickMode === "drop"]].forEach(([button, active]) => {
            if (!button) return;
            button.classList.toggle("bg-brand", active);
            button.classList.toggle("text-white", active);
            button.classList.toggle("border-brand", active);
            button.classList.toggle("bg-bg", !active);
            button.classList.toggle("text-navy", !active);
            button.classList.toggle("border-line", !active);
            button.setAttribute("aria-pressed", String(active));
        });
    }

    function updateEditStopModeButtons() {
        const pickupButton = document.getElementById("editStopPickupModeBtn");
        const dropButton = document.getElementById("editStopDropModeBtn");

        [[pickupButton, editStopPickMode === "pickup"], [dropButton, editStopPickMode === "drop"]].forEach(([button, active]) => {
            if (!button) return;
            button.classList.toggle("bg-brand", active);
            button.classList.toggle("text-white", active);
            button.classList.toggle("border-brand", active);
            button.classList.toggle("bg-bg", !active);
            button.classList.toggle("text-navy", !active);
            button.classList.toggle("border-line", !active);
            button.setAttribute("aria-pressed", String(active));
        });
    }

    function initEditStopMapPicker(defaultLat, defaultLng) {
        const container = document.getElementById("editStopPickerMapContainer");
        if (!container) return;

        const lat = Number.isFinite(defaultLat) ? defaultLat : (collegeCoords() || DEFAULT_MAP_CENTER)[0];
        const lng = Number.isFinite(defaultLng) ? defaultLng : (collegeCoords() || DEFAULT_MAP_CENTER)[1];

        if (!editStopPickerMap) {
            editStopPickerMap = L.map("editStopPickerMapContainer").setView([lat, lng], 14);
            L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
                attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
                maxZoom: 19
            }).addTo(editStopPickerMap);

            editStopPickerMap.on("click", (e) => {
                if (editStopPickMode === "pickup") {
                    setEditStopPickerCoords(e.latlng.lat, e.latlng.lng);
                } else {
                    setEditStopPickerDropCoords(e.latlng.lat, e.latlng.lng);
                }
            });
        } else {
            editStopPickerMap.setView([lat, lng], 14);
        }

        setTimeout(() => {
            if (editStopPickerMap) editStopPickerMap.invalidateSize();
        }, 200);

        setEditStopPickerCoords(lat, lng);
        const eveningLat = Number(document.getElementById("editStopEveningLat")?.value);
        const eveningLng = Number(document.getElementById("editStopEveningLng")?.value);
        if (Number.isFinite(eveningLat) && Number.isFinite(eveningLng)) {
            setEditStopPickerDropCoords(eveningLat, eveningLng);
        }
    }

    function setEditStopPickerCoords(lat, lng) {
        const latInput = document.getElementById("editStopLat");
        const lngInput = document.getElementById("editStopLng");
        const display = document.getElementById("editStopPickupCoordsDisplay");

        if (latInput) latInput.value = lat;
        if (lngInput) lngInput.value = lng;
        if (display) display.textContent = `Pickup: ${lat.toFixed(5)}, ${lng.toFixed(5)}`;

        if (editStopPickerMarker) {
            editStopPickerMarker.setLatLng([lat, lng]);
            editStopPickerMarker.setIcon(createStopPickerIcon("#256B4C"));
        } else if (editStopPickerMap) {
            editStopPickerMarker = L.marker([lat, lng], { draggable: true, icon: createStopPickerIcon("#256B4C") }).addTo(editStopPickerMap);
            editStopPickerMarker.on("dragend", (e) => {
                const pos = e.target.getLatLng();
                setEditStopPickerCoords(pos.lat, pos.lng);
            });
        }
    }

    // =========================================================================
    // SECTION 20: FLEET AI VOICE ASSISTANT (PHONE SPEECH + TTS + PROPOSE/CONFIRM)
    // =========================================================================

    let aiSpeechRecognition = null;
    let isAiListening = false;
    let isAiSpeechMuted = localStorage.getItem("kambus_ai_speech_muted") === "true";
    let aiLang = ["en", "te", "hi"].includes(localStorage.getItem("kambus_ai_lang")) ? localStorage.getItem("kambus_ai_lang") : "en";
    let aiVoiceTurn = false; // the current request came from the microphone

    const AI_LANG_TAGS = { en: "en-IN", te: "te-IN", hi: "hi-IN" };
    const AI_UI_TEXT = {
        listening: { en: "Listening... Speak your request", te: "వింటున్నాను... మీ అభ్యర్థన చెప్పండి", hi: "सुन रहा हूँ... अपना अनुरोध बोलिए" },
        placeholder: { en: "Ask a question or give an order...", te: "ప్రశ్న అడగండి లేదా ఆదేశం ఇవ్వండి...", hi: "सवाल पूछिए या आदेश दीजिए..." },
        sayYes: { en: "Say \u201cyes\u201d or tap Confirm. Expires in 5 minutes.", te: "\u201cఅవును\u201d అనండి లేదా Confirm నొక్కండి. 5 నిమిషాల్లో గడువు ముగుస్తుంది.", hi: "\u201cहाँ\u201d कहिए या Confirm दबाइए। 5 मिनट में समाप्त।" },
        noMic: { en: "Voice input is not available here. Please type your request.", te: "ఇక్కడ వాయిస్ అందుబాటులో లేదు. దయచేసి టైప్ చేయండి.", hi: "यहाँ आवाज़ उपलब्ध नहीं है। कृपया टाइप कीजिए।" },
    };
    const aiText = (key) => (AI_UI_TEXT[key][aiLang] || AI_UI_TEXT[key].en);

    // The phone's own recognizer through the native bridge (the WebView has no
    // Web Speech API); in a desktop browser, the Web Speech API if present.
    function nativeSpeech() {
        const s = window.AndroidSpeech;
        try {
            return s && typeof s.start === "function" && s.isAvailable() ? s : null;
        } catch (_) {
            return null;
        }
    }

    window.KambusSpeech = {
        _event(ev) {
            if (!ev || !ev.type) return;
            const input = document.getElementById("aiTextInput");
            const statusText = document.getElementById("aiVoiceStatusText");
            if (ev.type === "start") {
                isAiListening = true;
                updateAiListeningUI(true);
            } else if (ev.type === "partial") {
                if (input) input.value = ev.text || "";
                if (statusText && ev.text) statusText.textContent = "\u201c" + ev.text + "\u201d";
            } else if (ev.type === "result") {
                isAiListening = false;
                updateAiListeningUI(false);
                const text = (ev.text || "").trim();
                if (text) {
                    if (input) input.value = "";
                    handleAiQuerySubmission(text, true);
                }
            } else if (ev.type === "error") {
                isAiListening = false;
                updateAiListeningUI(false);
                if (ev.message) renderAiSystemMessage(ev.message);
            } else if (ev.type === "end") {
                isAiListening = false;
                updateAiListeningUI(false);
            }
        },
    };

    function initAiSpeechRecognition() {
        const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
        if (!SpeechRecognition) return null;

        const recognizer = new SpeechRecognition();
        recognizer.continuous = false;
        recognizer.interimResults = true;

        recognizer.onstart = () => window.KambusSpeech._event({ type: "start" });
        recognizer.onresult = (event) => {
            let interim = "";
            let final = "";
            for (let i = event.resultIndex; i < event.results.length; ++i) {
                const item = event.results[i];
                if (item.isFinal) final += item[0].transcript;
                else interim += item[0].transcript;
            }
            if (final.trim()) window.KambusSpeech._event({ type: "result", text: final.trim() });
            else if (interim.trim()) window.KambusSpeech._event({ type: "partial", text: interim.trim() });
        };
        recognizer.onerror = (event) => {
            const quiet = event.error === "no-speech" || event.error === "aborted";
            window.KambusSpeech._event({ type: "error", message: quiet ? "" : "Microphone error: " + (event.error || "unable to capture audio.") });
        };
        recognizer.onend = () => window.KambusSpeech._event({ type: "end" });
        return recognizer;
    }

    function updateAiListeningUI(listening) {
        const statusBar = document.getElementById("aiVoiceStatusBar");
        const statusText = document.getElementById("aiVoiceStatusText");
        const micBtn = document.getElementById("aiMicBtn");

        if (listening) {
            if (statusBar) statusBar.classList.remove("hidden");
            if (statusText) statusText.textContent = aiText("listening");
            if (micBtn) {
                micBtn.classList.remove("text-teal-300", "bg-navy");
                micBtn.classList.add("bg-red-600", "text-white", "animate-pulse");
                micBtn.setAttribute("aria-pressed", "true");
            }
        } else {
            if (statusBar) statusBar.classList.add("hidden");
            if (micBtn) {
                micBtn.classList.remove("bg-red-600", "text-white", "animate-pulse");
                micBtn.classList.add("bg-navy", "text-teal-300");
                micBtn.setAttribute("aria-pressed", "false");
            }
        }
    }

    function toggleListeningAi() {
        if (isAiListening) {
            stopListeningAi();
            return;
        }
        cancelAiSpeech();
        const native = nativeSpeech();
        if (native) {
            native.start(aiLang);
            return;
        }
        if (!aiSpeechRecognition) aiSpeechRecognition = initAiSpeechRecognition();
        if (!aiSpeechRecognition) {
            renderAiSystemMessage(aiText("noMic"));
            return;
        }
        aiSpeechRecognition.lang = AI_LANG_TAGS[aiLang];
        try {
            aiSpeechRecognition.start();
        } catch (err) {
            console.warn("[Admin AI] Could not start speech recognition:", err);
        }
    }

    function stopListeningAi() {
        const native = nativeSpeech();
        if (native && isAiListening) {
            try { native.cancel(); } catch (_) {}
        }
        if (aiSpeechRecognition && isAiListening) {
            try { aiSpeechRecognition.stop(); } catch (_) {}
        }
        isAiListening = false;
        updateAiListeningUI(false);
    }

    function setAiLanguage(lang) {
        if (!AI_LANG_TAGS[lang]) return;
        aiLang = lang;
        localStorage.setItem("kambus_ai_lang", lang);
        updateAiLanguageUI();
    }

    function updateAiLanguageUI() {
        document.querySelectorAll("[data-ai-lang]").forEach((btn) => {
            const on = btn.getAttribute("data-ai-lang") === aiLang;
            btn.setAttribute("aria-pressed", on ? "true" : "false");
            btn.classList.toggle("bg-white", on);
            btn.classList.toggle("text-navy", on);
            btn.classList.toggle("text-slate-300", !on);
        });
        const input = document.getElementById("aiTextInput");
        if (input) input.placeholder = aiText("placeholder");
    }

    function toggleAiSpeechMute() {
        isAiSpeechMuted = !isAiSpeechMuted;
        localStorage.setItem("kambus_ai_speech_muted", String(isAiSpeechMuted));
        updateAiMuteIcon();
        if (isAiSpeechMuted) {
            cancelAiSpeech();
        }
    }

    function updateAiMuteIcon() {
        const btn = document.getElementById("aiMuteToggleBtn");
        const icon = document.getElementById("aiMuteIcon");
        if (!btn || !icon) return;

        if (isAiSpeechMuted) {
            btn.title = "Voice Readout: Muted";
            btn.classList.add("text-rose-400");
            btn.classList.remove("text-slate-300");
            icon.innerHTML = '<path stroke-linecap="round" stroke-linejoin="round" d="M5.586 15H4a1 1 0 01-1-1v-4a1 1 0 011-1h1.586l4.707-4.707C10.923 3.663 12 4.109 12 5v14c0 .891-1.077 1.337-1.707.707L5.586 15z"/><path stroke-linecap="round" stroke-linejoin="round" d="M17 14l2-2m0 0l2-2m-2 2l-2-2m2 2l2 2"/>';
        } else {
            btn.title = "Voice Readout: Enabled";
            btn.classList.remove("text-rose-400");
            btn.classList.add("text-slate-300");
            icon.innerHTML = '<path stroke-linecap="round" stroke-linejoin="round" d="M15.536 8.464a5 5 0 010 7.072m2.828-9.9a9 9 0 010 12.728M5.586 15H4a1 1 0 01-1-1v-4a1 1 0 011-1h1.586l4.707-4.707C10.923 3.663 12 4.109 12 5v14c0 .891-1.077 1.337-1.707.707L5.586 15z"/>';
        }
    }

    function speakableText(text) {
        return String(text || "")
            .replace(/confirmation token [A-Za-z0-9_-]+/gi, "")
            .replace(/[#*_`]/g, "")
            .replace(/\s+/g, " ")
            .trim();
    }

    function speakAiAnswer(text, lang = aiLang) {
        if (isAiSpeechMuted) return;
        const speakable = speakableText(text);
        if (!speakable) return;
        cancelAiSpeech();

        // Phone voice first (it has Telugu and Hindi on most Android phones).
        const tts = window.AndroidTTS;
        if (tts && typeof tts.speakIn === "function") {
            try {
                if (tts.speakIn(speakable, lang)) return;
            } catch (_) {}
        }
        if (!("speechSynthesis" in window)) return;
        const utterance = new SpeechSynthesisUtterance(speakable);
        utterance.lang = AI_LANG_TAGS[lang] || "en-IN";
        window.speechSynthesis.speak(utterance);
    }

    function cancelAiSpeech() {
        try {
            if (window.AndroidTTS && typeof window.AndroidTTS.stop === "function") window.AndroidTTS.stop();
        } catch (_) {}
        if ("speechSynthesis" in window && window.speechSynthesis.speaking) {
            window.speechSynthesis.cancel();
        }
    }

    function openAiAssistantDrawer() {
        const drawer = document.getElementById("aiAssistantDrawer");
        const backdrop = document.getElementById("aiAssistantBackdrop");
        if (!drawer) return;

        drawer.classList.remove("hidden");
        if (backdrop) backdrop.classList.remove("hidden");

        requestAnimationFrame(() => {
            drawer.classList.remove("translate-x-full");
        });

        updateAiMuteIcon();
        updateAiLanguageUI();
        const input = document.getElementById("aiTextInput");
        if (input && window.innerWidth >= 640) {
            input.focus();
        }
    }

    function closeAiAssistantDrawer() {
        const drawer = document.getElementById("aiAssistantDrawer");
        const backdrop = document.getElementById("aiAssistantBackdrop");
        if (!drawer) return;

        stopListeningAi();
        cancelAiSpeech();

        drawer.classList.add("translate-x-full");
        if (backdrop) backdrop.classList.add("hidden");

        setTimeout(() => {
            drawer.classList.add("hidden");
        }, 300);
    }

    function toggleAiAssistantDrawer() {
        const drawer = document.getElementById("aiAssistantDrawer");
        if (!drawer) return;
        if (drawer.classList.contains("hidden") || drawer.classList.contains("translate-x-full")) {
            openAiAssistantDrawer();
        } else {
            closeAiAssistantDrawer();
        }
    }

    function askAiPreset(questionText) {
        const input = document.getElementById("aiTextInput");
        if (input) input.value = questionText;
        handleAiQuerySubmission(questionText, false);
    }

    function handleAiTextSubmit(event) {
        if (event) event.preventDefault();
        const input = document.getElementById("aiTextInput");
        if (!input) return;
        const text = input.value.trim();
        if (!text) return;
        input.value = "";
        handleAiQuerySubmission(text, false);
    }

    // skill: what the admin says was meant; the assistant answers that.
    async function handleAiQuerySubmission(questionText, isVoiceInitiated = false, skill = null) {
        if (!questionText || !questionText.trim()) return;
        const cleanQuestion = questionText.trim();
        aiVoiceTurn = isVoiceInitiated;

        stopListeningAi();
        if (!skill) renderAiUserMessage(cleanQuestion);
        const loadingBubbleId = renderAiLoadingIndicator();

        try {
            const response = await fetch(applyCampusScope(API_BASE + "/admin/ai/query"), {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "Authorization": "Bearer " + getToken()
                },
                body: JSON.stringify({ question: cleanQuestion, lang: aiLang, ...(skill ? { skill } : {}) })
            });

            removeAiElement(loadingBubbleId);

            if (!response.ok) {
                const errData = await response.json().catch(() => ({}));
                renderAiSystemMessage("Error: " + (errData.detail || "Unable to process the request."));
                return;
            }

            const data = await response.json();
            // A spoken "yes"/"no" settles the proposal card that is on screen.
            // The card then shows the outcome itself, so no second reply bubble.
            const settled = (data.intent === "confirm" || data.intent === "cancel") && settleOpenProposalCards(data);
            window.KambusAiChoices?.closeReplaced(document.querySelectorAll("[data-ai-pending]"), data);
            if (!settled) renderAiResponseCard(data, cleanQuestion);
            if (data.intent === "confirm" && /^Done/.test(data.answer || "")) {
                refreshRelevantDatasetsAfterAiAction();
            }
            if (isVoiceInitiated && !isAiSpeechMuted) {
                speakAiAnswer(data.speech || data.reply || data.answer, data.lang || aiLang);
            }
        } catch (err) {
            removeAiElement(loadingBubbleId);
            console.error("[Admin AI] Query failed:", err);
            renderAiSystemMessage("Network connection error. Please try again.");
        }
    }

    function settleOpenProposalCards(data) {
        const open = document.querySelectorAll("[data-ai-pending]");
        if (!open.length) return false;
        const ok = data.intent === "confirm" && /^Done/.test(data.answer || "");
        // Voice confirms the latest proposal; older open cards stay as they are.
        const card = open[open.length - 1];
        card.removeAttribute("data-ai-pending");
        if (ok) {
            card.className = "mt-2 p-2.5 rounded-xl bg-emerald-50 border border-emerald-300 text-emerald-950 text-xs flex items-center gap-2";
            card.innerHTML = `<span class="font-bold text-emerald-900">${escapeHtml(data.reply || "Done.")}</span>`;
        } else if (data.intent === "cancel") {
            card.className = "mt-2 p-2 rounded-lg bg-slate-100 text-slate-500 text-[11px] italic";
            card.textContent = data.reply || "Cancelled.";
        } else {
            // e.g. the run failed: keep the card and show the reason as a reply.
            card.setAttribute("data-ai-pending", "");
            return false;
        }
        return true;
    }

    function renderAiUserMessage(text) {
        const feed = document.getElementById("aiTranscriptFeed");
        if (!feed) return;

        const msgDiv = document.createElement("div");
        msgDiv.className = "flex justify-end";
        msgDiv.innerHTML = `
            <div class="max-w-[85%] bg-navy-900 text-white p-3 rounded-2xl rounded-br-xs border border-white/10 shadow-xs">
                <p class="text-[12px] leading-relaxed break-words">${escapeHtml(text)}</p>
            </div>
        `;
        feed.appendChild(msgDiv);
        scrollAiFeedToBottom();
    }

    function renderAiLoadingIndicator() {
        const feed = document.getElementById("aiTranscriptFeed");
        if (!feed) return null;

        const id = "ai-loading-" + Date.now();
        const loadingDiv = document.createElement("div");
        loadingDiv.id = id;
        loadingDiv.className = "flex justify-start";
        loadingDiv.innerHTML = `
            <div class="bg-surface border border-line p-3 rounded-2xl rounded-bl-xs text-ink-muted text-xs flex items-center gap-2 shadow-2xs">
                <span class="w-2 h-2 rounded-full bg-teal-500 animate-ping"></span>
                <span class="font-medium text-slate-500">Checking campus operations...</span>
            </div>
        `;
        feed.appendChild(loadingDiv);
        scrollAiFeedToBottom();
        return id;
    }

    function renderAiSystemMessage(text) {
        const feed = document.getElementById("aiTranscriptFeed");
        if (!feed) return;

        const div = document.createElement("div");
        div.className = "p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-[11px] leading-normal";
        div.innerHTML = `<span class="font-bold">Notice:</span> ${escapeHtml(text)}`;
        feed.appendChild(div);
        scrollAiFeedToBottom();
    }

    function renderAiResponseCard(data, question = "") {
        const feed = document.getElementById("aiTranscriptFeed");
        if (!feed) return;
        if (typeof data === "string") data = { answer: data, reply: data };

        const pending = data.pending_action || null;
        const token = pending ? pending.token : null;
        // The choices stand below as buttons.
        const displayBody = (data.choices || []).length ? String(data.reply).split("\n")[0] : data.reply || data.answer || "";
        const card = document.createElement("div");
        card.className = "flex justify-start";

        let confirmActionCardHtml = "";
        if (token) {
            confirmActionCardHtml = `
                <div data-ai-pending="${escapeHtml(token)}" class="mt-2.5 p-3 rounded-xl bg-amber-50/80 border border-amber-300 text-amber-950 space-y-2">
                    <div class="flex items-center gap-1.5 font-bold text-[11px] text-amber-900 uppercase tracking-wider">
                        <svg class="w-3.5 h-3.5 text-amber-600" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"/></svg>
                        Confirmation Required
                    </div>
                    <p class="text-[10px] text-amber-800 leading-tight">
                        ${escapeHtml(aiText("sayYes"))}
                    </p>
                    <div class="pt-1 flex items-center gap-2">
                        <button type="button" onclick="window.KambusAdmin.confirmAiAction(${jsArg(token)}, this)" class="flex-1 py-2 px-3 bg-teal-600 hover:bg-teal-700 text-white rounded-lg font-bold text-[11px] shadow-xs transition flex items-center justify-center gap-1.5 cursor-pointer">
                            <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7"/></svg>
                            Confirm Action
                        </button>
                        <button type="button" onclick="window.KambusAdmin.cancelAiAction(${jsArg(token)}, this)" class="py-2 px-3 bg-white hover:bg-slate-100 text-slate-700 border border-slate-300 rounded-lg font-semibold text-[11px] transition cursor-pointer">
                            Cancel
                        </button>
                    </div>
                </div>
            `;
        }

        card.innerHTML = `
            <div class="max-w-[92%] bg-surface border border-line p-3.5 rounded-2xl rounded-bl-xs text-ink shadow-2xs space-y-1.5">
                <div class="flex items-center justify-between gap-2 border-b border-line pb-1.5 text-[10px] text-ink-muted">
                    <span class="font-bold uppercase tracking-wider text-teal-600 flex items-center gap-1">
                        <svg class="w-3 h-3 text-teal-600" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M13 10V3L4 14h7v7l9-11h-7z"/></svg>
                        KAMBUS Fleet Intelligence
                    </span>
                    <button type="button" onclick="window.KambusAdmin.repeatAiSpeech(this)" data-speech="${escapeHtml(data.speech || displayBody)}" data-lang="${escapeHtml(data.lang || aiLang)}" class="hover:text-teal-600 transition" title="Listen again">
                        <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M15.536 8.464a5 5 0 010 7.072m2.828-9.9a9 9 0 010 12.728M5.586 15H4a1 1 0 01-1-1v-4a1 1 0 011-1h1.586l4.707-4.707C10.923 3.663 12 4.109 12 5v14c0 .891-1.077 1.337-1.707.707L5.586 15z"/></svg>
                    </button>
                </div>
                <div class="text-[12px] leading-relaxed text-ink space-y-1${token ? " font-semibold" : ""}">
                    ${formatAiResponseMarkdown(displayBody)}
                </div>
                ${confirmActionCardHtml}
                ${question && window.KambusAiChoices ? window.KambusAiChoices.html(data) : ""}
            </div>
        `;
        if (question) window.KambusAiChoices?.wire(card, question);

        feed.appendChild(card);
        scrollAiFeedToBottom();
    }

    function formatAiResponseMarkdown(raw) {
        if (!raw) return "";
        let formatted = escapeHtml(raw);

        // Bold formatting
        formatted = formatted.replace(/\*\*(.*?)\*\*/g, '<strong class="font-semibold text-navy-900">$1</strong>');
        // Bullet points
        formatted = formatted.replace(/^\s*[-*]\s+(.+)$/gm, '<li class="ml-4 list-disc">$1</li>');
        // Line breaks
        formatted = formatted.replace(/\n/g, "<br>");

        return formatted;
    }

    function repeatAiSpeech(btn) {
        if (!btn) return;
        const speechText = btn.getAttribute("data-speech");
        if (speechText) {
            speakAiAnswer(speechText, btn.getAttribute("data-lang") || aiLang);
        }
    }

    function aiProposalCard(buttonElem) {
        return (buttonElem && (buttonElem.closest("[data-ai-pending]") || buttonElem.parentElement)) || null;
    }

    async function postAiDecision(path, token) {
        const response = await fetch(applyCampusScope(API_BASE + path), {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": "Bearer " + getToken()
            },
            body: JSON.stringify({ token: token, lang: aiLang })
        });
        const data = await response.json().catch(() => ({}));
        return { ok: response.ok, data };
    }

    async function confirmAiAction(token, buttonElem) {
        if (!token) return;

        if (buttonElem) {
            buttonElem.disabled = true;
            buttonElem.innerHTML = `<span class="w-3 h-3 rounded-full border-2 border-white border-t-transparent animate-spin mr-1"></span> Executing...`;
        }

        try {
            // Runs exactly the stored proposal; no language model is involved.
            const { ok, data } = await postAiDecision("/admin/ai/confirm-action", token);
            if (!ok) {
                renderAiSystemMessage("Execution failed: " + (data.detail || "Unable to confirm action."));
                if (buttonElem) buttonElem.disabled = false;
                return;
            }
            clearResponseCache();
            schedulePreload();
            const resultMsg = data.message || "Action confirmed successfully.";
            const container = aiProposalCard(buttonElem);
            if (container) {
                container.removeAttribute("data-ai-pending");
                container.className = "mt-2 p-2.5 rounded-xl bg-emerald-50 border border-emerald-300 text-emerald-950 text-xs flex items-center gap-2";
                container.innerHTML = `
                    <svg class="w-4 h-4 text-emerald-600 shrink-0" fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7"/></svg>
                    <span class="font-bold text-emerald-900">${escapeHtml(resultMsg)}</span>
                `;
            }
            if (aiVoiceTurn) speakAiAnswer(data.speech || resultMsg, data.lang || aiLang);
            refreshRelevantDatasetsAfterAiAction();
        } catch (err) {
            console.error("[Admin AI] Action confirmation failed:", err);
            renderAiSystemMessage("Network error during action execution.");
            if (buttonElem) buttonElem.disabled = false;
        }
    }

    async function cancelAiAction(token, buttonElem) {
        const container = aiProposalCard(buttonElem);
        if (container) {
            container.removeAttribute("data-ai-pending");
            container.className = "mt-2 p-2 rounded-lg bg-slate-100 text-slate-500 text-[11px] italic";
            container.textContent = "Action proposal dismissed by operator.";
        }
        if (!token) return;
        try {
            // Tell the server too, so a later "yes" cannot run it.
            await postAiDecision("/admin/ai/cancel-action", token);
        } catch (err) {
            console.warn("[Admin AI] Could not cancel on the server:", err);
        }
    }

    function refreshRelevantDatasetsAfterAiAction() {
        if (typeof loadDashboard === "function") loadDashboard();
        if (typeof loadBuses === "function") loadBuses();
        if (typeof loadStudents === "function") loadStudents();
        if (typeof loadDrivers === "function") loadDrivers();
        if (typeof loadRoutes === "function") loadRoutes();
    }

    function removeAiElement(elementId) {
        if (!elementId) return;
        const el = document.getElementById(elementId);
        if (el) el.remove();
    }

    function scrollAiFeedToBottom() {
        const feed = document.getElementById("aiTranscriptFeed");
        if (feed) {
            feed.scrollTop = feed.scrollHeight;
        }
    }

    function getAnnouncementStyle(templateType) {
        const type = String(templateType || "").toUpperCase();
        if (type === "CUSTOM") {
            return { className: "announcement-card--general", icon: "bullhorn", label: "Custom" };
        }
        if (["TEMPLATE_C", "TEMPLATE_H"].includes(type)) {
            return { className: "announcement-card--urgent", icon: "alert", label: "Heads up" };
        }
        if (["TEMPLATE_A", "TEMPLATE_B", "TEMPLATE_D", "TEMPLATE_F"].includes(type)) {
            return { className: "announcement-card--bus", icon: "bus", label: "Bus update" };
        }
        if (type === "TEMPLATE_G") {
            return { className: "announcement-card--stop", icon: "map-pin", label: "Stop update" };
        }
        return { className: "announcement-card--general", icon: "bell", label: "Update" };
    }

    function formatAnnouncementTime(value) {
        const timestamp = new Date(value).getTime();
        if (!Number.isFinite(timestamp)) return formatDateTime(value);

        const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
        if (seconds < 60) return "now";
        if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
        if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
        if (seconds < 604800) return `${Math.floor(seconds / 86400)}d ago`;
        return formatDateTime(value);
    }

    async function handleAdminLogout(event) {
        if (event) event.preventDefault();

        const confirmed = await confirm("Are you sure you want to log out?");
        if (confirmed) leaveToSignIn();
    }

    function leaveToSignIn() {
        window.KambusAuth.clearToken();
        localStorage.removeItem("kambus_role");
        localStorage.removeItem("kambus_user_id");
        localStorage.removeItem("kambus_active_campus_id");
        localStorage.removeItem("kambus_ops_dashboard");
        if (window.AndroidSession && typeof window.AndroidSession.clearSession === "function") {
            try { window.AndroidSession.clearSession(); } catch (_) {}
        }
        window.location.href = LOGIN_PAGE;
    }

    function setEditStopPickerDropCoords(lat, lng) {
        const latInput = document.getElementById("editStopEveningLat");
        const lngInput = document.getElementById("editStopEveningLng");
        const display = document.getElementById("editStopDropCoordsDisplay");

        if (latInput) latInput.value = lat;
        if (lngInput) lngInput.value = lng;
        if (display) display.textContent = `Drop: ${lat.toFixed(5)}, ${lng.toFixed(5)}`;

        if (editStopPickerDropMarker) {
            editStopPickerDropMarker.setLatLng([lat, lng]);
            editStopPickerDropMarker.setIcon(createStopPickerIcon("#B02A34"));
        } else if (editStopPickerMap) {
            editStopPickerDropMarker = L.marker([lat, lng], { draggable: true, icon: createStopPickerIcon("#B02A34") }).addTo(editStopPickerMap);
            editStopPickerDropMarker.on("dragend", (e) => {
                const pos = e.target.getLatLng();
                setEditStopPickerDropCoords(pos.lat, pos.lng);
            });
        }
    }

    async function submitEditStop(event) {
        event.preventDefault();
        const form = event.target;
        const stopId = form.stop_id.value;
        const name = form.name.value.trim();
        const routeId = parseInt(form.route_id.value);
        const stopOrder = parseInt(form.stop_order.value);
        const latitude = parseFloat(form.latitude.value);
        const longitude = parseFloat(form.longitude.value);
        const eveningLat = parseFloat(document.getElementById("editStopEveningLat")?.value);
        const eveningLng = parseFloat(document.getElementById("editStopEveningLng")?.value);

        if (isNaN(latitude) || isNaN(longitude)) {
            showToast("error", "Invalid Coordinates", "Please enter valid numeric latitude and longitude.");
            return;
        }

        try {
            const body = {
                name,
                route_id: routeId,
                stop_order: stopOrder,
                latitude,
                longitude
            };
            if (!isNaN(eveningLat) && !isNaN(eveningLng)) {
                body.evening_latitude = eveningLat;
                body.evening_longitude = eveningLng;
            }
            await apiRequest(`/admin/stops/${stopId}`, {
                method: "PATCH",
                body
            });

            showToast("success", "Stop Updated", `Stop "${name}" has been updated.`);
            document.getElementById("editStopModal")?.classList.add("hidden");
            form.reset();
            loadStops();
            loadStopsDropdown();
            loadRoutesDropdown();
            loadDashboard();
        } catch (error) {
            showToast("error", "Update Failed", error.message);
        }
    }

    function initStopMapPicker(defaultLat, defaultLng) {
        const container = document.getElementById("stopPickerMapContainer");
        if (!container) return;

        const lat = defaultLat || (collegeCoords() || DEFAULT_MAP_CENTER)[0];
        const lng = defaultLng || (collegeCoords() || DEFAULT_MAP_CENTER)[1];

        if (!stopPickerMap) {
            stopPickerMap = L.map("stopPickerMapContainer").setView([lat, lng], 13);
            L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
                attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
                maxZoom: 19
            }).addTo(stopPickerMap);

            stopPickerMap.on("click", (e) => {
                if (addStopPickMode === "pickup") {
                    setStopPickerCoords(e.latlng.lat, e.latlng.lng);
                } else {
                    setStopPickerDropCoords(e.latlng.lat, e.latlng.lng);
                }
            });
        } else {
            stopPickerMap.setView([lat, lng], 13);
        }

        // Force Leaflet recalculation after modal renders (BUG-010)
        setTimeout(() => {
            if (stopPickerMap) stopPickerMap.invalidateSize();
        }, 200);

        setStopPickerCoords(lat, lng);
    }

    function setStopPickerCoords(lat, lng) {
        const latInput = document.getElementById("addStopLat");
        const lngInput = document.getElementById("addStopLng");
        const display = document.getElementById("addStopPickupCoordsDisplay");

        if (latInput) latInput.value = lat;
        if (lngInput) lngInput.value = lng;
        if (display) display.textContent = `Pickup: ${lat.toFixed(5)}, ${lng.toFixed(5)}`;

        if (stopPickerMarker) {
            stopPickerMarker.setLatLng([lat, lng]);
            stopPickerMarker.setIcon(createStopPickerIcon("#256B4C"));
        } else if (stopPickerMap) {
            stopPickerMarker = L.marker([lat, lng], { draggable: true, icon: createStopPickerIcon("#256B4C") }).addTo(stopPickerMap);
            stopPickerMarker.on("dragend", (e) => {
                const pos = e.target.getLatLng();
                setStopPickerCoords(pos.lat, pos.lng);
            });
        }
    }

    function setStopPickerDropCoords(lat, lng) {
        const latInput = document.getElementById("addStopEveningLat");
        const lngInput = document.getElementById("addStopEveningLng");
        const display = document.getElementById("addStopDropCoordsDisplay");

        if (latInput) latInput.value = lat;
        if (lngInput) lngInput.value = lng;
        if (display) display.textContent = `Drop: ${lat.toFixed(5)}, ${lng.toFixed(5)}`;

        if (stopPickerDropMarker) {
            stopPickerDropMarker.setLatLng([lat, lng]);
            stopPickerDropMarker.setIcon(createStopPickerIcon("#B02A34"));
        } else if (stopPickerMap) {
            stopPickerDropMarker = L.marker([lat, lng], { draggable: true, icon: createStopPickerIcon("#B02A34") }).addTo(stopPickerMap);
            stopPickerDropMarker.on("dragend", (e) => {
                const pos = e.target.getLatLng();
                setStopPickerDropCoords(pos.lat, pos.lng);
            });
        }
    }

    async function submitAddStop(event) {
        event.preventDefault();
        const form = event.target;
        const name = form.name.value.trim();
        const routeId = parseInt(form.route_id.value);
        const stopOrder = parseInt(form.stop_order.value);
        const latitude = parseFloat(document.getElementById("addStopLat")?.value);
        const longitude = parseFloat(document.getElementById("addStopLng")?.value);
        const eveningLat = parseFloat(document.getElementById("addStopEveningLat")?.value);
        const eveningLng = parseFloat(document.getElementById("addStopEveningLng")?.value);

        if (isNaN(latitude) || isNaN(longitude)) {
            showToast("error", "Location Required", "Please click on the map to place the stop pin.");
            return;
        }

        try {
            const body = { name, latitude, longitude };
            if (stopOrder) body.stop_order = stopOrder;
            if (!isNaN(eveningLat) && !isNaN(eveningLng)) {
                body.evening_latitude = eveningLat;
                body.evening_longitude = eveningLng;
            }
            const stop = await apiRequest(`/admin/routes/${routeId}/stops`, {
                method: "POST",
                body
            });

            showToast("success", "Stop Created", `Stop "${name}" added to route.`);
            document.getElementById("addStopModal")?.classList.add("hidden");
            if (newStopFor) {
                cachedStops = [...cachedStops, stop];
                const adding = newStopFor.who === "addStudent";
                adding ? onAddStudentBusChanged() : onAssignBusChanged();
                document.getElementById(adding ? "addStudentStop" : "assignStudentStopSelect").value = String(stop.stop_id);
            }
            form.reset();
            loadStops();
            loadStopsDropdown();
            loadRoutesDropdown();
            loadDashboard();
        } catch (e) {
            showToast("error", "Failed to Add Stop", e.message);
        }
    }

    async function deleteStop(stopId, stopName) {
        const confirmed = await confirm(`Are you sure you want to delete stop "${stopName}"?`);
        if (!confirmed) return;
        try {
            const result = await apiRequest(`/admin/stops/${stopId}`, { method: "DELETE" });
            if (result.action === "deactivated") {
                showToast("info", "Stop Deactivated", result.message || `Stop "${stopName}" has historical references and was deactivated instead of deleted.`);
            } else {
                showToast("info", "Stop Deleted", `Stop "${stopName}" removed.`);
            }
            loadStops();
            loadStopsDropdown();
            loadRoutesDropdown();
            loadDashboard();
        } catch (e) {
            showToast("error", "Delete Failed", e.message);
        }
    }

    // =========================================================================
    // 6. ROUTE MANAGEMENT (WITH OSRM ROAD MAP & STOP REORDERING BUG-009)
    // =========================================================================

    async function loadRoutes() {
        const container = document.getElementById("routesList");
        if (!container) return;

        if (isPlatformSuperAdmin() && !getSelectedCampusId()) {
            cachedRoutes = [];
            container.innerHTML = `<div class="p-8 text-center text-xs text-amber-800 bg-amber-50/60 border border-amber-200/80 rounded-xl font-semibold">No campus selected. Please select a campus from the top navigation to view its routes.</div>`;
            return;
        }


        try {
            const data = await loadList(container, "/admin/routes", `<div class="p-8 text-center text-xs text-slate-400">Loading routes...</div>`, loadRoutes);
            cachedRoutes = data.routes || [];

            if (cachedRoutes.length === 0) {
                container.innerHTML = `<div class="kx-empty-card text-xs text-slate-400">No routes configured. Click "Create Route" to start.</div>`;
                return;
            }

            // Open lists stay open when the page is redrawn
            const openRoutes = new Set(Array.from(container.querySelectorAll("details[open]"), d => d.dataset.routeId));
            container.innerHTML = cachedRoutes.map(r => `
                <div class="kx-card p-5">
                    <div class="flex flex-wrap items-start justify-between gap-3">
                        <div class="min-w-0 flex-1" style="min-width: 12rem;">
                            <div class="flex flex-wrap items-center gap-2">
                                <h3 class="text-base font-black text-slate-900">${escapeHtml(r.name)}</h3>
                                <span class="px-2 py-0.5 rounded text-[10px] font-bold bg-brand/10 text-brand whitespace-nowrap">${r.stops_count} Stops</span>
                            </div>
                            <p class="text-xs text-slate-500 mt-1">${escapeHtml(r.description || 'No description provided')}</p>
                        </div>
                        <div class="flex items-center gap-2 shrink-0 whitespace-nowrap">
                            <button type="button" onclick="window.KambusAdmin.openEditRouteModal(${idArg(r.route_id)})" class="px-2.5 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold rounded text-xs flex items-center gap-1 transition" title="Edit Route Details">
                                <svg class="w-3.5 h-3.5 shrink-0" aria-hidden="true"><use href="icons.svg#icon-pen"/></svg> Edit
                            </button>
                            <button type="button" onclick="window.KambusAdmin.previewRouteRoadMap(${idArg(r.route_id)})" class="px-3 py-1.5 bg-brand hover:bg-brandDark text-white font-bold rounded text-xs flex items-center gap-1.5 shadow-2xs">
                                <svg class="w-4 h-4 shrink-0 inline mr-1" aria-hidden="true"><use href="icons.svg#icon-route"/></svg> View map
                            </button>
                            <button type="button" onclick="window.KambusAdmin.deleteRoute(${idArg(r.route_id)}, ${jsArg(r.name)})" class="text-slate-500 hover:text-danger p-1.5 transition" title="Delete Route" aria-label="Delete route">
                                <svg class="w-4 h-4 shrink-0" aria-hidden="true"><use href="icons.svg#icon-trash"/></svg>
                            </button>
                        </div>
                    </div>

                    <!-- Stops in driving order, each with buttons to move it (BUG-009) -->
                    ${(r.stops || []).length === 0 ? '<p class="mt-3 text-slate-400 text-xs">No stops on this route yet.</p>' : `
                    <details class="route-stops" data-route-id="${escapeHtml(r.route_id)}" ${openRoutes.has(String(r.route_id)) ? 'open' : ''}>
                        <summary>Stops in order</summary>
                        <ol>
                            ${r.stops.map((stop, idx, arr) => `
                                <li>
                                    <b>${idx + 1}</b>
                                    <span>${escapeHtml(stop.name)}</span>
                                    <button type="button" ${idx === 0 ? 'disabled' : ''} onclick="window.KambusAdmin.reorderRouteStop(${idArg(r.route_id)}, ${idArg(stop.stop_id)}, 'up')" aria-label="Move ${escapeHtml(stop.name)} earlier" title="Move earlier">&uarr;</button>
                                    <button type="button" ${idx === arr.length - 1 ? 'disabled' : ''} onclick="window.KambusAdmin.reorderRouteStop(${idArg(r.route_id)}, ${idArg(stop.stop_id)}, 'down')" aria-label="Move ${escapeHtml(stop.name)} later" title="Move later">&darr;</button>
                                </li>
                            `).join("")}
                        </ol>
                    </details>`}
                </div>
            `).join("");
        } catch (e) {
            container.innerHTML = `<div class="p-8 text-center text-xs text-red-500">Failed to load routes: ${escapeHtml(e.message)}</div>`;
        }
    }

    async function reorderRouteStop(routeId, stopId, direction) {
        const route = cachedRoutes.find(r => r.route_id === routeId);
        if (!route || !route.stops) return;

        const stopIds = route.stops.map(s => s.stop_id);
        const idx = stopIds.indexOf(stopId);
        if (idx === -1) return;

        if (direction === "up" && idx > 0) {
            const temp = stopIds[idx - 1];
            stopIds[idx - 1] = stopIds[idx];
            stopIds[idx] = temp;
        } else if (direction === "down" && idx < stopIds.length - 1) {
            const temp = stopIds[idx + 1];
            stopIds[idx + 1] = stopIds[idx];
            stopIds[idx] = temp;
        } else {
            return;
        }

        try {
            await apiRequest(`/admin/routes/${routeId}/reorder-stops`, {
                method: "POST",
                body: { stop_ids: stopIds }
            });
            showToast("success", "Reordered", "Stop sequence updated.");
            loadRoutes();
        } catch (e) {
            showToast("error", "Reorder Failed", e.message);
        }
    }

    async function submitAddRoute(event) {
        event.preventDefault();
        const form = event.target;
        const name = form.name.value.trim();
        const description = form.description.value.trim();

        try {
            await apiRequest("/admin/routes", {
                method: "POST",
                body: { name, description }
            });
            showToast("success", "Route Created", `Route "${name}" created.`);
            document.getElementById("addRouteModal")?.classList.add("hidden");
            form.reset();
            loadRoutes();
            loadDashboard();
        } catch (e) {
            showToast("error", "Failed to Add Route", e.message);
        }
    }

    function openEditRouteModal(routeId) {
        const route = cachedRoutes.find(r => r.route_id === routeId);
        if (!route) return;

        document.getElementById("editRouteId").value = route.route_id;
        document.getElementById("editRouteName").value = route.name || "";
        document.getElementById("editRouteDescription").value = route.description || "";

        document.getElementById("editRouteModal")?.classList.remove("hidden");
    }

    async function submitEditRoute(event) {
        event.preventDefault();
        const form = event.target;
        const routeId = form.route_id.value;
        const name = form.name.value.trim();
        const description = form.description.value.trim();
        const submitBtn = document.getElementById("btnSubmitEditRoute");

        if (!name) {
            showToast("warning", "Validation", "Route name is required.");
            return;
        }

        try {
            if (submitBtn) {
                submitBtn.disabled = true;
                submitBtn.textContent = "Saving...";
            }

            await apiRequest(`/admin/routes/${routeId}`, {
                method: "PATCH",
                body: {
                    name,
                    description: description || null
                }
            });

            showToast("success", "Route Updated", `Route "${name}" updated successfully.`);
            document.getElementById("editRouteModal")?.classList.add("hidden");
            loadRoutes();
        } catch (e) {
            showToast("error", "Update Failed", e.message);
        } finally {
            if (submitBtn) {
                submitBtn.disabled = false;
                submitBtn.textContent = "Save Route";
            }
        }
    }

    async function deleteRoute(routeId, routeName) {
        const confirmed = await confirm(`Are you sure you want to delete route "${routeName}"? Stops and bus links will be cleared.`);
        if (!confirmed) return;
        try {
            await apiRequest(`/admin/routes/${routeId}`, { method: "DELETE" });
            showToast("info", "Route Deleted", `Route "${routeName}" removed.`);
            loadRoutes();
            loadDashboard();
        } catch (e) {
            showToast("error", "Delete Failed", e.message);
        }
    }

    async function previewRouteRoadMap(routeId) {
        const route = cachedRoutes.find(r => r.route_id === routeId) || await apiRequest(`/admin/routes/${routeId}`);
        if (!route) return;

        document.getElementById("routePreviewTitle").textContent = `${route.name} — Road Route`;
        document.getElementById("routePreviewModal")?.classList.remove("hidden");

        setTimeout(() => {
            const container = document.getElementById("routePreviewMap");
            if (!container) return;

            if (!routeMap) {
                routeMap = L.map("routePreviewMap").setView(collegeCoords() || DEFAULT_MAP_CENTER, 13);
                L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
                    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
                    maxZoom: 19
                }).addTo(routeMap);
            } else {
                routeMap.invalidateSize();
            }

            // Clear old layers
            routeMapLayers.forEach(l => routeMap.removeLayer(l));
            routeMapLayers = [];

            // Add College Pin
            const collegeAt = collegeCoords();
            if (collegeAt) routeMapLayers.push(L.marker(collegeAt, { icon: collegePinIcon() }).addTo(routeMap));

            const stops = route.stops || [];
            const latLngs = [];

            stops.forEach(s => {
                const stopIcon = L.divIcon({
                    className: "",
                    html: `<div style="background:#4A6F79;color:#fff;border-radius:50%;width:26px;height:26px;display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:900;border:2px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,0.3)">${s.stop_order}</div>`,
                    iconSize: [26, 26]
                });
                const marker = L.marker([s.latitude, s.longitude], { icon: stopIcon })
                    .bindPopup(`<strong>Stop ${s.stop_order}: ${escapeHtml(s.name)}</strong>`)
                    .addTo(routeMap);
                routeMapLayers.push(marker);
                latLngs.push([s.latitude, s.longitude]);
            });

            if (latLngs.length > 0) {
                if (collegeAt) latLngs.push(collegeAt);
                drawOsrmRoadPolyline(routeMap, latLngs, routeMapLayers);
                routeMap.fitBounds(L.latLngBounds(latLngs).pad(0.15));
            }
        }, 150);
    }

    async function drawOsrmRoadPolyline(mapInstance, coordsList, layerCollector) {
        if (coordsList.length < 2) return;
        try {
            const coordString = coordsList.map(c => `${c[1]},${c[0]}`).join(";");
            const osrmUrl = `https://router.project-osrm.org/route/v1/driving/${coordString}?overview=full&geometries=geojson`;
            const res = await fetch(osrmUrl);
            const data = await res.json();

            if (data.routes && data.routes[0]) {
                const geojson = data.routes[0].geometry;
                const roadLine = L.geoJSON(geojson, {
                    style: { color: "#4A6F79", weight: 5, opacity: 0.85 }
                }).addTo(mapInstance);
                layerCollector.push(roadLine);
            } else {
                const line = L.polyline(coordsList, { color: "#4A6F79", weight: 4, dashArray: "4, 6" }).addTo(mapInstance);
                layerCollector.push(line);
            }
        } catch {
            const line = L.polyline(coordsList, { color: "#4A6F79", weight: 4, dashArray: "4, 6" }).addTo(mapInstance);
            layerCollector.push(line);
        }
    }

    // =========================================================================
    // 6c. DRIVER COMPLAINTS CONTROLLER
    // =========================================================================

    function formatComplaintReason(reason) {
        switch (reason) {
            case "rash_driving":
                return "Rash / Reckless Driving";
            case "delay":
                return "Severe Delay";
            case "overspeeding":
                return "Overspeeding";
            case "skipped_stop":
                return "Skipped Scheduled Stop";
            case "rude_behavior":
                return "Rude / Inappropriate Behavior";
            case "harassment":
                return "Harassment";
            case "nuisance":
                return "Nuisance / Misconduct";
            case "other":
                return "Other Concern";
            default:
                return escapeHtml((reason || "Complaint").replace(/_/g, " "));
        }
    }

    async function loadComplaints() {
        loadGroupRequests("complaint");
        const container = document.getElementById("complaintsList");
        if (!container) return;

        loadDriversDropdown();

        try {
            const filterDriverSelect = document.getElementById("complaintFilterDriver");
            const filterDriverId = filterDriverSelect && filterDriverSelect.value ? filterDriverSelect.value : "";
            const endpoint = filterDriverId ? `/admin/complaints?driver_id=${filterDriverId}` : "/admin/complaints";

            const data = await loadList(container, endpoint, `<div class="p-8 text-center text-xs text-slate-400">Loading complaints...</div>`, loadComplaints);
            cachedComplaints = data.complaints || [];
            if (!filterDriverId && activeSection === "complaints") markComplaintsSeen(cachedComplaints);

            // Update KPI Stats
            const statTotal = document.getElementById("complaintsStatTotal");
            const statCorroborated = document.getElementById("complaintsStatCorroborated");
            const statDriversCount = document.getElementById("complaintsStatDriversCount");

            const total = cachedComplaints.length;
            const corroborated = cachedComplaints.filter(c => c.corroboration && c.corroboration.is_corroborated).length;
            const reportedDrivers = new Set(cachedComplaints.map(c => c.driver_id)).size;

            if (statTotal) statTotal.textContent = total;
            if (statCorroborated) statCorroborated.textContent = corroborated;
            if (statDriversCount) statDriversCount.textContent = reportedDrivers;

            filterComplaintsList();
        } catch (e) {
            container.innerHTML = `<div class="p-8 text-center text-xs text-red-500">Failed to load complaints: ${escapeHtml(e.message)}</div>`;
        }
    }

    function filterComplaintsList() {
        const container = document.getElementById("complaintsList");
        if (!container) return;

        const filterStatus = document.getElementById("complaintFilterCorroborated")?.value || "all";
        let complaints = [...cachedComplaints];

        if (filterStatus === "corroborated") {
            complaints = complaints.filter(c => c.corroboration && c.corroboration.is_corroborated);
        } else if (filterStatus === "pending") {
            complaints = complaints.filter(c => !c.corroboration || !c.corroboration.is_corroborated);
        }

        if (complaints.length === 0) {
            container.innerHTML = `<div class="kx-empty-card text-xs text-slate-400">No complaints</div>`;
            return;
        }

        container.innerHTML = complaints.map(c => {
            const isCorroborated = c.corroboration && c.corroboration.is_corroborated;
            const yesVotes = c.corroboration?.yes_count || 0;
            const noVotes = c.corroboration?.no_count || 0;
            const totalVotes = c.corroboration?.total_votes || 0;

            return `
                <div class="kx-card p-5 space-y-3.5 ${isCorroborated ? 'border-danger/30 bg-danger/10' : ''}">
                    <div class="flex flex-col sm:flex-row sm:items-start justify-between gap-2.5">
                        <div>
                            <div class="flex items-center gap-2 flex-wrap">
                                <span class="font-black text-sm text-slate-900">${formatComplaintReason(c.reason)}</span>
                                ${c.target_student_id ? `
                                    <span class="px-2 py-0.5 rounded text-[10px] font-bold bg-purple-100 text-purple-800 border border-purple-200">Peer Report</span>
                                    <span class="px-2 py-0.5 rounded text-[10px] font-bold bg-indigo-50 text-indigo-700 border border-indigo-200 capitalize">Audience: ${escapeHtml(c.audience || 'both')}</span>
                                ` : ''}
                                ${isCorroborated ? `
                                    <span class="px-2.5 py-0.5 rounded-full text-[10px] font-black bg-danger/10 text-danger border border-danger/20 flex items-center gap-1">
                                        <svg class="w-3.5 h-3.5 shrink-0 inline mr-1" aria-hidden="true"><use href="icons.svg#icon-alert"/></svg> CORROBORATED
                                    </span>
                                ` : `
                                    <span class="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 text-slate-600">
                                        ${escapeHtml(c.status.toUpperCase())}
                                    </span>
                                `}
                            </div>
                            <p class="text-xs text-slate-400 mt-1 font-semibold">
                                Reported on ${formatDateTime(c.created_at)} &bull; By <strong>${escapeHtml(c.student_name)}</strong> (${escapeHtml(c.roll_number || 'Student')})
                            </p>
                        </div>

                        <!-- Target Info Tag -->
                        ${c.target_student_id ? `
                            <div class="bg-purple-50 border border-purple-200 rounded p-2.5 flex items-center gap-3 shrink-0 self-start">
                                <div>
                                    <span class="px-1.5 py-0.5 rounded text-[9px] font-extrabold bg-purple-200 text-purple-900 uppercase">Target Student</span>
                                    <p class="text-xs font-black text-slate-900 mt-0.5">${escapeHtml(c.target_student_name || 'Student #' + c.target_student_id)}</p>
                                    <p class="text-[10px] font-mono text-slate-500">${escapeHtml(c.target_student_roll_number || '')}</p>
                                </div>
                            </div>
                        ` : `
                            <div class="bg-slate-50 border border-slate-200 rounded p-2.5 flex items-center gap-3 shrink-0 self-start">
                                <div>
                                    <p class="text-xs font-black text-slate-900">${escapeHtml(c.driver_name || 'Driver')}</p>
                                    <p class="text-[10px] font-mono text-slate-500">${escapeHtml(c.driver_code || '')} &bull; ${c.bus_number ? `Bus ${escapeHtml(c.bus_number)}` : 'Bus Unassigned'}</p>
                                </div>
                                <span class="px-2 py-1 rounded-lg bg-warn/10 text-warn text-[10px] font-black" title="Driver total lifetime complaints">
                                    ${c.driver_total_complaints || 1} Total
                                </span>
                            </div>
                        `}
                    </div>

                    <!-- Description -->
                    ${c.description ? `
                        <div class="p-3 bg-slate-50 rounded border border-slate-100 text-xs text-slate-700 leading-relaxed">
                            <span class="font-bold text-slate-900">Student Comment:</span> ${escapeHtml(c.description)}
                        </div>
                    ` : ''}

                    <!-- Peer Corroboration Box -->
                    <div class="pt-2 border-t border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                        <div class="flex items-center gap-2 flex-wrap">
                            <span class="text-slate-500 font-bold">Peer Verification:</span>
                            <span class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-ok/10 text-ok border border-ok/20">
                                ${yesVotes} Agreed
                            </span>
                            <span class="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-slate-100 text-slate-600 border border-slate-200">
                                ${noVotes} Disagreed
                            </span>
                            <span class="text-[11px] text-slate-400">(${totalVotes} peer ${totalVotes === 1 ? 'vote' : 'votes'})</span>
                        </div>
                        <div class="flex items-center gap-2">
                            ${isSuperAdmin() ? `
                                <button type="button" onclick="window.KambusAdmin.openComplaintDetailModal(${idArg(c.complaint_id)})" class="px-2.5 py-1 bg-brand/10 hover:bg-brand/10 border border-purple-200 text-brand font-bold text-[11px] rounded-lg transition flex items-center gap-1.5 shadow-2xs">
                                    <svg class="w-3.5 h-3.5 shrink-0 inline mr-1" aria-hidden="true"><use href="icons.svg#icon-user-shield"/></svg> <span>Super-Admin Detail</span>
                                </button>
                            ` : ''}
                            <span class="text-[11px] text-slate-400">
                                #${escapeHtml(c.complaint_id)}
                            </span>
                        </div>
                    </div>
                </div>
            `;
        }).join("");
    }

    async function openComplaintDetailModal(complaintId) {
        const modal = document.getElementById("complaintDetailModal");
        if (!modal) return;
        modal.classList.remove("hidden");

        const nameEl = document.getElementById("complaintDetailComplainantName");
        const metaEl = document.getElementById("complaintDetailComplainantMeta");
        const badgeEl = document.getElementById("complaintDetailReasonBadge");
        const descEl = document.getElementById("complaintDetailDescriptionBox");
        const yesEl = document.getElementById("complaintDetailYesCount");
        const noEl = document.getElementById("complaintDetailNoCount");
        const totalEl = document.getElementById("complaintDetailTotalCount");
        const votersListEl = document.getElementById("complaintDetailVotersList");

        if (nameEl) nameEl.textContent = "Loading...";
        if (votersListEl) votersListEl.innerHTML = `<div class="p-4 text-center text-xs text-slate-400">Loading voter records...</div>`;

        try {
            const data = await apiRequest(`/admin/complaints/${complaintId}/detail`);
            if (nameEl) nameEl.textContent = `${data.complainant?.student_name || data.complainant?.name || "Student"} (${data.complainant?.roll_number || "—"})`;
            if (metaEl) metaEl.textContent = `Dept: ${data.complainant?.department || "—"} • Email: ${data.complainant?.email || "—"} • Phone: ${data.complainant?.phone || "—"}`;
            if (badgeEl) badgeEl.textContent = formatComplaintReason(data.reason);
            if (descEl) descEl.textContent = data.description ? `Student Comment: "${data.description}"` : "No description provided.";

            if (yesEl) yesEl.textContent = data.corroboration?.yes_count || 0;
            if (noEl) noEl.textContent = data.corroboration?.no_count || 0;
            if (totalEl) totalEl.textContent = data.corroboration?.total_votes || 0;

            const voters = data.voters || [];
            if (voters.length === 0) {
                if (votersListEl) votersListEl.innerHTML = `<div class="p-4 text-center text-xs text-slate-400 bg-slate-50 rounded border border-slate-100">No students have voted on this complaint yet.</div>`;
            } else {
                if (votersListEl) {
                    votersListEl.innerHTML = voters.map(v => `
                        <div class="p-2.5 rounded-xl border ${v.vote === 'yes' ? 'border-ok/30 bg-ok/10' : 'border-slate-200 bg-slate-50'} flex items-center justify-between text-xs">
                            <div>
                                <p class="font-bold text-slate-900">${escapeHtml(v.student_name)} <span class="text-slate-500 font-normal">(${escapeHtml(v.roll_number || '—')})</span></p>
                                <p class="text-[10px] text-slate-400">Dept: ${escapeHtml(v.department || '—')} • Voted ${formatDateTime(v.created_at)}</p>
                            </div>
                            <span class="px-2.5 py-1 rounded-lg font-black text-xs ${v.vote === 'yes' ? 'bg-ok/10 text-ok' : 'bg-slate-200 text-slate-700'}">
                                ${v.vote === 'yes' ? 'Agreed (Yes)' : 'Disagreed (No)'}
                            </span>
                        </div>
                    `).join("");
                }
            }
        } catch (e) {
            if (votersListEl) votersListEl.innerHTML = `<div class="p-4 text-center text-xs text-danger">Failed to load details: ${escapeHtml(e.message)}</div>`;
        }
    }

    // =========================================================================
    // 6d. TEMPORARY STOP AUDIT LOGS
    // =========================================================================

    let cachedTempStopLogs = [];

    async function loadTemporaryStopLogs() {
        const container = document.getElementById("tempStopLogsList");
        if (!container) return;


        try {
            const data = await loadList(container, "/admin/temporary-stop-requests", `<tr><td colspan="8" class="p-8 text-center text-xs text-slate-400">Loading temporary stop logs...</td></tr>`, loadTemporaryStopLogs);
            cachedTempStopLogs = Array.isArray(data) ? data : [];
            filterTempStopLogs();
        } catch (e) {
            container.innerHTML = `<tr><td colspan="8" class="p-8 text-center text-xs text-danger">Failed to load temporary stop logs: ${escapeHtml(e.message)}</td></tr>`;
        }
    }

    function filterTempStopLogs() {
        const container = document.getElementById("tempStopLogsList");
        if (!container) return;

        const filterStatus = document.getElementById("tempStopFilterStatus")?.value || "all";
        let logs = cachedTempStopLogs.filter(l => l.request_type !== "permanent");  // those have their own list

        if (filterStatus !== "all") {
            logs = logs.filter(l => l.status === filterStatus);
        }

        if (logs.length === 0) {
            container.innerHTML = `<tr><td colspan="8" class="p-8 text-center text-xs text-slate-400">No temporary stop change logs found.</td></tr>`;
            return;
        }

        container.innerHTML = logs.map(l => {
            const statusBadge = l.status === "active"
                ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-black bg-ok/10 text-ok">ACTIVE</span>'
                : l.status === "scheduled"
                ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-black bg-brand/10 text-brand">SCHEDULED</span>'
                : l.status === "approved"
                ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-black bg-ok/10 text-ok">APPROVED</span>'
                : l.status === "approved_scheduled"
                ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-black bg-sky-100 text-sky-700">APPROVED · NOT STARTED</span>'
                : l.status === "pending_admin_approval"
                ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-black bg-amber-100 text-amber-700">PENDING APPROVAL</span>'
                : l.status === "rejected"
                ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-black bg-danger/10 text-danger">REJECTED</span>'
                : l.status === "cancelled"
                ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-black bg-slate-100 text-slate-600">CANCELLED</span>'
                : `<span class="px-2 py-0.5 rounded-full text-[10px] font-black bg-slate-100 text-slate-600">${escapeHtml(l.status.toUpperCase())}</span>`;

            const matchDetail = l.is_approximate_match
                ? `<span class="text-brand font-semibold text-[11px]">~${l.match_distance_m != null ? Math.round(l.match_distance_m) + 'm off route' : 'Approximate'}</span>`
                : '<span class="text-ok font-semibold text-[11px]">Exact Stop Match</span>';

            const approvalActions = l.status === "pending_admin_approval"
                ? `
                    <button type="button" onclick="window.KambusAdmin.approveTemporaryStopRequest(${Number(l.request_id)})" class="px-2 py-1 bg-emerald-100 text-emerald-800 hover:bg-emerald-600 hover:text-white rounded text-[11px] font-bold mr-1 transition" title="Approve">Approve</button>
                    <button type="button" onclick="window.KambusAdmin.rejectTemporaryStopRequest(${Number(l.request_id)})" class="px-2 py-1 bg-rose-100 text-rose-800 hover:bg-rose-600 hover:text-white rounded text-[11px] font-bold mr-1 transition" title="Reject">Reject</button>
                  `
                : '';

            return `
                <tr class="border-b border-slate-100 hover:bg-slate-50/50">
                    <td class="px-4 py-3 font-bold text-slate-900">${escapeHtml(l.student_name)} <span class="text-slate-400 font-normal">(${escapeHtml(l.student_roll_number || '—')})</span></td>
                    <td class="px-4 py-3 text-slate-600">${escapeHtml(l.original_stop_name || '—')}</td>
                    <td class="px-4 py-3 font-bold text-navy">${escapeHtml(l.temporary_stop_name || '—')}</td>
                    <td class="px-4 py-3 font-bold text-slate-800">${escapeHtml(l.target_bus_number || 'Bus ' + (l.target_bus_id || '—'))}</td>
                    <td class="px-4 py-3 font-mono text-[11px] text-slate-500">${escapeHtml(l.start_date)} &rarr; ${escapeHtml(l.end_date)}</td>
                    <td class="px-4 py-3">${matchDetail}</td>
                    <td class="px-4 py-3">${statusBadge}</td>
                    <td class="px-4 py-3 text-right">
                        ${approvalActions}
                        <button type="button" onclick="window.KambusAdmin.deleteTemporaryStopChange(${Number(l.request_id)})" class="p-1 text-slate-500 hover:text-danger transition" title="Delete this stop change">
                            <svg class="w-4 h-4 shrink-0" aria-hidden="true"><use href="icons.svg#icon-trash"/></svg>
                        </button>
                    </td>
                </tr>
            `;
        }).join("");
    }

    async function approveTemporaryStopRequest(requestId) {
        try {
            await apiRequest(`/admin/temporary-stop-requests/${requestId}/approve`, { method: "POST" });
            showToast("success", "Approved", "Stop change request approved.");
            loadTemporaryStopLogs();
        } catch (e) {
            showToast("error", "Approval Failed", e.message);
        }
    }

    async function rejectTemporaryStopRequest(requestId) {
        try {
            await apiRequest(`/admin/temporary-stop-requests/${requestId}/reject`, { method: "POST" });
            showToast("info", "Rejected", "Stop change request rejected.");
            loadTemporaryStopLogs();
        } catch (e) {
            showToast("error", "Rejection Failed", e.message);
        }
    }

    async function deleteTemporaryStopChange(requestId) {
        const permanent = cachedPermanentStopRequests.find(l => (l.request_id || l.id) === requestId);
        const change = permanent || cachedTempStopLogs.find(l => l.request_id === requestId);
        const who = change
            ? `${change.student_name} (${change.student_roll_number || "no roll number"})`
            : `request #${requestId}`;
        const isLive = change && ["active", "scheduled", "pending_admin_approval"].includes(change.status);
        const question = permanent
            ? `Delete the permanent stop request of ${who}? This cannot be undone.`
            : isLive
            ? `Delete the temporary stop change for ${who}?\n\nIt stops applying now and the student is told they are back on their regular stop and bus. This cannot be undone.`
            : `Delete this temporary stop change for ${who}? This cannot be undone.`;
        const confirmed = await confirm(question);
        if (!confirmed) return;

        try {
            await apiRequest(`/admin/temporary-stop-requests/${requestId}`, { method: "DELETE" });
            showToast("success", "Deleted", "The stop change was deleted.");
            loadTemporaryStopLogs();
            if (typeof loadPermanentStopRequests === "function") loadPermanentStopRequests();
        } catch (e) {
            showToast("error", "Delete Failed", e.message);
        }
    }

    // =========================================================================
    // 6e. PERMANENT STOP CHANGE REQUESTS
    // =========================================================================

    let cachedPermanentStopRequests = [];

    async function loadPermanentStopRequests() {
        const container = document.getElementById("permStopRequestsList");
        const loadingHtml = `<tr><td colspan="8" class="p-8 text-center text-xs text-slate-400">Loading permanent stop change requests...</td></tr>`;

        try {
            const data = await (container
                ? loadList(container, "/admin/permanent-stop-requests", loadingHtml, loadPermanentStopRequests)
                : cachedGet("/admin/permanent-stop-requests", loadPermanentStopRequests));
            cachedPermanentStopRequests = Array.isArray(data) ? data : [];
            filterPermanentStopRequests();
        } catch (e) {
            if (container) {
                container.innerHTML = `<tr><td colspan="8" class="p-8 text-center text-xs text-danger">Failed to load permanent stop change requests: ${escapeHtml(e.message)}</td></tr>`;
            }
        }
    }

    function filterPermanentStopRequests() {
        const container = document.getElementById("permStopRequestsList");
        if (!container) return;

        const filterStatus = document.getElementById("permStopFilterStatus")?.value || "all";
        let requests = [...cachedPermanentStopRequests];

        if (filterStatus !== "all") {
            requests = requests.filter(r => r.status === filterStatus
                || (filterStatus === "approved" && r.status === "approved_scheduled"));
        }

        if (requests.length === 0) {
            container.innerHTML = `<tr><td colspan="8" class="p-8 text-center text-xs text-slate-400">No permanent stop change requests found.</td></tr>`;
            return;
        }

        container.innerHTML = requests.map(r => {
            const statusBadge = r.status === "approved"
                ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-black bg-emerald-100 text-emerald-800">APPROVED</span>'
                : r.status === "approved_scheduled"
                ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-black bg-sky-100 text-sky-800">APPROVED · STARTS ${escapeHtml(r.effective_date || '')}</span>`
                : r.status === "pending_admin_approval"
                ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-black bg-amber-100 text-amber-800">PENDING APPROVAL</span>'
                : r.status === "rejected"
                ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-black bg-rose-100 text-rose-800">REJECTED</span>'
                : `<span class="px-2 py-0.5 rounded-full text-[10px] font-black bg-slate-100 text-slate-600">${escapeHtml(r.status.toUpperCase())}</span>`;

            const reasonDisplay = r.admin_notes
                ? `<span class="text-slate-700 font-medium">${escapeHtml(r.reason || '—')}</span><div class="text-[10px] text-rose-600 mt-0.5 font-semibold">Note: ${escapeHtml(r.admin_notes)}</div>`
                : `<span class="text-slate-600">${escapeHtml(r.reason || '—')}</span>`;

            const isPending = r.status === "pending_admin_approval" || r.status === "pending";
            const reqId = Number(r.request_id || r.id);
            const actions = r.status === "approved_scheduled"
                ? `
                    <button type="button" onclick="window.KambusAdmin.rejectPermanentStopRequest(${idArg(reqId)})" style="display:inline-flex;align-items:center;justify-content:center;background:#ffffff;color:#B02A34;padding:5px 10px;border-radius:6px;font-size:11px;font-weight:700;cursor:pointer;border:1px solid #F0C4C7;" title="Withdraw approval before it starts">Withdraw</button>
                  `
                : isPending
                ? `
                    <button type="button" onclick="window.KambusAdmin.approvePermanentStopRequest(${idArg(reqId)})" style="display:inline-flex;align-items:center;justify-content:center;background:#256B4C;color:#ffffff;padding:5px 10px;border-radius:6px;font-size:11px;font-weight:700;cursor:pointer;border:none;margin-right:6px;box-shadow:0 1px 2px rgba(0,0,0,0.05);" title="Approve Request">Approve</button>
                    <button type="button" onclick="window.KambusAdmin.rejectPermanentStopRequest(${idArg(reqId)})" style="display:inline-flex;align-items:center;justify-content:center;background:#B02A34;color:#ffffff;padding:5px 10px;border-radius:6px;font-size:11px;font-weight:700;cursor:pointer;border:none;box-shadow:0 1px 2px rgba(0,0,0,0.05);" title="Reject Request">Reject</button>
                  `
                : "";

            let desiredDisplay = `<span class="font-bold text-navy">${escapeHtml(r.desired_stop_name || '—')}</span>`;
            if (r.morning_stop_name || r.evening_stop_name) {
                const parts = [];
                if (r.morning_stop_name) {
                    parts.push(`<div class="text-[11px]"><span class="text-emerald-700 font-bold uppercase text-[10px]">Morning:</span> <span class="font-bold text-slate-800">${escapeHtml(r.morning_stop_name)}</span></div>`);
                }
                if (r.evening_stop_name) {
                    parts.push(`<div class="text-[11px]"><span class="text-rose-700 font-bold uppercase text-[10px]">Evening:</span> <span class="font-bold text-slate-800">${escapeHtml(r.evening_stop_name)}</span></div>`);
                }
                desiredDisplay = parts.join("");
            }
            if (r.selected_latitude && r.selected_longitude) {
                desiredDisplay += `<div class="text-[10px] text-slate-400 font-mono mt-0.5">${Number(r.selected_latitude).toFixed(5)}, ${Number(r.selected_longitude).toFixed(5)}</div>`;
            }

            return `
                <tr class="border-b border-slate-100 hover:bg-slate-50/50">
                    <td class="px-4 py-3 font-bold text-slate-900">
                        ${escapeHtml(r.student_name)}
                        <span class="text-slate-400 font-normal">(${escapeHtml(r.student_roll_number || '—')})</span>
                    </td>
                    <td class="px-4 py-3 text-slate-600">${escapeHtml(r.original_stop_name || '—')}</td>
                    <td class="px-4 py-3">${desiredDisplay}</td>
                    <td class="px-4 py-3 font-bold text-slate-800">${escapeHtml(r.target_bus_number ? 'Bus ' + r.target_bus_number : '—')}</td>
                    <td class="px-4 py-3 font-mono text-[11px] text-slate-500">${escapeHtml(r.effective_date || '—')}</td>
                    <td class="px-4 py-3 text-xs max-w-xs">${reasonDisplay}</td>
                    <td class="px-4 py-3">${statusBadge}</td>
                    <td class="px-4 py-3 text-right whitespace-nowrap">
                        ${actions}
                        <button type="button" onclick="window.KambusAdmin.deleteTemporaryStopChange(${idArg(reqId)})" class="p-1 text-slate-500 hover:text-danger transition" title="Delete this stop change">
                            <svg class="w-4 h-4 shrink-0" aria-hidden="true"><use href="icons.svg#icon-trash"/></svg>
                        </button>
                    </td>
                </tr>
            `;
        }).join("");
    }

    async function approvePermanentStopRequest(requestId) {
        try {
            const result = await apiRequest(`/admin/permanent-stop-requests/${requestId}/approve`, { method: "POST" });
            showToast("success", "Approved", (result && result.status === "approved_scheduled")
                ? `Approved. The student's new stop starts on ${result.effective_date}.`
                : "Permanent stop change approved. Student regular stop updated.");
            loadPermanentStopRequests();
            if (typeof loadTemporaryStopLogs === "function") loadTemporaryStopLogs();
        } catch (e) {
            showToast("error", "Approval Failed", e.message);
        }
    }

    async function rejectPermanentStopRequest(requestId) {
        try {
            const reason = await prompt("Enter reason for rejection (optional):");
            if (reason === null || reason === undefined) return;
            const trimmedReason = typeof reason === "string" ? reason.trim() : String(reason).trim();
            await apiRequest(`/admin/permanent-stop-requests/${requestId}/reject`, {
                method: "POST",
                body: JSON.stringify({ reason: trimmedReason || undefined })
            });
            showToast("info", "Rejected", "Permanent stop change request rejected.");
            loadPermanentStopRequests();
            if (typeof loadTemporaryStopLogs === "function") loadTemporaryStopLogs();
        } catch (e) {
            showToast("error", "Rejection Failed", e.message);
        }
    }

    // =========================================================================
    // 6c. GEOFENCE ENTRY LOG
    // =========================================================================

    async function loadGeofenceLogs() {
        const container = document.getElementById("geofenceLogsList");
        if (!container) return;


        try {
            const data = await loadList(container, "/admin/geofence-logs", `<tr><td colspan="4" class="p-8 text-center text-xs text-slate-400">Loading geofence entry logs...</td></tr>`, loadGeofenceLogs);
            const logs = data.logs || [];

            if (logs.length === 0) {
                container.innerHTML = `<tr><td colspan="4" class="p-8 text-center text-xs text-slate-400">No geofence entry logs found.</td></tr>`;
                return;
            }

            container.innerHTML = logs.map(log => {
                const latitude = Number(log.latitude);
                const longitude = Number(log.longitude);
                const location = Number.isFinite(latitude) && Number.isFinite(longitude)
                    ? `${latitude.toFixed(6)}, ${longitude.toFixed(6)}`
                    : "Location unavailable";

                return `
                    <tr class="border-b border-slate-100 last:border-0 hover:bg-slate-50/70">
                        <td class="px-4 py-3 font-black text-slate-900">${escapeHtml(log.bus_number ? `Bus ${log.bus_number}` : `Bus #${log.bus_id}`)}</td>
                        <td class="px-4 py-3 text-slate-700 font-semibold">${escapeHtml(log.driver_name || "Unassigned")}</td>
                        <td class="px-4 py-3 text-slate-500">${formatDateTime(log.entry_time)}</td>
                        <td class="px-4 py-3 font-mono text-[11px] text-slate-500">${escapeHtml(location)}</td>
                    </tr>
                `;
            }).join("");
        } catch (e) {
            container.innerHTML = `<tr><td colspan="4" class="p-8 text-center text-xs text-red-500">Failed to load geofence entry logs: ${escapeHtml(e.message)}</td></tr>`;
        }
    }

    // =========================================================================
    // COLLEGE LOCATION (each college's own admin, or the super-admin for any)
    // =========================================================================

    let collegeMap = null;
    let collegeMapMarker = null;
    let collegeBeingPlaced = null;
    let liveCollegeMarker = null;

    function activeCollege() {
        const id = isPlatformSuperAdmin() ? getSelectedCampusId() : getJwtPayload()?.campus_id;
        return (cachedCampuses || []).find(c => c.id === id) || null;
    }

    /** [lat, lng] of a college, or null while nobody has placed it. */
    function collegeCoords(college = activeCollege()) {
        if (college && college.location === undefined) return DEFAULT_MAP_CENTER;  // older server
        const place = college?.location;
        return place ? [Number(place.latitude), Number(place.longitude)] : null;
    }

    function collegePinIcon() {
        return L.divIcon({
            className: "",
            html: `<div style="background:var(--navy);color:#fff;border-radius:4px;padding:4px 8px;font-size:11px;font-weight:700;border:1px solid var(--line);display:flex;align-items:center;gap:4px;"><svg style="width:12px;height:12px;fill:none;stroke:currentColor;stroke-width:2;"><use href="icons.svg#icon-kambus"/></svg> College</div>`,
            iconSize: [110, 24]
        });
    }

    function drawLiveCollege() {
        if (!liveMap) return;
        const at = collegeCoords();
        if (liveCollegeMarker) liveMap.removeLayer(liveCollegeMarker);
        liveCollegeMarker = at ? L.marker(at, { icon: collegePinIcon() }).addTo(liveMap) : null;
    }

    /** Called whenever the college list or the chosen college changes. */
    function refreshCollegeLocation() {
        const college = activeCollege();
        document.getElementById("collegeLocationNotice")?.classList.toggle("hidden", !college || Boolean(collegeCoords(college)));
        document.getElementById("btnCollegeLocation")?.classList.toggle("hidden", !college);
        // An older server does not know office numbers yet: ask for nothing.
        const knowsOffice = Boolean(college) && college.office_phone !== undefined;
        const shown = document.getElementById("officePhoneShown");
        if (shown) shown.textContent = (knowsOffice && college.office_phone) || "";
        document.getElementById("officePhoneLine")?.classList.toggle("hidden", !knowsOffice || !college.office_phone);
        document.getElementById("officePhoneNotice")?.classList.toggle("hidden", !knowsOffice || Boolean(college.office_phone));
        drawLiveCollege();
    }

    function setCollegePin(lat, lng, move = false) {
        if (!collegeMap) return;
        if (collegeMapMarker) {
            collegeMapMarker.setLatLng([lat, lng]);
        } else {
            collegeMapMarker = L.marker([lat, lng], { draggable: true, icon: createStopPickerIcon("#173541") }).addTo(collegeMap);
            collegeMapMarker.on("dragend", e => {
                const at = e.target.getLatLng();
                setCollegePin(at.lat, at.lng);
            });
        }
        if (move) collegeMap.setView([lat, lng], 16);
        document.getElementById("collegeLocationText").textContent = `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
        document.getElementById("btnSaveCollegeLocation").disabled = false;
    }

    function openCollegeLocationModal(campusId = null) {
        const college = campusId ? cachedCampuses.find(c => c.id === campusId) : activeCollege();
        if (!college) {
            showToast("error", "Choose a college", "Select a college at the top first.");
            return;
        }
        collegeBeingPlaced = college;
        document.getElementById("collegeLocationName").textContent = college.name;
        document.getElementById("collegeLocationText").textContent = "Not set yet";
        document.getElementById("collegeSearch").value = "";
        document.getElementById("collegeSearchResults").replaceChildren();
        document.getElementById("collegeLocationError").classList.add("hidden");
        document.getElementById("btnSaveCollegeLocation").disabled = true;
        document.getElementById("collegeLocationModal").classList.remove("hidden");

        setTimeout(() => {
            const at = collegeCoords(college);
            if (!collegeMap) {
                collegeMap = L.map("collegeLocationMap");
                L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
                    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
                    maxZoom: 19
                }).addTo(collegeMap);
                collegeMap.on("click", e => setCollegePin(e.latlng.lat, e.latlng.lng));
            }
            collegeMap.invalidateSize();
            if (collegeMapMarker) {
                collegeMap.removeLayer(collegeMapMarker);
                collegeMapMarker = null;
            }
            collegeMap.setView(at || DEFAULT_MAP_CENTER, at ? 16 : 6);
            if (at) setCollegePin(at[0], at[1]);
        }, 150);
    }

    function closeCollegeLocationModal() {
        document.getElementById("collegeLocationModal")?.classList.add("hidden");
        collegeBeingPlaced = null;
    }

    function showCollegeLocationError(text) {
        const box = document.getElementById("collegeLocationError");
        box.textContent = text;
        box.classList.toggle("hidden", !text);
    }

    /** "17.98, 79.53" as copied from Google Maps, or null. */
    function parseCoordinates(text) {
        const match = String(text).trim().match(/^\(?\s*(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*\)?$/);
        if (!match) return null;
        const lat = Number(match[1]);
        const lng = Number(match[2]);
        return Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? [lat, lng] : null;
    }

    async function searchCollegePlace(event) {
        event.preventDefault();
        const text = document.getElementById("collegeSearch").value.trim();
        const results = document.getElementById("collegeSearchResults");
        results.replaceChildren();
        showCollegeLocationError("");
        if (!text) return;
        const typed = parseCoordinates(text);
        if (typed) {
            setCollegePin(typed[0], typed[1], true);
            return;
        }
        try {
            const res = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=5&q=${encodeURIComponent(text)}`);
            if (!res.ok) throw new Error();
            const places = await res.json();
            if (!places.length) {
                showCollegeLocationError("Nothing found. Try the town name, then move the map and tap the gate.");
                return;
            }
            places.forEach(place => {
                const button = document.createElement("button");
                button.type = "button";
                button.className = "w-full text-left px-3 py-2.5 border-b border-line text-xs text-navy";
                button.textContent = place.display_name;
                button.onclick = () => {
                    results.replaceChildren();
                    setCollegePin(Number(place.lat), Number(place.lon), true);
                };
                results.appendChild(button);
            });
        } catch (_) {
            showCollegeLocationError("Search is not available right now. Move the map and tap the gate.");
        }
    }

    async function saveCollegeLocation() {
        const college = collegeBeingPlaced;
        if (!college || !collegeMapMarker) return;
        const at = collegeMapMarker.getLatLng().wrap();
        const button = document.getElementById("btnSaveCollegeLocation");
        button.disabled = true;
        showCollegeLocationError("");
        try {
            const saved = await apiRequest(`/admin/campus-location?campus_id=${college.id}`, {
                method: "PUT",
                body: { latitude: at.lat, longitude: at.lng }
            });
            college.location = saved.location;
            const cached = cachedCampuses.find(c => c.id === college.id);
            if (cached) cached.location = saved.location;
            closeCollegeLocationModal();
            refreshCollegeLocation();
            showToast("success", "Location saved", `Maps and routes of ${college.name} now use this place.`);
            if (activeSection === "campuses") loadCampuses();
        } catch (error) {
            showCollegeLocationError(typeof error.message === "string" ? error.message : "Could not save. Please try again.");
            button.disabled = false;
        }
    }

    // The number this college's students, parents and drivers call.
    let officePhoneCollege = null;

    function openOfficePhoneModal(campusId = null) {
        const college = campusId ? cachedCampuses.find(c => c.id === campusId) : activeCollege();
        if (!college) {
            showToast("error", "Choose a college", "Select a college at the top first.");
            return;
        }
        officePhoneCollege = college;
        document.getElementById("officePhoneCollege").textContent = college.name;
        document.getElementById("officePhoneInput").value = college.office_phone || "";
        document.getElementById("officePhoneError").classList.add("hidden");
        document.getElementById("officePhoneModal").classList.remove("hidden");
        document.getElementById("officePhoneInput").focus();
    }

    function closeOfficePhoneModal() {
        document.getElementById("officePhoneModal")?.classList.add("hidden");
        officePhoneCollege = null;
    }

    async function saveOfficePhone(event) {
        event.preventDefault();
        const college = officePhoneCollege;
        if (!college) return;
        const typed = document.getElementById("officePhoneInput").value.trim();
        const errorBox = document.getElementById("officePhoneError");
        const button = document.getElementById("btnSaveOfficePhone");
        errorBox.classList.add("hidden");
        if (!typed && college.office_phone &&
            !await confirm(`Remove the office number of ${college.name}? Nobody can call the office from the app then.`)) return;
        button.disabled = true;
        try {
            const saved = await apiRequest(`/admin/campus-office-phone?campus_id=${college.id}`, {
                method: "PUT",
                body: { office_phone: typed }
            });
            for (const known of [college, cachedCampuses.find(c => c.id === college.id)]) {
                if (known) known.office_phone = saved.office_phone;
            }
            closeOfficePhoneModal();
            refreshCollegeLocation();
            showToast("success", saved.office_phone ? "Office number saved" : "Office number removed",
                saved.office_phone ? `The apps of ${college.name} now call ${saved.office_phone}.` : `The apps of ${college.name} show no office number now.`);
            if (activeSection === "campuses") loadCampuses();
        } catch (error) {
            errorBox.textContent = typeof error.message === "string" ? error.message : "Could not save. Please try again.";
            errorBox.classList.remove("hidden");
        } finally {
            button.disabled = false;
        }
    }

    // =========================================================================
    // 7. LIVE FLEET MONITORING MAP
    // =========================================================================

    function initLiveMap() {
        const container = document.getElementById("adminLiveMap");
        if (!container) return;

        if (!liveMap) {
            liveMap = L.map("adminLiveMap").setView(collegeCoords() || DEFAULT_MAP_CENTER, 13);
            L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
                attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
                maxZoom: 19
            }).addTo(liveMap);

            drawLiveCollege();
        } else {
            liveMap.invalidateSize();
        }

        if (!liveTrackingInterval) {
            loadLiveTracking();
            liveTrackingInterval = setInterval(loadLiveTracking, 6000);
        }
    }

    async function loadLiveTracking() {
        if (!liveMap) return;
        try {
            const data = await apiRequest("/admin/live-tracking");
            const buses = data.buses || [];

            // Track which bus IDs are still active this poll cycle
            const activeBusIds = new Set();
            const jams = [];

            buses.forEach(bus => {
                const isActive = bus.trip_status === "active" &&
                    bus.latest_location &&
                    bus.latest_location.latitude &&
                    bus.latest_location.longitude;

                if (isActive) {
                    activeBusIds.add(bus.bus_id);

                    const lat = bus.latest_location.latitude;
                    const lng = bus.latest_location.longitude;

                    const traffic = bus.traffic || null;
                    const delay = window.KambusTraffic?.delayMinutes(traffic) || 0;
                    if (traffic?.status === "ready") jams.push(...(traffic.jams || []));

                    const busIcon = L.divIcon({
                        className: "",
                        html: `
                            <div style="
                                background: #173541;
                                color: #ffffff;
                                border-radius: 12px;
                                padding: 4px 8px;
                                font-size: 11px;
                                font-weight: 600;
                                white-space: nowrap;
                                border: 2px solid #ffffff;
                                display: inline-flex; align-items: center; gap: 4px;
                                box-shadow: 0 3px 8px rgba(0,0,0,0.35);
                            ">
                                <span>Bus ${escapeHtml(bus.bus_number)}</span>
                                ${delay ? `<span style="background:#fdf0d9;color:#7a4a06;border-radius:7px;padding:1px 6px;">${delay} min delay</span>` : ""}
                            </div>
                        `,
                        iconSize: [delay ? 160 : 90, 28]
                    });

                    if (liveBusMarkers[bus.bus_id]) {
                        liveBusMarkers[bus.bus_id].setLatLng([lat, lng]);
                        liveBusMarkers[bus.bus_id].setIcon(busIcon);
                    } else {
                        const marker = L.marker([lat, lng], { icon: busIcon }).addTo(liveMap);
                        marker.on("click", () => openBusModal(bus.bus_id));
                        liveBusMarkers[bus.bus_id] = marker;
                    }
                }
            });

            // Open on the running buses once; after that the admin moves the map.
            const points = Object.values(liveBusMarkers).map(m => m.getLatLng());
            if (!liveMapFitted && points.length) {
                liveMapFitted = true;
                liveMap.fitBounds(L.latLngBounds([...points, ...(collegeCoords() ? [collegeCoords()] : [])]), { padding: [60, 60], maxZoom: 15 });
            }

            if (window.KambusTraffic) {
                if (!liveTrafficLayer) liveTrafficLayer = L.layerGroup().addTo(liveMap);
                window.KambusTraffic.draw(L, liveTrafficLayer, { status: "ready", jams });
            }

            // Remove markers for buses that are no longer active
            Object.keys(liveBusMarkers).forEach(busId => {
                if (!activeBusIds.has(Number(busId)) && !activeBusIds.has(busId)) {
                    liveMap.removeLayer(liveBusMarkers[busId]);
                    delete liveBusMarkers[busId];
                }
            });
        } catch (error) {
            console.warn("Live tracking update failed:", error);
        }
    }

    // =========================================================================
    // 8. NOTIFICATION & ANNOUNCEMENT CENTER (BUG-001, BUG-002, BUG-003)
    // =========================================================================

    const ANNOUNCEMENT_TEMPLATES = {
        TEMPLATE_A: {
            title: "Bus Departure Schedule",
            template: "🚌 Bus {bus} is fueled up and rolling at {time} for {date_range}. Don't make it wait!"
        },
        TEMPLATE_B: {
            title: "Student Bus Change",
            template: "🔄 Plot twist, Bus {target} fam — you're riding Bus {replacement_bus} today. Same squad, new chariot."
        },
        TEMPLATE_C: {
            title: "Bus Service Unavailable",
            template: "😴 Bus {bus} is calling in sick on {date}. Sort your ride, legend."
        },
        TEMPLATE_D: {
            title: "Bus Replacement Notice",
            template: "🔁 Bus {bus} tagged out, Bus {replacement_bus} tagged in — {date} only. Don't get on the wrong one!"
        },
        TEMPLATE_E: {
            title: "Schedule Timing Change",
            template: "⏰ Plans changed! Bus {bus} now rolls at {new_time} instead of {old_time}. Set that alarm, sleepyhead."
        },
        TEMPLATE_F: {
            title: "Route Modification Notice",
            template: "🛣️ Route {route} said \"new me\" — road conditions forced a reroute. Peep the updated path before you dash out!"
        },
        TEMPLATE_G: {
            title: "Stop Adjustment Notice",
            template: "📍 {old_stop} crew, plot twist — you're now boarding at {new_stop}. Update your GPS and your vibes."
        },
        TEMPLATE_H: {
            title: "College Holiday — No Bus Service",
            template: "🎉 No buses, no problem — campus rides are off on {date}. Sleep in, you earned it."
        }
    };

    let composerReady = Promise.resolve();

    async function initAnnouncementComposer() {
        await Promise.all([loadBusesDropdown(), loadRoutesDropdown()]);
        onAnnouncementTargetTypeChanged();
        updateAnnouncementTemplateFields();
        calculateAffectedStudents();
    }

    async function loadAnnouncementStudentsDropdown() {
        const studentSelect = document.getElementById("announcementTargetStudent");
        if (!studentSelect || studentSelect.options.length > 1) return;
        try {
            const data = await apiRequest("/admin/students");
            const students = data.students || [];
            studentSelect.innerHTML = '<option value="">Select Student</option>' +
                students.map(s => `<option value="${s.id || s.student_id}">${escapeHtml(s.name || s.student_name)} (${escapeHtml(s.roll_number)})</option>`).join("");
        } catch (e) {
            console.warn("Failed to load students for announcement target:", e);
        }
    }

    function onAnnouncementTargetTypeChanged() {
        const targetType = document.getElementById("announcementTargetType")?.value || "all";
        const busCol = document.getElementById("targetBusCol");
        const routeCol = document.getElementById("targetRouteCol");
        const studentCol = document.getElementById("targetStudentCol");

        if (busCol) busCol.classList.toggle("hidden", targetType !== "bus");
        if (routeCol) routeCol.classList.toggle("hidden", targetType !== "route");
        if (studentCol) {
            studentCol.classList.toggle("hidden", targetType !== "student");
            if (targetType === "student") {
                loadAnnouncementStudentsDropdown();
            }
        }
        calculateAffectedStudents();
        previewAnnouncementText();
    }

    function updateAnnouncementTemplateFields() {
        const select = document.getElementById("announcementTemplateSelect");
        const templateKey = select?.value || "CUSTOM";
        const container = document.getElementById("templateFieldsContainer");
        if (!container) return;

        let fieldsHtml = "";

        switch (templateKey) {
            case "CUSTOM":
                fieldsHtml = `<p class="text-xs text-ink-muted">Compose your custom announcement headline and message below.</p>`;
                break;
            case "TEMPLATE_A":
                fieldsHtml = `
                    <div class="grid grid-cols-2 gap-3">
                        <div>
                            <label class="block text-xs font-bold text-slate-700 mb-1">Start Time</label>
                            <input type="time" id="annFieldTime" value="08:00" class="w-full p-2.5 border border-slate-300 rounded text-xs" oninput="window.KambusAdmin.previewAnnouncementText()">
                        </div>
                        <div>
                            <label class="block text-xs font-bold text-slate-700 mb-1">Duration / Date Range</label>
                            <input type="text" id="annFieldDuration" placeholder="e.g. Morning Shift" value="Morning Trip" class="w-full p-2.5 border border-slate-300 rounded text-xs" oninput="window.KambusAdmin.previewAnnouncementText()">
                        </div>
                    </div>
                `;
                break;
            case "TEMPLATE_B":
            case "TEMPLATE_D":
                fieldsHtml = `
                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                            <label class="block text-xs font-bold text-slate-700 mb-1">Source Bus</label>
                            <select id="annFieldSourceBus" class="bus-select-dropdown w-full p-2.5 border border-slate-300 rounded text-xs" onchange="window.KambusAdmin.previewAnnouncementText(); window.KambusAdmin.calculateAffectedStudents()">
                                <option value="">Select Source Bus</option>
                            </select>
                        </div>
                        <div>
                            <label class="block text-xs font-bold text-slate-700 mb-1">Replacement Bus</label>
                            <select id="annFieldReplacementBusSelect" class="bus-select-dropdown w-full p-2.5 border border-slate-300 rounded text-xs" onchange="window.KambusAdmin.previewAnnouncementText()">
                                <option value="">Select Replacement Bus</option>
                            </select>
                        </div>
                    </div>
                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-3">
                        <div>
                            <label class="block text-xs font-bold text-slate-700 mb-1">Start Date</label>
                            <input type="date" id="annFieldStartDate" value="${new Date().toISOString().split('T')[0]}" class="w-full p-2.5 border border-slate-300 rounded text-xs" onchange="window.KambusAdmin.previewAnnouncementText()">
                        </div>
                        <div>
                            <label class="block text-xs font-bold text-slate-700 mb-1">End Date</label>
                            <input type="date" id="annFieldEndDate" value="${new Date().toISOString().split('T')[0]}" class="w-full p-2.5 border border-slate-300 rounded text-xs" onchange="window.KambusAdmin.previewAnnouncementText()">
                        </div>
                    </div>
                    <div class="mt-2.5">
                        <label class="flex items-center gap-2 text-xs text-navy font-semibold cursor-pointer">
                            <input type="checkbox" id="annFieldMarkUnderRepair" class="rounded border-slate-300">
                            <span>Mark source bus as under repair / inactive</span>
                        </label>
                    </div>
                `;
                break;
            case "TEMPLATE_C":
            case "TEMPLATE_H":
                fieldsHtml = `
                    <div>
                        <label class="block text-xs font-bold text-slate-700 mb-1">Effective Date</label>
                        <input type="date" id="annFieldDate" value="${new Date().toISOString().split('T')[0]}" class="w-full p-2.5 border border-slate-300 rounded text-xs" oninput="window.KambusAdmin.previewAnnouncementText()">
                    </div>
                `;
                break;
            case "TEMPLATE_E":
                fieldsHtml = `
                    <div class="grid grid-cols-2 gap-3">
                        <div>
                            <label class="block text-xs font-bold text-slate-700 mb-1">New Time</label>
                            <input type="time" id="annFieldNewTime" value="08:30" class="w-full p-2.5 border border-slate-300 rounded text-xs" oninput="window.KambusAdmin.previewAnnouncementText()">
                        </div>
                        <div>
                            <label class="block text-xs font-bold text-slate-700 mb-1">Old Time</label>
                            <input type="time" id="annFieldOldTime" value="08:00" class="w-full p-2.5 border border-slate-300 rounded text-xs" oninput="window.KambusAdmin.previewAnnouncementText()">
                        </div>
                    </div>
                `;
                break;
            case "TEMPLATE_G":
                fieldsHtml = `
                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                            <label for="annFieldOldStop" class="block text-xs font-bold text-slate-700 mb-1">Old Stop</label>
                            <input type="text" id="annFieldOldStop" list="annStopNames" maxlength="100" autocomplete="off" required class="w-full p-2.5 border border-slate-300 rounded text-xs" oninput="window.KambusAdmin.previewAnnouncementText()">
                        </div>
                        <div>
                            <label for="annFieldNewStop" class="block text-xs font-bold text-slate-700 mb-1">New Stop</label>
                            <input type="text" id="annFieldNewStop" list="annStopNames" maxlength="100" autocomplete="off" required class="w-full p-2.5 border border-slate-300 rounded text-xs" oninput="window.KambusAdmin.previewAnnouncementText()">
                        </div>
                    </div>
                    <datalist id="annStopNames"></datalist>
                `;
                break;
            default:
                fieldsHtml = ``;
                break;
        }

        container.innerHTML = fieldsHtml;
        if (templateKey === "TEMPLATE_G") {
            loadStopsDropdown().then(() => {
                const list = document.getElementById("annStopNames");
                const names = new Set(cachedStops.filter(s => !s.is_custom).map(s => s.name));
                if (list) list.innerHTML = [...names].map(name => `<option value="${escapeHtml(name)}"></option>`).join("");
            });
        }
        if (templateKey === "TEMPLATE_B" || templateKey === "TEMPLATE_D") {
            loadBusesDropdown().then(previewAnnouncementText);
        }
        previewAnnouncementText();
    }

    function previewAnnouncementText() {
        const select = document.getElementById("announcementTemplateSelect");
        const templateKey = select?.value || "CUSTOM";
        if (templateKey === "CUSTOM") {
            return;
        }
        const config = ANNOUNCEMENT_TEMPLATES[templateKey] || ANNOUNCEMENT_TEMPLATES.TEMPLATE_A;

        let msg = config.template;

        const targetSelect = document.getElementById("announcementTargetType");
        const targetType = targetSelect?.value || "all";

        const busSelect = document.getElementById("announcementTargetBus");
        const busNum = busSelect?.options[busSelect.selectedIndex]?.text.split(" ")[1] || "4";

        const routeSelect = document.getElementById("announcementTargetRoute");
        const routeName = routeSelect?.options[routeSelect.selectedIndex]?.text || "Assigned Route";

        msg = msg.replace("{bus}", busNum);
        msg = msg.replace("{target}", targetType === "all" ? "All Routes" : (targetType === "route" ? routeName : `Bus ${busNum}`));
        msg = msg.replace("{time}", document.getElementById("annFieldTime")?.value || "08:00 AM");
        msg = msg.replace("{date_range}", document.getElementById("annFieldDuration")?.value || "Today");
        const sourceBusSelect = document.getElementById("annFieldSourceBus");
        const replacementBusSelect = document.getElementById("annFieldReplacementBusSelect");
        const replacementBusInput = document.getElementById("annFieldReplacementBus");
        const sourceBusNumber = sourceBusSelect?.options[sourceBusSelect.selectedIndex]?.text.match(/Bus\s+([^\s(]+)/)?.[1] || "Source Bus";
        const replacementBusNumber = replacementBusSelect?.options[replacementBusSelect.selectedIndex]?.text.match(/Bus\s+([^\s(]+)/)?.[1] || replacementBusInput?.value || "Replacement Bus";
        const startDate = document.getElementById("annFieldStartDate")?.value || document.getElementById("annFieldDate")?.value || "today";
        const endDate = document.getElementById("annFieldEndDate")?.value || startDate;

        if (templateKey === "TEMPLATE_B") {
            msg = `🔄 Plot twist, Bus ${sourceBusNumber} fam — you're riding Bus ${replacementBusNumber} from ${startDate} to ${endDate}. Same squad, new chariot.`;
        } else if (templateKey === "TEMPLATE_D") {
            msg = `🔁 Bus ${sourceBusNumber} tagged out, Bus ${replacementBusNumber} tagged in — ${startDate} to ${endDate}. Don't get on the wrong one!`;
        }

        msg = msg.replace("{replacement_bus}", replacementBusNumber);
        msg = msg.replace("{date}", document.getElementById("annFieldDate")?.value || "today");
        msg = msg.replace("{new_time}", document.getElementById("annFieldNewTime")?.value || "08:30 AM");
        msg = msg.replace("{old_time}", document.getElementById("annFieldOldTime")?.value || "08:00 AM");
        msg = msg.replace("{route}", routeName);
        // As functions: a "$" in a stop name is only a "$".
        msg = msg.replace("{old_stop}", () => document.getElementById("annFieldOldStop")?.value.trim() || "[old stop]");
        msg = msg.replace("{new_stop}", () => document.getElementById("annFieldNewStop")?.value.trim() || "[new stop]");

        const previewTitle = document.getElementById("announcementTitle");
        const previewMsg = document.getElementById("announcementMessage");

        if (previewTitle) previewTitle.value = config.title;
        if (previewMsg) previewMsg.value = msg;
    }

    async function calculateAffectedStudents() {
        const templateKey = document.getElementById("announcementTemplateSelect")?.value || "CUSTOM";
        let targetType = document.getElementById("announcementTargetType")?.value || "all";
        let targetId = null;

        if (templateKey === "TEMPLATE_B") {
            targetType = "bus";
            targetId = parseInt(document.getElementById("annFieldSourceBus")?.value) || null;
        } else if (targetType === "bus") {
            targetId = document.getElementById("announcementTargetBus")?.value || null;
            if (targetId) targetId = parseInt(targetId);
        } else if (targetType === "route") {
            targetId = document.getElementById("announcementTargetRoute")?.value || null;
            if (targetId) targetId = parseInt(targetId);
        } else if (targetType === "student") {
            targetId = document.getElementById("announcementTargetStudent")?.value || null;
            if (targetId) targetId = parseInt(targetId);
        }

        try {
            const data = await apiRequest("/admin/notifications/calculate-recipients", {
                method: "POST",
                body: { target_type: targetType, target_id: targetId }
            });

            const count = data.recipient_count || 0;
            const countDisplay = document.getElementById("announcementRecipientCount");
            const btn = document.getElementById("btnBroadcastAnnouncement");

            const label = targetType.includes("parent") ? "parent" : "student";
            if (countDisplay) {
                countDisplay.textContent = `Reach: ${count} ${label}${count === 1 ? "" : "s"}`;
            }
            if (btn) {
                btn.innerHTML = `<svg class="w-4 h-4 shrink-0 inline mr-1.5" aria-hidden="true"><use href="icons.svg#icon-paper-plane"/></svg> Send update to ${count}`;
                btn.disabled = count === 0;
            }
        } catch (error) {
            console.warn("Recipient count calculation failed:", error);
        }
    }

    async function submitBroadcastAnnouncement(event) {
        event.preventDefault();
        const templateKey = document.getElementById("announcementTemplateSelect")?.value || "CUSTOM";
        const title = document.getElementById("announcementTitle")?.value.trim();
        const message = document.getElementById("announcementMessage")?.value.trim();
        const targetType = document.getElementById("announcementTargetType")?.value || "all";
        let targetId = null;

        if (targetType === "bus") targetId = parseInt(document.getElementById("announcementTargetBus")?.value) || null;
        if (targetType === "route") targetId = parseInt(document.getElementById("announcementTargetRoute")?.value) || null;
        if (targetType === "student") targetId = parseInt(document.getElementById("announcementTargetStudent")?.value) || null;

        if (!title || !message) {
            showToast("error", "Validation", "Title and message are required.");
            return;
        }

        try {
            let res;
            if (templateKey === "TEMPLATE_B" || templateKey === "TEMPLATE_D") {
                const sourceBusId = parseInt(document.getElementById("annFieldSourceBus")?.value) || null;
                const targetBusId = parseInt(document.getElementById("annFieldReplacementBusSelect")?.value) || null;
                const startDate = document.getElementById("annFieldStartDate")?.value;
                const endDate = document.getElementById("annFieldEndDate")?.value;
                const markUnderRepair = Boolean(document.getElementById("annFieldMarkUnderRepair")?.checked);

                if (!sourceBusId || !targetBusId || !startDate || !endDate) {
                    showToast("error", "Validation", "Source bus, replacement bus, start date, and end date are required.");
                    return;
                }

                res = await apiRequest("/admin/bus-changes", {
                    method: "POST",
                    body: {
                        source_bus_id: sourceBusId,
                        target_bus_id: targetBusId,
                        start_date: startDate,
                        end_date: endDate,
                        title,
                        message,
                        template_type: templateKey,
                        mark_source_under_repair: markUnderRepair
                    }
                });
            } else if (templateKey === "CUSTOM") {
                res = await apiRequest("/admin/notifications/custom", {
                    method: "POST",
                    body: {
                        title: title,
                        body: message,
                        message: message,
                        target_type: targetType,
                        target_id: targetId
                    }
                });
            } else {
                res = await apiRequest("/admin/notifications/broadcast", {
                    method: "POST",
                    body: {
                        template_type: templateKey,
                        title: title,
                        message: message,
                        target_type: targetType,
                        target_id: targetId
                    }
                });
            }

            if (res.failure_count && res.failure_count > 0) {
                showToast("warning", "Partial Reassignment", res.message);
            } else if (res.delivered === false) {
                showToast("warning", "Saved, but not delivered", res.warning || res.message);
            } else {
                showToast("success", "Sent", res.message);
            }
            loadAnnouncementHistory();
            if (templateKey === "TEMPLATE_B" || templateKey === "TEMPLATE_D") loadAdminBusChanges();
        } catch (error) {
            showToast("error", "Couldn’t send", error.message);
        }
    }

    async function loadAnnouncementHistory() {
        const container = document.getElementById("announcementHistoryList");
        if (!container) return;

        try {
            const data = await loadList(container, "/admin/notifications/history", null, loadAnnouncementHistory);
            const list = data.announcements || [];

            if (list.length === 0) {
                container.innerHTML = `
                    <div class="announcement-empty">
                        <svg class="w-8 h-8 mx-auto text-ink-muted/50 mb-2" aria-hidden="true"><use href="icons.svg#icon-bullhorn"/></svg>
                        <p class="text-xs font-semibold text-navy">Nothing sent yet</p>
                        <p class="text-[11px] mt-1">Your next update will show up here.</p>
                    </div>`;
                return;
            }

            container.innerHTML = list.map(a => {
                const style = getAnnouncementStyle(a.template_type);
                return `
                <article class="announcement-card ${style.className}">
                    <div class="flex items-center justify-between gap-2">
                        <div class="flex items-center gap-2 min-w-0">
                            <svg class="w-4 h-4 text-brand shrink-0" aria-hidden="true"><use href="icons.svg#icon-${style.icon}"/></svg>
                            <span class="text-xs font-black text-navy truncate">${escapeHtml(a.title)}</span>
                        </div>
                        <span class="shrink-0 px-2 py-0.5 rounded-full text-[10px] font-bold bg-white/75 text-brand border border-brand/10">${a.recipient_count} reached</span>
                    </div>
                    <p class="text-xs text-ink-muted mt-2 leading-relaxed">${escapeHtml(a.message)}</p>
                    <div class="flex items-center justify-between text-[10px] text-ink-muted mt-3">
                        <span>${style.label} · ${escapeHtml(a.sender_name)}</span>
                        <span>${formatAnnouncementTime(a.created_at)}</span>
                    </div>
                </article>`;
            }).join("");
        } catch (e) {
            console.warn("History load failed:", e);
        }
    }

    async function loadAdminBusChanges() {
        const container = document.getElementById("adminBusChangesList");
        if (!container) return;

        try {
            const data = await loadList(container, "/admin/bus-changes", null, loadAdminBusChanges);
            const changes = data.bus_changes || [];

            if (changes.length === 0) {
                container.innerHTML = `<div class="p-4 text-center text-xs text-slate-400">No bus changes logged.</div>`;
                return;
            }

            container.innerHTML = changes.map(change => `
                <div class="p-3.5 kx-card-sub">
                    <div class="flex items-center justify-between gap-2">
                        <span class="text-xs font-black text-slate-900">Bus ${escapeHtml(change.source_bus_number || "-")} → Bus ${escapeHtml(change.target_bus_number || "-")}</span>
                        <span class="px-2 py-0.5 rounded text-[10px] font-bold ${change.status === "active" ? "bg-ok/10 text-ok" : "bg-slate-200 text-slate-600"}">${escapeHtml(change.status)}</span>
                    </div>
                    <p class="text-xs text-slate-600 mt-1">${change.is_breakdown ? "Breakdown · " : ""}${escapeHtml(change.start_date)} to ${escapeHtml(change.end_date)}</p>
                    <div class="flex items-center justify-between text-[10px] text-slate-400 mt-2">
                        <span>${formatDateTime(change.created_at)}</span>
                        ${change.status === "active" ? `<button type="button" onclick="window.KambusAdmin.cancelAdminBusChange(${Number(change.id)})" class="px-2.5 py-1 bg-white text-danger border border-danger/20 hover:bg-danger/10 rounded text-[10px] font-bold">Cancel</button>` : ""}
                    </div>
                </div>
            `).join("");
        } catch (error) {
            container.innerHTML = `<div class="p-4 text-xs text-red-500">Failed to load bus changes: ${escapeHtml(error.message)}</div>`;
        }
    }

    // A bus drives another route for some days.
    async function openRouteChangeModal() {
        document.getElementById("routeChangeModal").classList.remove("hidden");
        const today = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
        const tomorrow = new Date(Date.now() + 29.5 * 3600000).toISOString().slice(0, 10);
        for (const id of ["routeChangeStart", "routeChangeEnd"]) {
            const field = document.getElementById(id);
            field.min = today;
            if (!field.value || field.value < today) field.value = tomorrow;
        }
        loadRouteChanges();
        await Promise.all([loadBusesDropdown(), loadRoutesDropdown()]);
        const fill = (id, first, options) => {
            const select = document.getElementById(id);
            const before = select.value;
            select.innerHTML = `<option value="">${first}</option>${options.join("")}`;
            select.value = before;
        };
        fill("routeChangeBus", "Choose a bus", cachedBuses.filter(b => b.is_active !== false && b.route_id).map(b =>
            `<option value="${Number(b.bus_id)}">Bus ${escapeHtml(b.bus_number)} (${escapeHtml(b.route_name || "")})</option>`));
        fill("routeChangeRoute", "Choose a route", cachedRoutes.map(r =>
            `<option value="${Number(r.route_id)}">${escapeHtml(r.name)} (${Number(r.stops_count)} stops)</option>`));
    }

    function routeChangeCard(change) {
        const open = change.status === "scheduled" || change.status === "active";
        const label = { scheduled: "Planned", active: "Running", ended: "Ended", cancelled: "Cancelled" }[change.status] || change.status;
        const waiting = change.waiting || [];
        return `
            <div class="p-3.5 kx-card-sub">
                <div class="flex items-center justify-between gap-2">
                    <span class="text-xs font-black text-slate-900">Bus ${escapeHtml(change.bus_number || "-")} → ${escapeHtml(change.route_name || "-")}</span>
                    <span class="px-2 py-0.5 rounded text-[10px] font-bold ${open ? "bg-ok/10 text-ok" : "bg-slate-200 text-slate-600"}">${escapeHtml(label)}</span>
                </div>
                <p class="text-xs text-slate-600 mt-1">${escapeHtml(change.start_date)} to ${escapeHtml(change.end_date)}${change.note ? ` · ${escapeHtml(change.note)}` : ""}</p>
                ${open ? `<p class="text-xs text-slate-600 mt-1">${Number(change.students)} students · ${Number(change.chosen)} chose a stop · ${waiting.length} still to choose</p>` : ""}
                ${waiting.length ? `<details class="mt-1 text-xs text-slate-600"><summary class="font-semibold cursor-pointer">Who has not chosen?</summary><ul class="mt-1 space-y-1">${waiting.map(s =>
                    `<li>${escapeHtml(s.name || "Student")} (${escapeHtml(s.roll_number || "-")})${s.phone ? ` · ${escapeHtml(s.phone)}` : ""}</li>`).join("")}</ul></details>` : ""}
                ${open ? `<button type="button" onclick="window.KambusAdmin.cancelRouteChange(${Number(change.id)})" class="mt-2 px-3 py-2 bg-white text-danger border border-danger/20 hover:bg-danger/10 rounded text-xs font-bold">Cancel</button>` : ""}
            </div>`;
    }

    async function loadRouteChanges() {
        const container = document.getElementById("routeChangeList");
        if (!container) return;
        try {
            const data = await loadList(container, "/admin/route-changes", `<p class="text-xs text-slate-400">Loading…</p>`, loadRouteChanges);
            container.innerHTML = (data.route_changes || []).map(routeChangeCard).join("") || `<p class="text-xs text-slate-400">None yet.</p>`;
        } catch (error) {
            container.innerHTML = `<p class="text-xs text-red-500">${escapeHtml(error.message)}</p>`;
        }
    }

    async function submitRouteChange(event) {
        event.preventDefault();
        const form = event.target;
        const button = form.querySelector("button[type=submit]");
        const values = Object.fromEntries(new FormData(form));
        if (values.end_date < values.start_date) {
            showToast("error", "Check the dates", "The last day must be on or after the first day.");
            return;
        }
        button.disabled = true;
        try {
            const res = await apiRequest("/admin/route-changes", {
                method: "POST",
                body: JSON.stringify({ ...values, bus_id: Number(values.bus_id), route_id: Number(values.route_id) })
            });
            showToast("success", "Temporary route saved", res.message);
            form.reset();
            openRouteChangeModal();
        } catch (error) {
            showToast("error", "Couldn’t save", error.message);
        } finally {
            button.disabled = false;
        }
    }

    async function cancelRouteChange(changeId) {
        if (!await confirm("Cancel this temporary route? The bus goes back to its usual route and everyone is told.")) return;
        try {
            const res = await apiRequest(`/admin/route-changes/${changeId}/cancel`, { method: "POST" });
            showToast("success", "Temporary route cancelled", res.message);
        } catch (error) {
            showToast("error", "Couldn’t cancel", error.message);
        }
        openRouteChangeModal();
    }

    async function cancelAdminBusChange(changeId) {
        const confirmed = await confirm("Cancel this bus change and revert it immediately?");
        if (!confirmed) return;

        try {
            const res = await apiRequest(`/admin/bus-changes/${changeId}/cancel`, { method: "POST" });
            showToast("success", "Bus Change Cancelled", res.message);
            loadAdminBusChanges();
        } catch (error) {
            showToast("error", "Cancellation Failed", error.message);
        }
    }

    // =========================================================================
    // 9. ALERT CENTER
    // =========================================================================

    async function loadAlerts() {
        const container = document.getElementById("alertsList");
        if (!container) return;

        try {
            const data = await loadList(container, "/admin/alerts", `<div class="p-8 text-center text-xs text-slate-400">Loading alerts...</div>`, loadAlerts);
            const alerts = data.alerts || [];

            if (alerts.length === 0) {
                container.innerHTML = `<div class="p-8 text-center text-xs text-slate-400">No alerts</div>`;
                return;
            }

            container.innerHTML = alerts.map(a => {
                const isBreakdown = a.type === "bus_breakdown";
                const isStudentSos = a.type === "sos_alert";
                const isSpeeding = a.type === "overspeed_alert";
                const isSos = a.type === "emergency_sos" || isStudentSos;
                const isExpired = a.type === "documents_expired";
                const isDetour = a.type === "detour_alert" || a.type === "delay_alert" || isSpeeding || isExpired;
                const cardStyle = isBreakdown
                    ? "bg-danger/10 border-danger/40 ring-1 ring-danger/20"
                    : (isSos ? "bg-danger/10 border-danger/30" : (isDetour ? "bg-warn/10 border-warn/30" : ""));
                const iconSvg = (isBreakdown || isSos)
                    ? '<svg class="w-4 h-4 text-danger shrink-0" aria-hidden="true"><use href="icons.svg#icon-alert"/></svg>'
                    : (isDetour ? '<svg class="w-4 h-4 text-warn shrink-0" aria-hidden="true"><use href="icons.svg#icon-route"/></svg>' : '<svg class="w-4 h-4 text-navy shrink-0" aria-hidden="true"><use href="icons.svg#icon-bell"/></svg>');

                return `
                <div class="kx-card p-4 ${cardStyle} shadow-xs flex items-start justify-between gap-3">
                    <div class="min-w-0 flex-1">
                        <div class="flex items-center gap-2">
                            <span class="flex items-center justify-center w-5 h-5">${iconSvg}</span>
                            <h4 class="text-xs font-black ${isBreakdown || isSos ? 'text-danger' : 'text-slate-900'}">${escapeHtml(a.title)}</h4>
                            ${isBreakdown ? '<span class="px-1.5 py-0.5 rounded text-[10px] font-bold uppercase bg-danger text-white">Breakdown</span>' : ''}
                        </div>
                        <p class="text-xs text-slate-700 mt-1">${escapeHtml(withBusWord(a.message))}</p>

                        ${(isBreakdown || isStudentSos) && (a.latitude != null && a.longitude != null) ? `
                            <div class="mt-2 text-xs">
                                <a href="https://maps.google.com/?q=${a.latitude},${a.longitude}" target="_blank" rel="noopener noreferrer" class="inline-flex items-center gap-1 font-semibold text-danger hover:underline">
                                    <span>Map: (${Number(a.latitude).toFixed(4)}, ${Number(a.longitude).toFixed(4)})</span>
                                </a>
                            </div>
                        ` : ''}

                        <div class="flex flex-wrap items-center gap-3 text-[11px] text-slate-500 mt-2">
                            ${a.bus_number ? `<span>Bus: <strong>${escapeHtml(a.bus_number)}</strong></span>` : ''}
                            ${a.driver_name ? `<span>Driver: <strong>${escapeHtml(a.driver_name)}</strong></span>` : ''}
                            ${isBreakdown && a.reassigned_count != null ? `<span class="px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 font-semibold border border-emerald-200">Reassigned: ${a.reassigned_count}</span>` : ''}
                            ${isBreakdown && a.shortfall_count ? `<span class="px-1.5 py-0.5 rounded bg-danger/10 text-danger font-semibold border border-danger/20">Shortfall: ${a.shortfall_count}</span>` : ''}
                            <span>${formatDateTime(a.created_at)}</span>
                        </div>
                    </div>
                    <div class="flex flex-col items-end gap-2 shrink-0">
                        ${isBreakdown && a.incident_id && a.breakdown_status !== "resolved" ? `
                            <button type="button" onclick="window.KambusAdmin.resolveBreakdownIncident(${idArg(a.incident_id)})" class="px-2.5 py-1.5 bg-emerald-600 text-white hover:bg-emerald-700 rounded text-xs font-bold shadow-xs flex items-center gap-1">
                                <span>Mark Bus Back in Service</span>
                            </button>
                        ` : (isBreakdown && a.breakdown_status === "resolved" ? `
                            <button type="button" onclick="window.KambusAdmin.resolveBreakdownIncident(${idArg(a.incident_id)}, true)" class="px-2.5 py-1.5 bg-white text-slate-800 border border-slate-200 hover:bg-slate-50 rounded text-xs font-bold shadow-2xs">
                                Still under repair
                            </button>
                        ` : '')}
                        ${isBreakdown && a.shortfall_count > 0 && a.bus_id ? `
                            <button type="button" onclick="window.KambusAdmin.dispatchReplacementForBreakdown(${idArg(a.bus_id)})" class="px-2.5 py-1.5 bg-danger text-white hover:opacity-90 rounded text-xs font-bold shadow-xs flex items-center gap-1">
                                <span>Dispatch Replacement</span>
                            </button>
                        ` : ''}
                        ${isStudentSos || isSpeeding ? `
                            <button type="button" onclick="window.KambusAdmin.showSection('${isStudentSos ? "sos-alerts" : "speed-alerts"}')" class="px-2.5 py-1.5 ${isStudentSos ? "bg-danger" : "bg-navy"} text-white hover:opacity-90 rounded text-xs font-bold shadow-xs">
                                ${isStudentSos ? "Open SOS" : "Open speed alerts"}
                            </button>
                        ` : ''}
                        ${isExpired && a.bus_id ? `
                            <button type="button" onclick="window.KambusAdmin.openBusModal(${idArg(a.bus_id)})" class="px-2.5 py-1.5 bg-navy text-white hover:opacity-90 rounded text-xs font-bold shadow-xs">Open bus</button>
                        ` : ''}
                        ${isSpeeding && a.trip_id ? replayButton(a.trip_id) : ''}
                        ${!a.is_read ? `
                            <button onclick="window.KambusAdmin.acknowledgeAlert(${idArg(a.id)})" class="px-3 py-1.5 bg-white text-slate-800 border border-slate-200 hover:bg-slate-50 rounded text-xs font-bold shadow-2xs">
                                Acknowledge
                            </button>
                        ` : '<span class="text-[11px] font-bold text-slate-400">Acknowledged</span>'}
                    </div>
                </div>
            `;
            }).join("");
        } catch (error) {
            container.innerHTML = `<div class="p-4 text-xs text-red-500">Failed to load alerts: ${escapeHtml(error.message)}</div>`;
        }
    }

    function dispatchReplacementForBreakdown(busId) {
        openBusReplacement(busId);
    }

    async function resolveBreakdownIncident(incidentId, underRepair = false) {
        try {
            const res = await apiRequest(`/admin/bus-breakdown/${incidentId}/${underRepair ? "under-repair" : "resolve"}`, { method: "POST" });
            showToast("success", underRepair ? "Under repair" : "Back in service", res.message);
            loadAlerts();
            loadDashboard();
        } catch (error) {
            showToast("error", "Couldn’t save", error.message);
        }
    }

    async function acknowledgeAlert(alertId) {
        try {
            await apiRequest(`/admin/alerts/${alertId}/acknowledge`, { method: "POST" });
            showToast("info", "Alert Acknowledged", "Marked as resolved.");
            loadAlerts();
            loadDashboard();
        } catch (error) {
            showToast("error", "Failed", error.message);
        }
    }

    // =========================================================================
    // 13B. SPEED ALERTS
    // =========================================================================

    async function loadSpeedAlerts() {
        const container = document.getElementById("speedAlertsList");
        if (!container) return;

        const busFilter = document.getElementById("speedAlertBusFilter")?.value || "";
        const statusFilter = document.getElementById("speedAlertStatusFilter")?.value || "";

        let url = "/admin/speed-alerts?days=30";
        if (busFilter) url += `&bus_id=${busFilter}`;
        if (statusFilter) url += `&acknowledged=${statusFilter}`;

        container.innerHTML = `<div class="p-8 text-center text-xs text-ink-muted">Loading...</div>`;

        try {
            const campusId = isPlatformSuperAdmin() ? getSelectedCampusId() : null;
            const campusData = await apiRequest(`/admin/campus-location${campusId ? `?campus_id=${encodeURIComponent(campusId)}` : ""}`);
            const el = (id, v) => { const e = document.getElementById(id); if (e) e.textContent = v; };
            el("speedLimitDisplay", campusData.speed_limit_kmh || 30);
            el("highwaySpeedLimitDisplay", campusData.highway_speed_limit_kmh || 80);
            el("campusZoneRadiusDisplay", campusData.campus_zone_radius_m || 1000);
            await fillPicker("speedAlertBusFilter", busOptions, "All buses");
        } catch (_) {}

        try {
            const alerts = await apiRequest(url);

            if (alerts.length === 0) {
                container.innerHTML = `<div class="p-8 text-center text-xs text-ink-muted">No speed alerts in the last 30 days</div>`;
                return;
            }

            container.innerHTML = alerts.map(a => {
                const time = parseServerTime(a.created_at).toLocaleString("en-IN", {
                    day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: true
                });
                const badge = a.acknowledged
                    ? `<span class="text-[10px] px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-700 font-medium">Reviewed</span>`
                    : `<span class="text-[10px] px-2 py-0.5 rounded-full bg-rose-100 text-rose-700 font-medium">New</span>`;
                const ackBtn = a.acknowledged
                    ? ""
                    : `<button onclick="window.KambusAdmin.acknowledgeSpeedAlert(${a.id})" class="text-[10px] text-brand hover:underline font-medium">Mark reviewed</button>`;
                const overPct = Math.round(((a.peak_speed_kmh - a.threshold_kmh) / a.threshold_kmh) * 100);
                const zoneBadge = a.zone === "campus"
                    ? `<span class="text-[10px] px-1.5 py-0.5 rounded bg-rose-50 text-rose-600 font-medium">Near campus</span>`
                    : `<span class="text-[10px] px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 font-medium">On road</span>`;
                return `
                <div class="kx-card p-4 ${a.acknowledged ? 'opacity-70' : 'border-l-4 border-rose-500'}">
                    <div class="flex items-start justify-between gap-3">
                        <div class="space-y-1 min-w-0">
                            <div class="flex items-center gap-2 flex-wrap">
                                <span class="text-sm font-bold text-rose-600">${Math.round(a.peak_speed_kmh)} km/h</span>
                                <span class="text-xs text-ink-muted">(limit ${a.threshold_kmh} km/h, +${overPct}%)</span>
                                ${zoneBadge} ${badge}
                            </div>
                            <p class="text-xs text-navy font-medium">Bus ${escapeHtml(a.bus_number || a.bus_id)} &middot; ${escapeHtml(a.driver_name || "Unknown driver")}</p>
                            <p class="text-[10px] text-ink-muted">${time}</p>
                        </div>
                        <div class="shrink-0 flex flex-col items-end gap-2">${a.trip_id ? replayButton(a.trip_id) : ""}${ackBtn}</div>
                    </div>
                </div>`;
            }).join("");

        } catch (err) {
            container.innerHTML = `<div class="p-8 text-center text-xs text-rose-600">${escapeHtml(err.message)}</div>`;
        }
    }

    async function acknowledgeSpeedAlert(alertId) {
        try {
            await apiRequest(`/admin/speed-alerts/${alertId}/acknowledge`, { method: "PUT" });
            showToast("success", "Speed alert reviewed", "");
            loadSpeedAlerts();
        } catch (err) {
            showToast("error", "Couldn’t update", err.message);
        }
    }

    function showSetSpeedLimitModal() {
        const modal = document.getElementById("setSpeedLimitModal");
        document.getElementById("speedLimitInput").value = parseInt(document.getElementById("speedLimitDisplay")?.textContent) || 30;
        document.getElementById("highwaySpeedLimitInput").value = parseInt(document.getElementById("highwaySpeedLimitDisplay")?.textContent) || 80;
        document.getElementById("campusZoneRadiusInput").value = parseInt(document.getElementById("campusZoneRadiusDisplay")?.textContent) || 1000;
        modal.classList.remove("hidden");
    }

    async function saveSpeedLimit() {
        const campus = parseInt(document.getElementById("speedLimitInput").value);
        const highway = parseInt(document.getElementById("highwaySpeedLimitInput").value);
        const radius = parseInt(document.getElementById("campusZoneRadiusInput").value);

        const params = new URLSearchParams();
        if (campus) params.set("speed_limit_kmh", campus);
        if (highway) params.set("highway_speed_limit_kmh", highway);
        if (radius) params.set("campus_zone_radius_m", radius);

        if (!params.toString()) {
            showToast("error", "Nothing to save", "Enter at least one value.");
            return;
        }
        try {
            const res = await apiRequest(`/admin/speed-limit?${params}`, { method: "PUT" });
            document.getElementById("setSpeedLimitModal").classList.add("hidden");
            showToast("success", "Speed limits saved", res.message);
            loadSpeedAlerts();
        } catch (err) {
            showToast("error", "Couldn’t save", err.message);
        }
    }

    // =========================================================================
    // 9b. ANALYTICS DASHBOARD
    // =========================================================================

    async function loadAnalytics() {
        const days = document.getElementById("analyticsPeriod")?.value || 30;
        try {
            const data = await apiRequest(`/admin/analytics/dashboard?days=${days}`);
            const s = data.summary;

            document.getElementById("statTotalTrips").textContent = s.total_trips;
            document.getElementById("statAvgDuration").textContent = s.avg_duration_minutes > 0 ? `${s.avg_duration_minutes}m` : "-";
            document.getElementById("statOverspeed").textContent = s.total_overspeed_incidents;
            document.getElementById("statActiveBuses").textContent = s.active_buses;

            // Trips per day bar chart
            const tripsEl = document.getElementById("tripsChart");
            if (tripsEl && data.trips_per_day.length) {
                const maxTrips = Math.max(...data.trips_per_day.map(d => d.trips), 1);
                tripsEl.innerHTML = data.trips_per_day.map(d => {
                    const pct = Math.max((d.trips / maxTrips) * 100, 4);
                    const label = d.date.slice(5);
                    return `<div class="flex flex-col items-center flex-1 min-w-[24px]">
                        <span class="text-[9px] text-ink-muted mb-1">${d.trips}</span>
                        <div class="w-full rounded-t" style="height:${pct}%;min-height:4px;background:var(--brand,#4f46e5)"></div>
                        <span class="text-[8px] text-ink-muted mt-1 truncate w-full text-center">${label}</span>
                    </div>`;
                }).join("");
            } else if (tripsEl) {
                tripsEl.innerHTML = `<p class="text-xs text-ink-muted w-full text-center py-8">No trip data for this period</p>`;
            }

            // Overspeed chart
            const speedEl = document.getElementById("overspeedChart");
            const zoneBadges = document.getElementById("overspeedZoneBadges");
            if (zoneBadges) {
                const zones = data.overspeed_by_zone || {};
                zoneBadges.innerHTML = Object.entries(zones).map(([z, c]) => {
                    const color = z === "campus" ? "bg-rose-50 text-rose-600" : "bg-amber-50 text-amber-700";
                    const label = z === "campus" ? "Near campus" : z === "highway" ? "On road" : z;
                    return `<span class="text-[10px] px-2 py-0.5 rounded font-medium ${color}">${label}: ${c}</span>`;
                }).join("");
            }
            if (speedEl && data.overspeed_per_day.length) {
                const maxInc = Math.max(...data.overspeed_per_day.map(d => d.incidents), 1);
                speedEl.innerHTML = data.overspeed_per_day.map(d => {
                    const pct = Math.max((d.incidents / maxInc) * 100, 4);
                    const label = d.date.slice(5);
                    return `<div class="flex flex-col items-center flex-1 min-w-[24px]">
                        <span class="text-[9px] text-ink-muted mb-1">${d.incidents}</span>
                        <div class="w-full rounded-t bg-rose-500" style="height:${pct}%;min-height:4px"></div>
                        <span class="text-[8px] text-ink-muted mt-1 truncate w-full text-center">${label}</span>
                    </div>`;
                }).join("");
            } else if (speedEl) {
                speedEl.innerHTML = `<p class="text-xs text-ink-muted w-full text-center py-8">No overspeed incidents</p>`;
            }

            // Bus utilization list
            const busEl = document.getElementById("busUtilizationList");
            if (busEl && data.bus_utilization.length) {
                const maxBus = Math.max(...data.bus_utilization.map(b => b.trips), 1);
                busEl.innerHTML = data.bus_utilization.map(b => {
                    const pct = Math.round((b.trips / maxBus) * 100);
                    return `<div class="flex items-center gap-3">
                        <span class="text-xs font-medium text-navy w-20 shrink-0">${escapeHtml(b.bus)}</span>
                        <div class="flex-1 bg-slate-100 dark:bg-slate-800 rounded-full h-4 overflow-hidden">
                            <div class="h-full rounded-full" style="width:${pct}%;background:var(--brand,#4f46e5)"></div>
                        </div>
                        <span class="text-xs text-ink-muted w-12 text-right">${b.trips} trips</span>
                    </div>`;
                }).join("");
            } else if (busEl) {
                busEl.innerHTML = `<p class="text-xs text-ink-muted text-center py-4">No bus data</p>`;
            }
        } catch (err) {
            showToast("error", "Couldn’t load analytics", err.message);
        }
    }

    // =========================================================================
    // 9c. SOS ALERTS
    // =========================================================================

    async function loadSOSAlerts() {
        const status = document.getElementById("sosStatusFilter")?.value || "active";
        const container = document.getElementById("sosAlertsList");
        if (!container) return;
        try {
            const alerts = await apiRequest(`/admin/sos-alerts?status=${status}`);
            if (!alerts.length) {
                container.innerHTML = `<div class="kx-card p-6 text-center"><p class="text-sm text-ink-muted">No ${status === "all" ? "" : status + " "}SOS alerts</p></div>`;
                return;
            }
            container.innerHTML = alerts.map(a => {
                const time = a.created_at ? parseServerTime(a.created_at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "";
                const isActive = a.status === "active";
                const statusBadge = isActive
                    ? `<span class="px-2 py-0.5 rounded text-[10px] font-semibold bg-red-100 text-red-700 animate-pulse">ACTIVE</span>`
                    : `<span class="px-2 py-0.5 rounded text-[10px] font-medium bg-green-100 text-green-700">Resolved</span>`;
                const resolveBtn = isActive
                    ? `<button onclick="window.KambusAdmin.resolveSOSAlert(${a.id})" class="kx-btn text-xs py-1 px-3 bg-green-600 text-white hover:bg-green-700 rounded">Resolve</button>`
                    : "";
                const locLink = (a.latitude && a.longitude)
                    ? `<a href="https://maps.google.com/?q=${a.latitude},${a.longitude}" target="_blank" rel="noopener" class="text-xs text-blue-500 underline">View Location</a>`
                    : "";
                return `<div class="kx-card p-4 ${isActive ? "border-l-4 border-red-500" : ""}">
                    <div class="flex items-start justify-between gap-3">
                        <div class="flex-1 min-w-0">
                            <div class="flex items-center gap-2 mb-1">
                                ${statusBadge}
                                <span class="font-semibold text-sm text-navy">${escapeHtml(a.student_name)}</span>
                                ${a.bus_number ? `<span class="text-xs text-ink-muted">Bus ${escapeHtml(a.bus_number)}</span>` : ""}
                            </div>
                            ${a.message ? `<p class="text-sm text-ink mb-1">${escapeHtml(a.message)}</p>` : ""}
                            <div class="flex flex-wrap items-center gap-3 text-xs text-ink-muted">
                                <span>${time}</span>
                                ${locLink}
                                ${a.resolution_note ? `<span class="text-green-600">Note: ${escapeHtml(a.resolution_note)}</span>` : ""}
                            </div>
                        </div>
                        <div class="shrink-0 flex flex-col items-end gap-2">${resolveBtn}${a.trip_id ? replayButton(a.trip_id) : ""}</div>
                    </div>
                </div>`;
            }).join("");
        } catch (err) {
            showLoadError(container, err);
        }
    }

    async function resolveSOSAlert(alertId) {
        const note = await prompt("Resolution note (optional):");
        if (note === null) return;
        try {
            await apiRequest(`/admin/sos-alerts/${alertId}/resolve`, { method: "PUT", body: { note: note || "" } });
            showToast("success", "SOS alert resolved", "");
            loadSOSAlerts();
        } catch (err) {
            showToast("error", "Couldn’t resolve", err.message);
        }
    }

    // =========================================================================
    // 9d. TRIP REPLAY
    // =========================================================================

    let replayTripsReady = null;

    const replayButton = tripId =>
        `<button type="button" onclick="window.KambusAdmin.openTripReplay(${idArg(tripId)})" class="px-2.5 py-1.5 bg-white text-navy border border-line hover:bg-slate-50 rounded text-xs font-bold">Replay trip</button>`;

    /** Straight to one trip, also one that is too old for the list. */
    async function openTripReplay(tripId) {
        showSection("trip-replay");
        await replayTripsReady;
        const select = document.getElementById("replayTripId");
        if (activeSection !== "trip-replay" || !select) return;
        if (![...select.options].some(option => option.value === String(tripId))) select.add(new Option(`Trip #${tripId}`, tripId));
        select.value = String(tripId);
        await loadTripReplay();
    }

    async function loadReplayTrips() {
        try {
            await fillPicker("replayTripId", async () => (await apiRequest("/admin/trip-replay?days=30")).map(t => ({
                value: t.trip_id,
                label: [parseServerTime(t.started_at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }),
                    t.bus_number && `Bus ${t.bus_number}`, t.trip_type, t.driver_name].filter(Boolean).join(", "),
            })), "Choose a trip from the last 30 days");
        } catch (err) { showToast("error", "Couldn’t load trips", err.message); }
    }

    async function loadTripReplay() {
        const tripId = document.getElementById("replayTripId")?.value;
        if (!tripId) { showToast("warning", "Choose a trip", "Pick a trip from the list first."); return; }
        ["replayStops", "replayPath", "replaySpeedChart"].forEach(id => document.getElementById(id)?.classList.add("hidden"));
        try {
            const data = await apiRequest(`/admin/trip-replay/${tripId}`);

            const info = document.getElementById("replayInfo");
            info?.classList.remove("hidden");
            document.getElementById("replayBus").textContent = data.bus_number || "-";
            document.getElementById("replayDriver").textContent = data.driver_name || "-";
            document.getElementById("replayRoute").textContent = data.route_name || "-";
            document.getElementById("replayPoints").textContent = data.total_points;
            document.getElementById("replayStatus").textContent = data.status;
            document.getElementById("replayStarted").textContent = data.started_at ? `Started: ${parseServerTime(data.started_at).toLocaleString()}` : "";
            document.getElementById("replayEnded").textContent = data.ended_at ? `Ended: ${parseServerTime(data.ended_at).toLocaleString()}` : "";

            const stopsEl = document.getElementById("replayStops");
            const stopsList = document.getElementById("replayStopsList");
            if (data.stops.length && stopsEl && stopsList) {
                stopsEl.classList.remove("hidden");
                stopsList.innerHTML = data.stops.map((s, i) => {
                    return `<span class="inline-flex items-center gap-1 px-2 py-1 rounded bg-blue-50 dark:bg-blue-900/30 text-xs text-blue-700 dark:text-blue-300">
                        <span class="font-semibold">${i + 1}.</span> ${escapeHtml(s.name)}
                    </span>`;
                }).join("");
            }

            const pathEl = document.getElementById("replayPath");
            const pathList = document.getElementById("replayPathList");
            if (data.points.length && pathEl && pathList) {
                pathEl.classList.remove("hidden");
                pathList.innerHTML = data.points.map((p, i) => {
                    const t = p.timestamp ? parseServerTime(p.timestamp).toLocaleTimeString() : "";
                    const spd = p.speed != null ? `${Math.round(p.speed)} km/h` : "";
                    const color = p.speed > 60 ? "text-rose-600" : p.speed > 40 ? "text-amber-600" : "text-green-600";
                    return `<div class="flex items-center gap-3 text-xs py-1 border-b border-slate-100 dark:border-slate-800">
                        <span class="text-ink-muted w-8 text-right">${i + 1}</span>
                        <span class="text-ink-muted w-16">${t}</span>
                        <span class="font-mono text-ink flex-1">${p.latitude.toFixed(5)}, ${p.longitude.toFixed(5)}</span>
                        <span class="font-semibold ${color} w-16 text-right">${spd}</span>
                    </div>`;
                }).join("");
            }

            const speedChart = document.getElementById("replaySpeedChart");
            const speedBars = document.getElementById("replaySpeedBars");
            if (data.points.length && speedChart && speedBars) {
                speedChart.classList.remove("hidden");
                const maxSpeed = Math.max(...data.points.map(p => p.speed || 0), 1);
                speedBars.innerHTML = data.points.map(p => {
                    const spd = p.speed || 0;
                    const pct = Math.max((spd / maxSpeed) * 100, 2);
                    const color = spd > 60 ? "bg-rose-500" : spd > 40 ? "bg-amber-400" : "bg-green-500";
                    const t = p.timestamp ? parseServerTime(p.timestamp).toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"}) : "";
                    return `<div class="flex flex-col items-center flex-1 min-w-[8px]" title="${Math.round(spd)} km/h at ${t}">
                        <div class="w-full rounded-t ${color}" style="height:${pct}%;min-height:2px"></div>
                    </div>`;
                }).join("");
            }
        } catch (err) {
            showToast("error", "Couldn’t load the trip", err.message);
            document.getElementById("replayInfo")?.classList.add("hidden");
            document.getElementById("replayStops")?.classList.add("hidden");
            document.getElementById("replayPath")?.classList.add("hidden");
            document.getElementById("replaySpeedChart")?.classList.add("hidden");
        }
    }

    // =========================================================================
    // 9e. SHORT FORMS (fees, documents, challans)
    // =========================================================================
    // fields: [{ name, label, type, value, options, required, search, hint }]
    // onSubmit gets the typed values; an error it throws is shown in the form,
    // which stays open so nothing has to be typed again.

    function openQuickForm({ title, fields, submitLabel = "Save", busyLabel = submitLabel, onSubmit }) {
        const modal = document.getElementById("quickFormModal");
        const form = document.getElementById("quickForm");
        const errorBox = document.getElementById("quickFormError");
        const submit = document.getElementById("quickFormSubmit");
        document.getElementById("quickFormTitle").textContent = title;
        submit.textContent = submitLabel;
        submit.disabled = false;
        errorBox.classList.add("hidden");

        const inputClass = "w-full p-2.5 border border-line rounded text-navy";
        const optionsHtml = (field, options) =>
            (field.required && field.value ? "" : `<option value="">${escapeHtml(field.placeholder || (field.required ? "Choose…" : "None"))}</option>`) +
            options.map(o => `<option value="${escapeHtml(o.value)}"${String(o.value) === String(field.value ?? "") ? " selected" : ""}>${escapeHtml(o.label)}</option>`).join("");

        document.getElementById("quickFormFields").innerHTML = fields.map(field => {
            const id = `quickField_${field.name}`;
            const required = field.required ? " required" : "";
            let control;
            if (field.type === "select") {
                control = (field.search ? `<input type="search" id="${id}_search" class="${inputClass} mb-1" placeholder="${escapeHtml(field.search)}" aria-label="${escapeHtml(field.search)}">` : "") +
                    `<select id="${id}" name="${field.name}" class="${inputClass}"${required}>${optionsHtml(field, field.options)}</select>`;
            } else {
                const number = field.type === "number" ? ` inputmode="decimal" min="0.01" step="0.01"${field.max ? ` max="${escapeHtml(field.max)}"` : ""}` : "";
                control = `<input id="${id}" name="${field.name}" type="${field.type || "text"}"${number} maxlength="${field.maxlength || 100}" value="${escapeHtml(field.value ?? "")}" class="${inputClass}"${required}>`;
            }
            return `<div>
                <label class="block font-semibold text-navy mb-1" for="${id}">${escapeHtml(field.label)}${field.required ? "" : " (optional)"}</label>
                ${control}
                ${field.hint ? `<p class="text-[10px] text-ink-muted mt-1">${escapeHtml(field.hint)}</p>` : ""}
            </div>`;
        }).join("");

        fields.filter(field => field.search).forEach(field => {
            const select = document.getElementById(`quickField_${field.name}`);
            document.getElementById(`quickField_${field.name}_search`).oninput = event => {
                const words = event.target.value.trim().toLowerCase();
                const matches = field.options.filter(o => o.label.toLowerCase().includes(words));
                select.innerHTML = optionsHtml({ ...field, value: matches.length === 1 ? matches[0].value : select.value }, matches);
            };
        });

        form.onsubmit = async event => {
            event.preventDefault();
            if (submit.disabled) return;
            submit.disabled = true;
            submit.textContent = busyLabel;
            errorBox.classList.add("hidden");
            const values = Object.fromEntries(new FormData(form));
            Object.keys(values).forEach(key => { values[key] = values[key].trim() || null; });
            try {
                await onSubmit(values);
                closeQuickForm();
            } catch (error) {
                errorBox.textContent = error.message || "Something went wrong. Please try again.";
                errorBox.classList.remove("hidden");
            } finally {
                submit.disabled = false;
                submit.textContent = submitLabel;
            }
        };
        modal.classList.remove("hidden");
        lockScroll();
    }

    function closeQuickForm() {
        document.getElementById("quickFormModal")?.classList.add("hidden");
        unlockScroll();
    }

    const emptyLine = text => `<p class="text-sm text-ink-muted text-center py-6">${escapeHtml(text)}</p>`;
    const rupees = amount => "₹" + Number(amount || 0).toLocaleString("en-IN");

    // The list says why it is empty: a toast alone disappears.
    function showLoadError(container, error) {
        if (container) container.innerHTML = `<p class="text-sm text-rose-600 text-center py-6">${escapeHtml(error.message)}</p>`;
    }

    async function busOptions() {
        const data = await cachedGet("/admin/buses");
        return (data.buses || []).map(b => ({ value: b.bus_id, label: `Bus ${b.bus_number}${b.route_name ? ` (${b.route_name})` : ""}` }));
    }

    async function driverOptions() {
        const data = await cachedGet("/admin/drivers");
        return (data.drivers || []).map(d => ({ value: d.driver_id, label: `${d.name || "Driver"} (${d.driver_code})` }));
    }

    // Fills a picker on the page and keeps what was chosen.
    async function fillPicker(id, loadOptions, placeholder) {
        const select = document.getElementById(id);
        if (!select) return;
        const options = await loadOptions();
        const chosen = select.value;
        select.innerHTML = `<option value="">${escapeHtml(placeholder)}</option>` +
            options.map(o => `<option value="${escapeHtml(o.value)}">${escapeHtml(o.label)}</option>`).join("");
        if (options.some(o => String(o.value) === chosen)) select.value = chosen;
    }

    // =========================================================================
    // 9f. BUS FEE MANAGEMENT
    // =========================================================================

    let feePlans = [];
    const feesById = new Map();   // every fee on screen, for its buttons
    let feesOfStudent = null;     // the student whose fees are open
    let feeRecordsRequest = 0;

    function showFeeTab(tab) {
        document.querySelector('.fee-tab[data-ftab="online"]')?.classList.toggle("hidden", !isPlatformSuperAdmin());
        document.querySelectorAll(".fee-panel").forEach(p => p.classList.add("hidden"));
        document.querySelectorAll(".fee-tab").forEach(b => b.classList.remove("active", "kx-btn-primary"));
        const panelMap = { summary: "feeSummary", plans: "feePlans", records: "feeRecords", online: "feeOnline" };
        document.getElementById(panelMap[tab])?.classList.remove("hidden");
        document.querySelector(`.fee-tab[data-ftab="${tab}"]`)?.classList.add("active", "kx-btn-primary");
        if (tab === "summary") loadFeeSummary();
        if (tab === "plans") loadFeePlans();
        if (tab === "records") loadFeeRecords();
        if (tab === "online") loadOnlinePayments();
    }

    function reloadFees() {
        const open = document.querySelector(".fee-tab.active")?.dataset.ftab || "summary";
        // The other tabs belong to one college; without one chosen, the KAMBUS team starts here.
        showFeeTab(isPlatformSuperAdmin() && !getSelectedCampusId() ? "online" : open);
    }

    // After a change: whatever shows fees now.
    function refreshFees() {
        if (!document.getElementById("studentFeesModal")?.classList.contains("hidden")) loadStudentFees();
        if (activeSection === "fees") reloadFees();
    }

    async function loadFeeSummary() {
        try {
            const d = await apiRequest("/admin/fee-summary");
            document.getElementById("feeTotalRecords").textContent = d.total_records;
            document.getElementById("feePaidCount").textContent = d.paid;
            document.getElementById("feePendingCount").textContent = d.pending + (d.partial || 0);
            document.getElementById("feeOverdueCount").textContent = d.overdue;
            document.getElementById("feeExpected").textContent = rupees(d.total_expected);
            document.getElementById("feeCollected").textContent = rupees(d.total_collected);
            document.getElementById("feeOutstanding").textContent = rupees(d.total_outstanding);
            const without = d.students_without_fee || 0;
            document.getElementById("feeWithoutRow").classList.toggle("hidden", !without);
            document.getElementById("feeWithoutText").textContent = `${without} student${without === 1 ? " has" : "s have"} no fee yet`;
        } catch (err) { showToast("error", "Couldn’t load fees", err.message); }
    }

    async function loadFeePlans() {
        const el = document.getElementById("feePlansList");
        try {
            feePlans = await apiRequest("/admin/fee-plans");
            if (!feePlans.length) { el.innerHTML = emptyLine("No fee plans yet. Tap “New Plan” to add one."); return; }
            el.innerHTML = feePlans.map(p => `<div class="kx-card p-3 flex justify-between items-center gap-3">
                <div class="min-w-0">
                    <span class="text-sm font-semibold">${escapeHtml(p.name)}</span>
                    <span class="text-xs text-ink-muted ml-2">${escapeHtml(p.period)}</span>
                    ${p.description ? `<p class="text-[10px] text-ink-muted">${escapeHtml(p.description)}</p>` : ""}
                </div>
                <div class="text-right shrink-0">
                    <p class="text-sm font-bold text-teal-600">${rupees(p.amount)}</p>
                    <span class="text-[10px] ${p.is_active ? 'text-emerald-600' : 'text-ink-muted'}">${p.is_active ? "Active" : "Inactive"}</span>
                    <button onclick="window.KambusAdmin.editFeePlan(${idArg(p.id)})" class="text-xs kx-btn py-1 px-2 ml-2">Edit</button>
                </div>
            </div>`).join("");
        } catch (err) { showLoadError(el, err); }
    }

    const FEE_PERIOD_OPTIONS = [["monthly", "Monthly"], ["quarterly", "Quarterly"], ["semester", "Semester"], ["annual", "Annual"]]
        .map(([value, label]) => ({ value, label }));

    function showAddFeePlan() {
        openQuickForm({
            title: "New fee plan",
            fields: [
                { name: "name", label: "Plan name", required: true, maxlength: 200, hint: "For example: Semester 1 Bus Fee" },
                { name: "period", label: "Period", type: "select", options: FEE_PERIOD_OPTIONS, value: "semester", required: true },
                { name: "amount", label: "Amount (₹)", type: "number", required: true },
                { name: "description", label: "Description", maxlength: 500 },
            ],
            onSubmit: async v => {
                await apiRequest("/admin/fee-plans", { method: "POST", body: { ...v, amount: Number(v.amount) } });
                showToast("success", "Fee plan saved", v.name);
                loadFeePlans();
            },
        });
    }

    function editFeePlan(planId) {
        const plan = feePlans.find(p => p.id === planId);
        if (!plan) return;
        openQuickForm({
            title: "Edit fee plan",
            fields: [
                { name: "name", label: "Plan name", required: true, value: plan.name, maxlength: 200 },
                { name: "amount", label: "Amount (₹)", type: "number", required: true, value: plan.amount, hint: "Fees already assigned keep their amount." },
                { name: "description", label: "Description", value: plan.description, maxlength: 500 },
                { name: "is_active", label: "Status", type: "select", required: true, value: String(plan.is_active), options: [{ value: "true", label: "Active" }, { value: "false", label: "Inactive" }] },
            ],
            onSubmit: async v => {
                await apiRequest(`/admin/fee-plans/${planId}`, {
                    method: "PUT",
                    body: { name: v.name, amount: Number(v.amount), description: v.description || "", is_active: v.is_active === "true" },
                });
                showToast("success", "Fee plan updated", v.name);
                loadFeePlans();
            },
        });
    }

    const FEE_STATUS_STYLE = {
        paid: ["border-emerald-500", "text-emerald-600"],
        pending: ["border-amber-500", "text-amber-600"],
        partial: ["border-blue-500", "text-blue-600"],
        waived: ["border-slate-300", "text-ink-muted"],
        overdue: ["border-rose-500", "text-rose-600"],
    };

    // Opens in the browser, where it can be printed or saved as PDF.
    function receiptLink(p) {
        const returned = p.refunded_amount > 0 ? ` · ${rupees(p.refunded_amount)} returned` : "";
        return `<p class="text-[11px]"><a href="${escapeHtml(API_BASE + p.receipt_path)}" target="_blank" rel="noopener" class="text-teal-600 font-semibold underline">Receipt ${escapeHtml(p.office_receipt || p.receipt_number)}</a>
            <span class="text-ink-muted">${rupees(p.amount)}${p.mode ? ` · ${escapeHtml(p.mode)}` : ""}${p.is_test ? " · TEST" : ""}${returned}</span></p>`;
    }

    // named: also show whose fee it is
    function feeCard(f, named = true) {
        feesById.set(f.id, f);
        const [border, color] = FEE_STATUS_STYLE[f.is_overdue ? "overdue" : f.status] || FEE_STATUS_STYLE.waived;
        const open = f.status !== "paid" && f.status !== "waived";
        return `<div class="kx-card p-3 border-l-4 ${border}">
            <div class="flex justify-between items-start gap-3">
                <div class="min-w-0">
                    ${named ? `<span class="text-sm font-semibold">${escapeHtml(f.student_name || "Student")}</span>
                    ${f.roll_number ? `<span class="text-xs text-ink-muted ml-1">${escapeHtml(f.roll_number)}</span>` : ""}` : ""}
                    ${f.plan_name ? `<p class="text-xs text-teal-600">${escapeHtml(f.plan_name)}</p>` : named ? "" : '<p class="text-xs text-teal-600">Bus fee</p>'}
                    <p class="text-[11px] text-ink-muted">Due: ${escapeHtml(f.due_date || "-")} ${f.is_overdue ? '<span class="text-rose-600 font-bold">OVERDUE</span>' : ""}</p>
                    ${f.payments?.length ? f.payments.map(receiptLink).join("") : f.receipt_number ? `<p class="text-[10px] text-ink-muted">Receipt: ${escapeHtml(f.receipt_number)}</p>` : ""}
                    ${f.notes ? `<p class="text-[10px] text-ink-muted">${escapeHtml(f.notes)}</p>` : ""}
                </div>
                <div class="text-right shrink-0">
                    <p class="text-sm font-bold">${rupees(f.amount)}</p>
                    <span class="text-[10px] font-semibold uppercase ${color}">${escapeHtml(f.status)}</span>
                    ${f.paid_amount > 0 ? `<p class="text-[10px] text-emerald-600">Paid: ${rupees(f.paid_amount)}</p>` : ""}
                    <div class="flex gap-1 mt-1 justify-end">
                        ${open ? `<button type="button" onclick="window.KambusAdmin.openFeePayment(${idArg(f.id)})" class="text-xs py-1 px-2 bg-emerald-600 text-white hover:bg-emerald-700 rounded">Pay</button>` : ""}
                        ${f.status !== "waived" ? `<button type="button" onclick="window.KambusAdmin.editFee(${idArg(f.id)})" class="text-xs kx-btn py-1 px-2">Edit</button>` : ""}
                        ${open ? `<button type="button" onclick="window.KambusAdmin.waiveFee(${idArg(f.id)})" class="text-xs kx-btn py-1 px-2 text-ink-muted">Waive</button>` : ""}
                    </div>
                </div>
            </div>
        </div>`;
    }

    function studentWithoutFeeCard(s) {
        return `<div class="kx-card p-3 flex justify-between items-center gap-3">
            <div class="min-w-0">
                <span class="text-sm font-semibold">${escapeHtml(s.student_name || "Student")}</span>
                <span class="text-xs text-ink-muted ml-1">${escapeHtml(s.roll_number)}</span>
            </div>
            <button type="button" onclick="window.KambusAdmin.assignFeeTo(${idArg(s.student_id)}, ${jsArg(s.student_name || "Student")}, ${jsArg(s.roll_number)})" class="text-xs py-1 px-2 bg-teal-600 text-white hover:bg-teal-700 rounded shrink-0">Assign fee</button>
        </div>`;
    }

    async function loadFeeRecords() {
        const el = document.getElementById("feeRecordsList");
        const status = document.getElementById("feeStatusFilter")?.value || "all";
        const search = (document.getElementById("feeStudentSearch")?.value || "").trim();
        const noFee = status === "none";
        const query = new URLSearchParams({ ...(noFee ? {} : { status }), ...(search ? { search } : {}) });
        const request = ++feeRecordsRequest;
        try {
            const rows = await apiRequest(`${noFee ? "/admin/students-without-fee" : "/admin/student-fees"}?${query}`);
            if (request !== feeRecordsRequest) return;  // a newer filter is on its way
            el.innerHTML = rows.length ? rows.map(row => noFee ? studentWithoutFeeCard(row) : feeCard(row)).join("")
                : emptyLine(noFee && !search ? "Every active student has a fee." : noFee ? "No students found." : "No fee records found.");
        } catch (err) { if (request === feeRecordsRequest) showLoadError(el, err); }
    }

    function showStudentsWithoutFee() {
        document.getElementById("feeStatusFilter").value = "none";
        document.getElementById("feeStudentSearch").value = "";
        showFeeTab("records");
    }

    // One student's fees, opened from the student list.
    function openStudentFees(studentId, name, rollNumber) {
        feesOfStudent = { id: studentId, name: name || "Student", roll: rollNumber || "" };
        document.getElementById("editStudentModal")?.classList.add("hidden");
        document.getElementById("studentFeesTitle").textContent = `Fees of ${feesOfStudent.name}`;
        document.getElementById("studentFeesRoll").textContent = feesOfStudent.roll;
        document.getElementById("studentFeesTotal").textContent = "";
        document.getElementById("studentFeesList").innerHTML = emptyLine("Loading…");
        document.getElementById("studentFeesModal").classList.remove("hidden");
        lockScroll();
        loadStudentFees();
    }

    async function loadStudentFees() {
        const student = feesOfStudent;
        const list = document.getElementById("studentFeesList");
        try {
            const fees = await apiRequest(`/admin/student-fees?student_id=${student.id}`);
            if (student !== feesOfStudent) return;  // another student was opened meanwhile
            const left = fees.filter(f => f.status !== "waived").reduce((sum, f) => sum + f.amount - (f.paid_amount || 0), 0);
            document.getElementById("studentFeesTotal").textContent = fees.length ? (left > 0 ? `${rupees(left)} left to pay` : "Nothing left to pay") : "";
            list.innerHTML = fees.length ? fees.map(f => feeCard(f, false)).join("") : emptyLine("No fee yet. Tap “Assign fee” to add one.");
        } catch (err) { if (student === feesOfStudent) showLoadError(list, err); }
    }

    function closeStudentFees() {
        document.getElementById("studentFeesModal")?.classList.add("hidden");
        unlockScroll();
    }

    function openFeesFromEdit() {
        const student = cachedStudents.find(s => String(s.student_id) === document.getElementById("editStudentId").value);
        if (student) openStudentFees(student.student_id, student.name, student.roll_number);
    }

    async function activePlanOptions() {
        feePlans = await apiRequest("/admin/fee-plans");
        return feePlans.filter(p => p.is_active).map(p => ({ value: p.id, label: `${p.name} (${rupees(p.amount)})` }));
    }

    async function showAssignFee() {
        try {
            const data = await cachedGet("/admin/students?status=active");
            await openAssignFee("Assign fee to a student", [
                { name: "student_id", label: "Student", type: "select", required: true, search: "Search name or roll number",
                  options: (data.students || []).filter(s => s.is_active !== false).map(s => ({ value: s.student_id, label: `${s.name || "Student"} (${s.roll_number})` })) },
            ]);
        } catch (err) { showToast("error", "Couldn’t open the form", err.message); }
    }

    async function assignFeeTo(studentId, name, rollNumber) {
        try {
            await openAssignFee(`Assign fee to ${name} (${rollNumber})`, [], studentId);
        } catch (err) { showToast("error", "Couldn’t open the form", err.message); }
    }

    function assignFeeToOpenStudent() {
        if (feesOfStudent) assignFeeTo(feesOfStudent.id, feesOfStudent.name, feesOfStudent.roll);
    }

    async function openAssignFee(title, studentFields, studentId = null) {
        const plans = await activePlanOptions();
        openQuickForm({
            title,
            submitLabel: "Assign fee",
            fields: [
                ...studentFields,
                { name: "plan_id", label: "Fee plan", type: "select", options: plans, placeholder: "No plan, enter an amount" },
                { name: "amount", label: "Amount (₹)", type: "number", hint: "Leave empty to use the plan’s amount." },
                { name: "due_date", label: "Due date", type: "date", required: true },
            ],
            onSubmit: async v => {
                if (!v.plan_id && !v.amount) throw new Error("Choose a fee plan or enter an amount.");
                const body = { student_id: Number(studentId ?? v.student_id), due_date: v.due_date };
                if (v.plan_id) body.plan_id = Number(v.plan_id);
                if (v.amount) body.amount = Number(v.amount);
                const fee = await apiRequest("/admin/student-fees", { method: "POST", body });
                showToast("success", "Fee assigned", `${fee.student_name || "Student"}: ${rupees(fee.amount)}`);
                refreshFees();
            },
        });
    }

    async function editFee(feeId) {
        const fee = feesById.get(feeId);
        if (!fee) return;
        try {
            const plans = await activePlanOptions();
            if (fee.plan_id && !plans.some(p => p.value === fee.plan_id)) plans.push({ value: fee.plan_id, label: `${fee.plan_name} (inactive)` });
            const paid = fee.paid_amount || 0;
            openQuickForm({
                title: `Edit fee of ${fee.student_name || "student"}`,
                submitLabel: "Save changes",
                fields: [
                    { name: "plan_id", label: "Fee plan", type: "select", options: plans, value: fee.plan_id, placeholder: "No plan" },
                    { name: "amount", label: "Amount (₹)", type: "number", required: true, value: fee.amount, hint: paid ? `${rupees(paid)} is already paid, so it can’t be lower.` : "" },
                    { name: "due_date", label: "Due date", type: "date", required: true, value: fee.due_date },
                    { name: "notes", label: "Notes", value: fee.notes, maxlength: 500 },
                ],
                onSubmit: async v => {
                    await apiRequest(`/admin/student-fees/${feeId}`, {
                        method: "PUT",
                        body: { plan_id: v.plan_id ? Number(v.plan_id) : null, amount: Number(v.amount), due_date: v.due_date, notes: v.notes },
                    });
                    showToast("success", "Fee updated", `${fee.student_name || "Student"}: ${rupees(v.amount)}`);
                    refreshFees();
                },
            });
            // Another plan brings its own amount; it can still be typed over.
            document.getElementById("quickField_plan_id").onchange = event => {
                const plan = feePlans.find(p => String(p.id) === event.target.value);
                if (plan) document.getElementById("quickField_amount").value = plan.amount;
            };
        } catch (err) { showToast("error", "Couldn’t open the form", err.message); }
    }

    async function showBulkAssignFee() {
        try {
            const plans = await activePlanOptions();
            if (!plans.length) { showToast("warning", "No active fee plan", "Add a fee plan first, then assign it to everyone."); return; }
            openQuickForm({
                title: "Assign fee to all students",
                submitLabel: "Assign to all",
                fields: [
                    { name: "plan_id", label: "Fee plan", type: "select", options: plans, required: true },
                    { name: "due_date", label: "Due date", type: "date", required: true, hint: "Every active student gets this fee. Students who already have it for this date are skipped." },
                ],
                onSubmit: async v => {
                    const d = await apiRequest("/admin/student-fees/bulk", { method: "POST", body: { plan_id: Number(v.plan_id), due_date: v.due_date } });
                    showToast("success", "Fees assigned", `${d.created} new fee records for ${d.total_students} students.`);
                    reloadFees();
                },
            });
        } catch (err) { showToast("error", "Couldn’t open the form", err.message); }
    }

    // The payment window: choose the amount, show the QR code or take cash, receipt.
    // `feePay` is the payment on the screen now; an answer about an older one is dropped.
    let feePay = null;

    const feeLeft = fee => Math.max(0, Math.round((fee.amount - (fee.paid_amount || 0)) * 100) / 100);

    function drawFeePay(html) {
        const { fee } = feePay;
        document.getElementById("feePayTitle").textContent = `Bus fee of ${fee.student_name || "student"}`;
        document.getElementById("feePayRoll").textContent = [fee.roll_number, fee.plan_name].filter(Boolean).join(" · ");
        document.getElementById("feePayBody").innerHTML = html;
    }

    function feePayError(message) {
        const box = document.getElementById("feePayError");
        if (!box) return;
        box.textContent = message || "";
        box.classList.toggle("hidden", !message);
    }

    async function openFeePayment(feeId, isNew = false) {
        const fee = feesById.get(feeId);
        if (!fee) return;
        const mine = feePay = { fee, step: "amount" };
        drawFeePay(emptyLine("Loading…"));
        document.getElementById("feePayModal").classList.remove("hidden");
        lockScroll();
        const settings = await apiRequest("/admin/payment-settings").catch(() => null);
        if (feePay !== mine) return;
        mine.settings = settings;
        drawAmountStep(isNew);
    }

    function drawAmountStep(isNew = false) {
        const { fee, settings } = feePay;
        const left = feeLeft(fee);
        const smallest = Math.min(left, settings?.min_part_amount || 1);
        const online = Boolean(settings?.ready);
        drawFeePay(`<form id="feePayForm" class="space-y-4">
            ${isNew ? '<p class="text-xs font-semibold text-emerald-600">Student created. Now the bus fee:</p>' : ""}
            <div class="space-y-2 text-sm">
                <label class="flex items-center gap-2 p-3 border border-line rounded"><input type="radio" name="part" value="" checked><span class="flex-1 font-semibold text-navy">Full amount</span><span class="font-bold">${rupees(left)}</span></label>
                <label class="flex items-center gap-2 p-3 border border-line rounded"><input type="radio" name="part" value="1"><span class="flex-1 font-semibold text-navy">Part of it</span>
                    <input id="feePayAmount" type="number" inputmode="decimal" step="0.01" min="${smallest}" max="${left}" placeholder="Amount (₹)" aria-label="Part amount in rupees" disabled class="p-2 border border-line rounded text-navy w-32"></label>
                ${online && smallest > 1 && smallest < left ? `<p class="text-[11px] text-ink-muted">Smallest part by QR code: ${rupees(smallest)}</p>` : ""}
            </div>
            <p id="feePayError" role="alert" class="hidden text-xs text-rose-600 font-semibold"></p>
            ${online ? `<button type="submit" id="feePayShowQr" class="w-full py-3 bg-brand hover:bg-brandDark text-white font-semibold rounded shadow text-sm">Show QR code</button>`
                : `<p class="text-xs text-ink-muted">${settings ? "KAMBUS has not switched on QR code payments for this college yet." : "Couldn’t check online payment. Cash still works."}</p>`}
            <div class="flex gap-2 text-xs">
                <button type="button" onclick="window.KambusAdmin.recordOpenFeePayment()" class="flex-1 py-2.5 bg-bg hover:bg-slate-200 text-navy font-semibold rounded">Cash or other</button>
                <button type="button" onclick="window.KambusAdmin.closeFeePayment()" class="flex-1 py-2.5 bg-bg hover:bg-slate-200 text-navy font-semibold rounded">Pay later</button>
            </div>
        </form>`);
        const form = document.getElementById("feePayForm");
        const amount = document.getElementById("feePayAmount");
        form.onchange = () => {
            amount.disabled = !form.part.value;
            amount.required = Boolean(form.part.value);
            if (form.part.value && !amount.value) amount.focus();
        };
        form.onsubmit = event => { event.preventDefault(); if (online) showFeeQr(form.part.value ? Number(amount.value) : left); };
    }

    async function showFeeQr(amount) {
        const mine = feePay;
        const button = document.getElementById("feePayShowQr");
        if (button.disabled) return;
        button.disabled = true;
        button.textContent = "Making the QR code…";
        feePayError("");
        let payment;
        try {
            payment = await apiRequest(`/admin/student-fees/${mine.fee.id}/qr`, { method: "POST", body: { amount } });
        } catch (err) {
            if (feePay !== mine) return;
            button.disabled = false;
            button.textContent = "Show QR code";
            feePayError(err.message);
            return;
        }
        if (feePay !== mine) {  // the window was closed meanwhile: nobody sees this code
            apiRequest(`/admin/fee-payments/${payment.id}/cancel`, { method: "POST" }).catch(() => {});
            return;
        }
        mine.step = "qr";
        mine.payment = payment;
        mine.endsAt = Date.now() + payment.seconds_left * 1000;
        drawFeePay(`<div class="text-center space-y-3">
            ${payment.is_test ? '<p class="text-xs font-semibold text-amber-600">TEST MODE: no real money is paid.</p>' : ""}
            <p class="text-3xl font-bold text-navy">${rupees(payment.amount)}</p>
            <img src="${escapeHtml(payment.qr_image_url)}" alt="QR code to pay ${rupees(payment.amount)}" class="fee-qr" onerror="window.KambusAdmin.feeQrMissing()">
            <p class="text-sm font-semibold text-navy">Scan with any UPI app and pay</p>
            <p class="text-xs text-ink-muted"><span id="feePayWait">Waiting for the payment…</span> <span id="feePayTime" class="font-mono"></span></p>
            <p id="feePayError" role="alert" class="hidden text-xs text-rose-600 font-semibold"></p>
            <button type="button" onclick="window.KambusAdmin.cancelFeeQr()" id="feePayCancel" class="w-full py-2.5 bg-bg hover:bg-slate-200 text-navy font-semibold rounded text-xs">Cancel this QR code</button>
        </div>`);
        mine.clock = setInterval(() => feeQrTick(mine), 1000);
        feeQrTick(mine);
        watchFeeQr(mine);
    }

    function feeQrMissing() {
        feePayError("The QR code picture did not load. Check the internet, then cancel and make a new one.");
    }

    function feeQrTick(mine) {
        if (feePay !== mine) { clearInterval(mine.clock); return; }
        if (document.getElementById("feePayModal").classList.contains("hidden")) { closeFeePayment(); return; }  // closed with Escape or Back
        const left = Math.max(0, Math.round((mine.endsAt - Date.now()) / 1000));
        const time = document.getElementById("feePayTime");
        if (time) time.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
    }

    // Asks until the money is there. A failed question is asked again.
    async function watchFeeQr(mine) {
        while (feePay === mine && mine.step === "qr") {
            await new Promise(done => setTimeout(done, 3000));
            if (feePay !== mine || mine.step !== "qr") return;
            try {
                const payment = await apiRequest(`/admin/fee-payments/${mine.payment.id}`);
                if (feePay !== mine || mine.step !== "qr") return;
                if (payment.status !== "waiting") { feeQrEnded(mine, payment); return; }
                feePayError(payment.problem);
            } catch (err) {
                if (feePay === mine && mine.step === "qr") feePayError("No connection. Trying again…");
            }
        }
    }

    function feeQrEnded(mine, payment) {
        clearInterval(mine.clock);
        mine.fee = payment.fee;
        feesById.set(payment.fee.id, payment.fee);
        if (payment.status === "paid") { showFeePaid(payment); return; }
        mine.step = "amount";
        drawAmountStep();
        feePayError(payment.status === "expired" ? "The time for this QR code is over and nobody paid. Make a new one." : "");
    }

    async function cancelFeeQr() {
        const mine = feePay;
        const button = document.getElementById("feePayCancel");
        button.disabled = true;
        try {
            const payment = await apiRequest(`/admin/fee-payments/${mine.payment.id}/cancel`, { method: "POST" });
            if (feePay === mine && mine.step === "qr") feeQrEnded(mine, payment);
        } catch (err) {
            if (feePay !== mine || mine.step !== "qr") return;
            button.disabled = false;
            feePayError(err.message);
        }
    }

    function showFeePaid(payment) {
        const { fee } = feePay;
        const left = feeLeft(fee);
        const extra = Math.round((fee.paid_amount - fee.amount) * 100) / 100;
        feePay.step = "done";
        drawFeePay(`<div class="text-center space-y-3">
            <p class="text-xs font-semibold uppercase text-emerald-600">Payment received</p>
            <p class="text-3xl font-bold text-emerald-600">${rupees(payment.amount)}</p>
            <p class="text-sm text-navy">Receipt <span class="font-mono font-semibold">${escapeHtml(payment.receipt_number)}</span></p>
            <p class="text-xs text-ink-muted">${left > 0 ? `${rupees(left)} left to pay` : "Bus fee fully paid"}. The student sees the receipt in the KAMBUS app, and so do parents linked to them.</p>
            ${extra > 0 ? `<p class="text-xs font-semibold text-rose-600">${rupees(extra)} more than the fee was paid. Return it to the parent.</p>` : ""}
            <a href="${escapeHtml(API_BASE + payment.receipt_path)}" target="_blank" rel="noopener" class="block w-full py-3 bg-brand hover:bg-brandDark text-white font-semibold rounded shadow text-sm">Open receipt to print or save</a>
            <button type="button" onclick="window.KambusAdmin.closeFeePayment()" class="w-full py-2.5 bg-bg hover:bg-slate-200 text-navy font-semibold rounded text-xs">Done</button>
        </div>`);
        refreshFees();
    }

    // Closing the window ends the QR code: nobody is left to look at it.
    function closeFeePayment() {
        const mine = feePay;
        feePay = null;
        if (mine) clearInterval(mine.clock);
        document.getElementById("feePayModal")?.classList.add("hidden");
        unlockScroll();
        if (mine?.step !== "qr") return;
        apiRequest(`/admin/fee-payments/${mine.payment.id}/cancel`, { method: "POST" }).then(payment => {
            if (payment.status !== "paid") return;
            showToast("success", "Payment received", `${rupees(payment.amount)} from ${payment.fee.student_name || "student"} came just before closing.`);
            refreshFees();
        }).catch(() => {});  // it ends by itself, and money that came is counted later
    }

    function recordOpenFeePayment() {
        const form = document.getElementById("feePayForm");
        recordFeePayment(feePay.fee.id, form.part.value ? Number(document.getElementById("feePayAmount").value) || null : null);
    }

    function recordFeePayment(feeId, amount = null) {
        const fee = feesById.get(feeId);
        if (!fee) return;
        const balance = feeLeft(fee);
        openQuickForm({
            title: `Payment from ${fee.student_name || "student"}`,
            submitLabel: "Record payment",
            fields: [
                { name: "paid_amount", label: "Amount received (₹)", type: "number", required: true, value: amount ?? balance, max: balance, hint: `${rupees(balance)} left to pay.` },
                { name: "payment_mode", label: "Payment mode", type: "select", options: ["Cash", "UPI", "Bank Transfer", "Card", "Cheque", "Other"].map(m => ({ value: m, label: m })), required: true },
                { name: "receipt_number", label: "Your own receipt number", maxlength: 40, hint: "KAMBUS makes a receipt by itself." },
            ],
            onSubmit: async v => {
                const paid = await apiRequest(`/admin/student-fees/${feeId}/pay`, { method: "PUT", body: { ...v, paid_amount: Number(v.paid_amount) } });
                feesById.set(feeId, paid);
                if (feePay?.fee.id === feeId) {
                    feePay.fee = paid;
                    showFeePaid(paid.payment);
                    return;
                }
                showToast("success", "Payment recorded", `${rupees(v.paid_amount)} from ${fee.student_name || "student"}.`);
                refreshFees();
            },
        });
    }

    /** For the KAMBUS team: sends one email now, and shows the mail server's own reason when it fails. */
    function openTestEmail() {
        openQuickForm({
            title: "Send a test email",
            submitLabel: "Send",
            busyLabel: "Sending…",
            fields: [{ name: "email", label: "Send to", type: "email", required: true, maxlength: 120, hint: "Uses the same mail account as sign-up codes and password links." }],
            onSubmit: async ({ email }) => {
                const result = await apiRequest("/super-admin/test-email", { method: "POST", body: { email } });
                if (!result.sent) throw new Error(result.reason);
                showToast("success", "Email sent", `Sent from ${result.sent_from}. Nothing after a few minutes? Check spam, then the email log of your mail provider.`);
            },
        });
    }

    // ── Enquiries from the website, for the KAMBUS team ──

    let enquiries = [];
    const ENQUIRY_STATUS = { new: "New", contacted: "Contacted", closed: "Closed" };

    async function loadEnquiries() {
        const el = document.getElementById("enquiriesList");
        if (!el) return;
        try {
            const data = await apiRequest("/super-admin/enquiries");
            enquiries = data.enquiries || [];
            setCount("team", data.new);
            el.innerHTML = enquiries.length
                ? `<div class="grid grid-cols-1 lg:grid-cols-2 gap-3">${enquiries.map(enquiryCard).join("")}</div>` +
                    (data.total > enquiries.length ? `<p class="mt-3 text-xs text-ink-muted">The newest ${enquiries.length} of ${data.total} are shown.</p>` : "")
                : `<div class="kx-empty-card">No enquiries yet. They arrive here when a college fills in the form on the website.</div>`;
        } catch (e) {
            el.innerHTML = `<div class="p-8 text-center text-xs text-red-500">Enquiries did not load: ${escapeHtml(e.message)}</div>`;
        }
    }

    function enquiryCard(q) {
        const size = [q.buses && `${q.buses} ${q.buses === 1 ? "bus" : "buses"}`, q.students && `${q.students} students`].filter(Boolean).join(", ");
        const link = "inline-flex items-center px-3 py-2 rounded border border-line text-xs font-semibold text-navy break-all";
        return `<article class="bg-white border border-line rounded-lg p-4 space-y-3 text-sm text-navy">
            <div class="flex items-start justify-between gap-3">
                <div class="min-w-0">
                    <h3 class="font-semibold break-words">${escapeHtml(q.institution)}</h3>
                    <p class="text-xs text-ink-muted break-words">${escapeHtml([q.institution_type === "school" ? "School" : "College", q.city, size].filter(Boolean).join(" · "))}</p>
                </div>
                <select aria-label="Status of ${escapeHtml(q.institution)}" onchange="window.KambusAdmin.setEnquiryStatus(${Number(q.id)}, this)" class="p-2 border border-line rounded text-xs font-semibold text-navy bg-white">
                    ${Object.entries(ENQUIRY_STATUS).map(([value, label]) => `<option value="${value}"${value === q.status ? " selected" : ""}>${label}</option>`).join("")}
                </select>
            </div>
            <p class="break-words">${escapeHtml([q.name, q.role].filter(Boolean).join(", "))} <span class="text-xs text-ink-muted">asked at ${formatDateTime(q.created_at)}</span></p>
            <div class="flex flex-wrap gap-2">
                <a class="${link}" href="tel:${escapeHtml(q.phone.replace(/[^0-9+]/g, ""))}">Call ${escapeHtml(q.phone)}</a>
                ${q.email ? `<a class="${link}" href="mailto:${escapeHtml(encodeURIComponent(q.email))}">${escapeHtml(q.email)}</a>` : ""}
            </div>
            ${q.features.length ? `<p class="text-xs text-ink-muted break-words">Wants: ${escapeHtml(q.features.join(", "))}</p>` : ""}
            ${q.message ? `<p class="whitespace-pre-wrap break-words bg-bg rounded p-3 text-xs">${escapeHtml(q.message)}</p>` : ""}
            ${q.note ? `<p class="text-xs break-words"><b>Your note:</b> ${escapeHtml(q.note)}</p>` : ""}
            <div class="flex gap-4 text-xs font-semibold">
                <button type="button" class="py-2 text-navy" onclick="window.KambusAdmin.openEnquiryNote(${Number(q.id)})">${q.note ? "Change note" : "Add a note"}</button>
                <button type="button" class="py-2 text-danger" onclick="window.KambusAdmin.deleteEnquiry(${Number(q.id)})">Delete</button>
            </div>
        </article>`;
    }

    async function setEnquiryStatus(id, select) {
        select.disabled = true;
        try {
            await apiRequest(`/super-admin/enquiries/${id}`, { method: "PATCH", body: { status: select.value } });
        } catch (e) {
            showToast("error", "Status not saved", e.message);
        }
        loadEnquiries();
    }

    function openEnquiryNote(id) {
        const enquiry = enquiries.find(q => q.id === id);
        if (!enquiry) return;
        openQuickForm({
            title: `Note for ${enquiry.institution}`,
            fields: [{ name: "note", label: "Note", value: enquiry.note || "", maxlength: 500, hint: "Only the KAMBUS team sees it." }],
            onSubmit: async ({ note }) => {
                await apiRequest(`/super-admin/enquiries/${id}`, { method: "PATCH", body: { note: note || "" } });
                loadEnquiries();
            },
        });
    }

    async function deleteEnquiry(id) {
        const enquiry = enquiries.find(q => q.id === id);
        if (!enquiry || !await confirm(`Delete the enquiry of ${enquiry.institution}? Its phone number and message are lost.`)) return;
        try {
            await apiRequest(`/super-admin/enquiries/${id}`, { method: "DELETE" });
            showToast("success", "Enquiry deleted", enquiry.institution);
        } catch (e) {
            showToast("error", "Not deleted", e.message);
        }
        loadEnquiries();
    }

    // ── Online payments, for the KAMBUS team: its Razorpay account, and the settlement with each college ──

    let paymentAccount = null;
    let collegePayments = [];
    let openCollege = null;  // the college whose money window is open

    const moneyRow = (label, value, strong = false) => `<div class="flex justify-between gap-3 text-sm"><span class="text-ink-muted">${label}</span><span class="${strong ? "font-bold" : "font-semibold"} text-navy text-right break-all">${value}</span></div>`;

    async function loadOnlinePayments() {
        const el = document.getElementById("feeOnline");
        try {
            const [account, colleges] = await Promise.all([apiRequest("/super-admin/payment-account"), apiRequest("/super-admin/college-payments")]);
            paymentAccount = account;
            collegePayments = colleges;
            el.innerHTML = accountCard(account) + colleges.map(collegePaymentCard).join("");
        } catch (err) { showLoadError(el, err); }
    }

    function accountCard(a) {
        const state = a.ready ? (a.is_test ? "Connected in test mode: no real money is paid" : "Connected") : a.key_id ? "The saved keys can’t be read any more. Enter them again." : "Not connected yet";
        return `<div class="kx-card p-4 space-y-3 border-l-4 ${a.ready ? "border-emerald-500" : "border-amber-500"}">
            <div><p class="text-sm font-semibold text-navy">KAMBUS’s Razorpay account</p><p class="text-xs text-ink-muted">${state}. Every online bus fee arrives here.</p></div>
            ${moneyRow("Key ID", escapeHtml(a.key_id || "-"))}
            ${moneyRow("Webhook secret", a.has_webhook_secret ? "Saved" : "Not set")}
            <button type="button" onclick="window.KambusAdmin.editPaymentAccount()" class="w-full py-2.5 bg-brand hover:bg-brandDark text-white font-semibold rounded shadow text-xs">${a.key_id ? "Change" : "Connect"}</button>
            <details class="text-xs text-ink-muted"${a.ready ? "" : " open"}><summary class="font-semibold text-navy">How to connect it</summary>
                <div class="space-y-2 pt-2">
                    <p>1. In the Razorpay dashboard, open Account &amp; Settings, then API Keys, and make a key.</p>
                    <p>2. Enter the Key ID and Key Secret here. Never send them in a message.</p>
                    <p>3. In Razorpay, open Webhooks and add the address below with the events qr_code.credited and refund.processed. Make up a long secret and enter the same one here. It lets KAMBUS hear of late payments and refunds.</p>
                    <p class="font-mono text-navy break-all select-all">${escapeHtml(a.webhook_url)}</p>
                </div>
            </details>
        </div>`;
    }

    function collegePaymentCard(c) {
        return `<div class="kx-card p-4 flex items-center justify-between gap-3 border-l-4 ${c.enabled ? "border-emerald-500" : "border-slate-300"}">
            <div class="min-w-0">
                <p class="text-sm font-semibold text-navy">${escapeHtml(c.name)}</p>
                <p class="text-xs text-ink-muted">QR code payments ${c.enabled ? "on" : "off"}</p>
                <p class="text-xs text-ink-muted">Received ${rupees(c.online)} · KAMBUS’s amount ${rupees(c.kambus)} · Sent ${rupees(c.sent)}</p>
                ${c.balance > 0 ? `<p class="text-xs font-semibold text-amber-600">${rupees(c.balance)} still to settle</p>` : ""}
            </div>
            <button type="button" onclick="window.KambusAdmin.openCollegeMoney(${idArg(c.campus_id)})" class="kx-btn text-xs py-1.5 px-3 shrink-0">Open</button>
        </div>`;
    }

    function openPaymentSettings() {
        showSection("fees");
        showFeeTab("online");
    }

    function editPaymentAccount() {
        const a = paymentAccount;
        if (!a) return;
        openQuickForm({
            title: "KAMBUS’s Razorpay account",
            fields: [
                { name: "key_id", label: "Key ID", required: true, value: a.key_id, maxlength: 60, hint: "Starts with rzp_live_, or rzp_test_ for trying it out." },
                { name: "key_secret", label: "Key Secret", type: "password", required: !a.ready, maxlength: 200, hint: a.ready ? "Saved. Leave empty to keep it." : "" },
                { name: "webhook_secret", label: "Webhook secret", type: "password", maxlength: 200, hint: a.has_webhook_secret ? "Saved. Leave empty to keep it." : "At least 12 characters, the same as in Razorpay." },
            ],
            onSubmit: async v => {
                const body = Object.fromEntries(Object.entries(v).filter(([, value]) => value));
                await apiRequest("/super-admin/payment-account", { method: "PUT", body });
                showToast("success", "Saved", "The Razorpay account is connected.");
                loadOnlinePayments();
            },
        });
        document.querySelectorAll('#quickForm input[type="password"]').forEach(input => { input.autocomplete = "new-password"; });
    }

    async function openCollegeMoney(campusId) {
        const college = collegePayments.find(c => c.campus_id === campusId);
        if (!college) return;
        openCollege = college;
        document.getElementById("collegeMoneyTitle").textContent = college.name;
        document.getElementById("collegeMoneyBody").innerHTML = emptyLine("Loading…");
        document.getElementById("collegeMoneyModal").classList.remove("hidden");
        lockScroll();
        try {
            const fresh = await apiRequest(`/super-admin/college-payments/${campusId}`);
            if (openCollege?.campus_id === campusId) drawCollegeMoney(fresh);
        } catch (err) { if (openCollege?.campus_id === campusId) showLoadError(document.getElementById("collegeMoneyBody"), err); }
    }

    function drawCollegeMoney(c) {
        openCollege = c;
        const line = x => `<div class="flex items-center justify-between gap-3 text-xs py-2 border-t border-line">
            <div class="min-w-0"><p class="font-semibold text-navy">${rupees(x.amount)} <span class="font-normal text-ink-muted">${x.kind === "kambus" ? "kept by KAMBUS" : "sent to the college"} · ${escapeHtml(x.settled_on)}</span></p>
                <p class="text-ink-muted break-all">${escapeHtml(x.note)}</p></div>
            <button type="button" onclick="window.KambusAdmin.removeSettlement(${idArg(x.id)})" class="kx-btn text-xs py-1 px-2 text-ink-muted shrink-0">Remove</button>
        </div>`;
        document.getElementById("collegeMoneyBody").innerHTML = `
            ${paymentAccount?.is_test ? '<p class="text-xs font-semibold text-amber-600">Test mode: these are test payments, no real money.</p>' : ""}
            <div class="space-y-2">
                ${moneyRow("Received online", rupees(c.online))}
                ${moneyRow("KAMBUS’s amount", rupees(c.kambus))}
                ${moneyRow("Sent to the college", rupees(c.sent))}
                <div class="pt-2 border-t border-line">${c.balance < 0 ? moneyRow("Sent too much (after a refund)", rupees(-c.balance), true) : moneyRow("Still to settle", rupees(c.balance), true)}</div>
            </div>
            ${c.balance > 0 ? `<div class="flex gap-2 text-xs">
                <button type="button" onclick="window.KambusAdmin.enterKambusAmount()" class="flex-1 py-2.5 bg-bg hover:bg-slate-200 text-navy font-semibold rounded">1. KAMBUS’s amount</button>
                <button type="button" onclick="window.KambusAdmin.recordCollegeTransfer()" class="flex-1 py-2.5 bg-brand hover:bg-brandDark text-white font-semibold rounded shadow">2. I sent the rest</button>
            </div>` : ""}
            <p class="text-[11px] text-ink-muted">Razorpay charged KAMBUS ${rupees(c.gateway_fees)} for these payments. Keep that in mind when you agree on KAMBUS’s amount.${c.cash > 0 ? ` The college’s office also took ${rupees(c.cash)} in cash; that money is with the college and not counted here.` : ""}</p>
            <div><p class="text-xs font-semibold text-navy pb-1">Settlements</p>${c.settlements.length ? c.settlements.map(line).join("") : '<p class="text-xs text-ink-muted">Nothing yet.</p>'}</div>
            <button type="button" onclick="window.KambusAdmin.editCollegePayments()" class="w-full py-2.5 bg-bg hover:bg-slate-200 text-navy font-semibold rounded text-xs">Settings</button>`;
    }

    function closeCollegeMoney() {
        openCollege = null;
        document.getElementById("collegeMoneyModal")?.classList.add("hidden");
        unlockScroll();
    }

    function editCollegePayments() {
        const c = openCollege;
        openQuickForm({
            title: `Online payments of ${c.name}`,
            fields: [
                { name: "enabled", label: "QR code payments", type: "select", required: true, value: String(c.enabled), options: [{ value: "true", label: "On" }, { value: "false", label: "Off" }] },
                { name: "min_part_amount", label: "Smallest part payment (₹)", type: "number", value: c.min_part_amount, hint: "Leave empty to allow any amount." },
            ],
            onSubmit: async v => collegeMoneyChanged(await apiRequest(`/super-admin/college-payments/${c.campus_id}`, {
                method: "PUT", body: { enabled: v.enabled === "true", min_part_amount: v.min_part_amount ? Number(v.min_part_amount) : null },
            })),
        });
    }

    function collegeMoneyChanged(fresh) {
        if (openCollege?.campus_id === fresh.campus_id) drawCollegeMoney(fresh);
        loadOnlinePayments();
    }

    const addSettlement = (c, kind, v) => apiRequest(`/super-admin/college-payments/${c.campus_id}/settlements`, {
        method: "POST", body: { ...v, kind, amount: Number(v.amount) },
    }).then(collegeMoneyChanged);

    function enterKambusAmount() {
        const c = openCollege;
        openQuickForm({
            title: `KAMBUS’s amount from ${c.name}`,
            fields: [
                { name: "amount", label: "Amount you agreed on (₹)", type: "number", required: true, max: c.balance, hint: `KAMBUS holds ${rupees(c.balance)}.` },
                { name: "note", label: "What it is for", required: true, maxlength: 100, hint: "For example: Year 2026-27" },
                { name: "settled_on", label: "Date (today if empty)", type: "date" },
            ],
            onSubmit: v => addSettlement(c, "kambus", v),
        });
        const amount = document.getElementById("quickField_amount");
        amount.oninput = () => {
            const rest = Math.round((c.balance - Number(amount.value)) * 100) / 100;
            amount.nextElementSibling.textContent = rest >= 0 ? `${rupees(rest)} is left for the college.` : `KAMBUS only holds ${rupees(c.balance)}.`;
        };
    }

    function recordCollegeTransfer() {
        const c = openCollege;
        openQuickForm({
            title: `Money sent to ${c.name}`,
            submitLabel: "Write down",
            fields: [
                { name: "amount", label: "Amount sent (₹)", type: "number", required: true, value: c.balance, max: c.balance,
                  hint: `${c.kambus ? "" : "KAMBUS’s amount is not entered yet. "}This only writes down a bank transfer you already made. It does not move money.` },
                { name: "note", label: "Bank reference (UTR)", required: true, maxlength: 100 },
                { name: "settled_on", label: "Date (today if empty)", type: "date" },
            ],
            onSubmit: v => addSettlement(c, "sent", v),
        });
    }

    async function removeSettlement(settlementId) {
        const c = openCollege;
        if (!await confirm("Remove this from the list? Only do this if it was written down by mistake.")) return;
        try {
            collegeMoneyChanged(await apiRequest(`/super-admin/college-payments/${c.campus_id}/settlements/${settlementId}`, { method: "DELETE" }));
        } catch (err) { showToast("error", "Not removed", err.message); }
    }

    function waiveFee(feeId) {
        const fee = feesById.get(feeId);
        openQuickForm({
            title: `Waive fee${fee?.student_name ? ` for ${fee.student_name}` : ""}`,
            submitLabel: "Waive fee",
            fields: [{ name: "reason", label: "Reason", required: true, maxlength: 500 }],
            onSubmit: async v => {
                await apiRequest(`/admin/student-fees/${feeId}/waive`, { method: "PUT", body: { reason: v.reason } });
                showToast("success", "Fee waived", "");
                refreshFees();
            },
        });
    }

    // =========================================================================
    // 9g. COMPLIANCE — Vehicle Docs, Driver Docs, Challans
    // =========================================================================

    const DOC_LABELS = {
        rc: "RC", insurance: "Insurance", fitness: "Fitness", permit: "Permit", puc: "PUC",
        license: "License", medical: "Medical", badge: "Badge", other: "Other",
    };
    const docOptions = keys => keys.map(value => ({ value, label: DOC_LABELS[value] }));
    const shownDocs = new Map();  // "vehicle:12" -> document

    function showComplianceTab(tab) {
        document.querySelectorAll(".compliance-panel").forEach(p => p.classList.add("hidden"));
        document.querySelectorAll(".compliance-tab").forEach(b => b.classList.remove("active", "kx-btn-primary"));
        const panelMap = { overview: "complianceOverview", vehicle: "complianceVehicle", driver: "complianceDriver", challans: "complianceChallans" };
        document.getElementById(panelMap[tab])?.classList.remove("hidden");
        document.querySelector(`.compliance-tab[data-ctab="${tab}"]`)?.classList.add("active", "kx-btn-primary");
        if (tab === "overview") loadComplianceOverview();
        if (tab === "vehicle") loadVehicleDocs();
        if (tab === "driver") loadDriverDocs();
        if (tab === "challans") loadChallans();
    }

    function expiryText(days) {
        if (days < 0) return `Expired ${-days} day${days === -1 ? "" : "s"} ago`;
        return days === 0 ? "Expires today" : `${days} day${days === 1 ? "" : "s"} left`;
    }

    const expiryColor = status => status === "expired" ? "text-rose-600" : status === "expiring_soon" ? "text-amber-600" : "text-emerald-600";

    /** It is saved either way: expired documents only change what the message says. */
    function showSaved(saved, title, message) {
        const lines = saved?.document_warnings || [];
        if (lines.length) showToast("warning", `${title}, but documents have expired`, lines.join(". "), 10000);
        else showToast("success", title, message);
    }

    function expiryListHtml(title, docs, border, color) {
        if (!docs.length) return "";
        return `<h3 class="text-sm font-semibold ${color} mt-2">${title} (${docs.length})</h3>` +
            docs.map(e => `<button type="button" onclick="window.KambusAdmin.${e.bus_id ? "openBusModal" : "openDriverModal"}(${idArg(e.bus_id || e.driver_id)})" class="w-full text-left kx-card p-3 border-l-4 ${border} flex justify-between items-center gap-3">
                <div class="min-w-0"><span class="text-xs font-bold ${color}">${escapeHtml(DOC_LABELS[e.doc_type] || e.doc_type)}</span>
                <p class="text-sm">${escapeHtml(e.bus_number ? `Bus ${e.bus_number}` : e.driver_name || "")}${e.doc_number ? `, ${escapeHtml(e.doc_number)}` : ""}</p></div>
                <span class="text-xs ${color} shrink-0">${expiryText(e.days_until_expiry)}</span>
            </button>`).join("");
    }

    async function loadComplianceOverview() {
        try {
            const d = await apiRequest("/admin/compliance/overview");
            document.getElementById("compVehicleDocs").textContent = d.total_vehicle_docs;
            document.getElementById("compDriverDocs").textContent = d.total_driver_docs;
            document.getElementById("compUnpaidChallans").textContent = d.unpaid_challans;
            document.getElementById("compUnpaidFines").textContent = rupees(d.unpaid_fine_total);
            document.getElementById("compExpiredList").innerHTML = expiryListHtml("Expired documents",
                [...(d.expired_vehicle_docs || []), ...(d.expired_driver_docs || [])], "border-rose-500", "text-rose-600");
            document.getElementById("compExpiringList").innerHTML = expiryListHtml("Expiring soon",
                [...(d.expiring_vehicle_docs || []), ...(d.expiring_driver_docs || [])], "border-amber-400", "text-amber-600");
        } catch (err) { showToast("error", "Couldn’t load compliance", err.message); }
    }

    // Vehicle and driver documents differ only in whose they are.
    const DOC_KINDS = {
        vehicle: { window: "busDetailsModal", records: "modalBusRecords", shownId: () => currentViewingBusId, picker: "compVehicleBusId", list: "vehicleDocsList", path: "/admin/vehicle-documents", owner: "bus_id",
            options: busOptions, choose: "Choose a bus", types: ["rc", "insurance", "fitness", "permit", "puc", "other"] },
        driver: { window: "driverDetailsModal", records: "modalDriverRecords", shownId: () => viewingDriverId, picker: "compDriverId", list: "driverDocsList", path: "/admin/driver-documents", owner: "driver_id",
            options: driverOptions, choose: "Choose a driver", types: ["license", "medical", "badge", "other"] },
    };

    function docCard(kindName, d) {
        shownDocs.set(`${kindName}:${d.id}`, d);
        return `<div class="kx-card p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div class="min-w-0">
                <span class="text-xs font-bold ${expiryColor(d.expiry_status)}">${escapeHtml(DOC_LABELS[d.doc_type] || d.doc_type)}</span>
                <span class="text-xs text-ink-muted ml-1">${escapeHtml(d.doc_number || "")}</span>
                <p class="text-[11px] ${d.expiry_status === "expired" ? "text-rose-600 font-semibold" : "text-ink-muted"}">${d.expires_at ? `Valid until ${escapeHtml(d.expires_at)} (${expiryText(d.days_until_expiry)})` : "No expiry date"}</p>
                ${d.notes ? `<p class="text-[10px] text-ink-muted mt-1">${escapeHtml(d.notes)}</p>` : ""}
            </div>
            <div class="flex gap-1">
                <button type="button" onclick="window.KambusAdmin.${kindName === "vehicle" ? "editVehicleDoc" : "editDriverDoc"}(${idArg(d.id)})" class="text-xs kx-btn py-1 px-2">Edit</button>
                ${kindName === "vehicle" ? `<button type="button" onclick="window.KambusAdmin.deleteVehicleDoc(${idArg(d.id)})" class="text-xs kx-btn py-1 px-2 text-rose-600">Delete</button>` : ""}
            </div>
        </div>`;
    }

    /** The documents and challans inside the window of one bus or one driver. */
    async function loadRecords(kindName, ownerId) {
        const kind = DOC_KINDS[kindName];
        const el = document.getElementById(kind.records);
        const current = () => Number(kind.shownId()) === Number(ownerId);
        el.innerHTML = emptyLine("Loading…");
        try {
            const [docs, challans] = await Promise.all([
                apiRequest(`${kind.path}/${ownerId}`),
                apiRequest(`/admin/challans?${kind.owner}=${ownerId}`),
            ]);
            if (!current()) return;
            el.innerHTML = (docs.map(d => docCard(kindName, d)).join("") || `<p class="text-ink-muted">No documents added yet.</p>`) +
                (challans.map(challanCard).join("") || `<p class="text-ink-muted">No challans.</p>`);
        } catch (err) {
            if (current()) showLoadError(el, err);
        }
    }

    /** After a change: whatever shows documents or challans now shows it. */
    function refreshRecords() {
        for (const [kindName, kind] of Object.entries(DOC_KINDS)) {
            if (!document.getElementById(kind.window).classList.contains("hidden")) loadRecords(kindName, kind.shownId());
        }
        if (activeSection === "compliance") showComplianceTab(document.querySelector(".compliance-tab.active")?.dataset.ctab || "overview");
    }

    async function loadDocs(kindName) {
        const kind = DOC_KINDS[kindName];
        const el = document.getElementById(kind.list);
        try {
            await fillPicker(kind.picker, kind.options, kind.choose);
            const ownerId = document.getElementById(kind.picker).value;
            if (!ownerId) { el.innerHTML = emptyLine(`${kind.choose} to see its documents.`.replace("driver to see its", "driver to see their")); return; }
            const docs = await apiRequest(`${kind.path}/${ownerId}`);
            if (document.getElementById(kind.picker).value !== ownerId) return;
            el.innerHTML = docs.map(d => docCard(kindName, d)).join("") || emptyLine("No documents added yet.");
        } catch (err) { showLoadError(el, err); }
    }

    async function showAddDoc(kindName, ownerId) {
        const kind = DOC_KINDS[kindName];
        try {
            const owners = await kind.options();
            openQuickForm({
                title: kindName === "vehicle" ? "Add vehicle document" : "Add driver document",
                fields: [
                    { name: "owner", label: kindName === "vehicle" ? "Bus" : "Driver", type: "select", required: true, options: owners, value: ownerId || document.getElementById(kind.picker).value },
                    { name: "doc_type", label: "Document", type: "select", required: true, options: docOptions(kind.types) },
                    { name: "doc_number", label: "Document number", hint: kindName === "driver" ? "A licence takes the number from the driver’s profile when this is empty." : "" },
                    { name: "expires_at", label: "Expiry date", type: "date" },
                    { name: "notes", label: "Notes", maxlength: 500 },
                ],
                onSubmit: async ({ owner, ...doc }) => {
                    await apiRequest(kind.path, { method: "POST", body: { ...doc, [kind.owner]: Number(owner) } });
                    showToast("success", "Document added", DOC_LABELS[doc.doc_type]);
                    await fillPicker(kind.picker, kind.options, kind.choose);
                    document.getElementById(kind.picker).value = owner;
                    refreshRecords();
                },
            });
        } catch (err) { showToast("error", "Couldn’t open the form", err.message); }
    }

    function editDoc(kindName, docId) {
        const kind = DOC_KINDS[kindName];
        const doc = shownDocs.get(`${kindName}:${docId}`);
        if (!doc) return;
        openQuickForm({
            title: `Edit ${DOC_LABELS[doc.doc_type] || "document"}`,
            fields: [
                { name: "doc_number", label: "Document number", value: doc.doc_number },
                { name: "expires_at", label: "Expiry date", type: "date", value: doc.expires_at },
                { name: "notes", label: "Notes", value: doc.notes, maxlength: 500 },
            ],
            onSubmit: async v => {
                // "" clears a value; the server leaves out what is null.
                const body = Object.fromEntries(Object.entries(v).map(([key, value]) => [key, value ?? ""]));
                await apiRequest(`${kind.path}/${docId}`, { method: "PUT", body });
                showToast("success", "Document updated", "");
                refreshRecords();
            },
        });
    }

    const loadVehicleDocs = () => loadDocs("vehicle");
    const loadDriverDocs = () => loadDocs("driver");
    const showAddVehicleDoc = () => showAddDoc("vehicle");
    const showAddDriverDoc = () => showAddDoc("driver");
    const addDocHere = kindName => showAddDoc(kindName, DOC_KINDS[kindName].shownId());
    const addChallanHere = kindName => showAddChallan({ [DOC_KINDS[kindName].owner]: DOC_KINDS[kindName].shownId() });
    const editVehicleDoc = docId => editDoc("vehicle", docId);
    const editDriverDoc = docId => editDoc("driver", docId);

    async function deleteVehicleDoc(docId) {
        if (!await confirm("Delete this document?")) return;
        try {
            await apiRequest(`/admin/vehicle-documents/${docId}`, { method: "DELETE" });
            showToast("success", "Document deleted", "");
            refreshRecords();
        } catch (err) { showToast("error", "Couldn’t delete", err.message); }
    }

    // --- Challans ---
    function challanCard(c) {
        return `<div class="kx-card p-3 border-l-4 ${c.paid ? 'border-emerald-400' : 'border-rose-500'}">
            <div class="flex justify-between items-start gap-3">
                <div class="min-w-0">
                    <span class="text-sm font-semibold">${escapeHtml(c.violation_type)}</span>
                    ${c.challan_number ? `<span class="text-xs text-ink-muted ml-2">#${escapeHtml(c.challan_number)}</span>` : ""}
                    <p class="text-[11px] text-ink-muted">${[c.violation_date, c.bus_number && `Bus ${c.bus_number}`, c.driver_name].filter(Boolean).map(escapeHtml).join(" · ")}</p>
                    ${c.notes ? `<p class="text-[10px] text-ink-muted">${escapeHtml(c.notes)}</p>` : ""}
                </div>
                <div class="text-right shrink-0">
                    <p class="text-sm font-bold ${c.paid ? 'text-emerald-600' : 'text-rose-600'}">${rupees(c.fine_amount)}</p>
                    ${c.paid ? `<span class="text-[10px] text-emerald-600">Paid ${escapeHtml(c.paid_at || "")}</span>` :
                    `<button type="button" onclick="window.KambusAdmin.markChallanPaid(${idArg(c.id)})" class="text-xs py-1 px-2 mt-1 bg-emerald-600 text-white hover:bg-emerald-700 rounded">Mark Paid</button>`}
                </div>
            </div>
        </div>`;
    }

    async function loadChallans() {
        const el = document.getElementById("challansList");
        const paid = document.getElementById("compChallanFilter")?.value || "all";
        try {
            const challans = await apiRequest(`/admin/challans?paid=${paid}`);
            el.innerHTML = challans.map(challanCard).join("") || emptyLine("No challans found.");
        } catch (err) { showLoadError(el, err); }
    }

    async function showAddChallan({ bus_id = "", driver_id = "" } = {}) {
        try {
            const [buses, drivers] = await Promise.all([busOptions(), driverOptions()]);
            openQuickForm({
                title: "Add challan",
                fields: [
                    { name: "violation_type", label: "Violation", required: true, hint: "For example: Overspeeding, Signal jump" },
                    { name: "violation_date", label: "Violation date", type: "date", required: true },
                    { name: "bus_id", label: "Bus", type: "select", options: buses, value: bus_id },
                    { name: "driver_id", label: "Driver", type: "select", options: drivers, value: driver_id },
                    { name: "fine_amount", label: "Fine amount (₹)", type: "number" },
                    { name: "challan_number", label: "Challan number" },
                ],
                onSubmit: async v => {
                    await apiRequest("/admin/challans", {
                        method: "POST",
                        body: {
                            ...v,
                            bus_id: v.bus_id ? Number(v.bus_id) : null,
                            driver_id: v.driver_id ? Number(v.driver_id) : null,
                            fine_amount: v.fine_amount ? Number(v.fine_amount) : null,
                        },
                    });
                    showToast("success", "Challan added", v.violation_type);
                    refreshRecords();
                },
            });
        } catch (err) { showToast("error", "Couldn’t open the form", err.message); }
    }

    async function markChallanPaid(challanId) {
        if (!await confirm("Mark this challan as paid?")) return;
        try {
            await apiRequest(`/admin/challans/${challanId}/pay`, { method: "PUT" });
            showToast("success", "Challan marked as paid", "");
            refreshRecords();
        } catch (err) { showToast("error", "Couldn’t update", err.message); }
    }

    // =========================================================================
    // 9h. A TAPPED NOTIFICATION OPENS ITS SCREEN (notification-center.js)
    // =========================================================================

    const NOTIFICATION_SECTIONS = {
        sos_alert: "sos-alerts", overspeed_alert: "speed-alerts", permanent_stop_request: "permanent-stop-requests",
        emergency_sos: "alerts", detour_alert: "alerts", delay_alert: "alerts", bus_breakdown: "alerts",
    };

    async function openNotification(type, payload) {
        const campusId = Number(payload.campus_id);
        if (campusId && isPlatformSuperAdmin() && campusId !== Number(getSelectedCampusId())) await handleCampusContextChange(campusId);
        const busId = Number(payload.bus_id);
        if (type === "documents_expired" && busId) {
            showSection("buses");
            openBusModal(busId);
        } else if (type === "payment_settings") {
            openPaymentSettings();
        } else if (type === "group_request") {
            showSection(payload.kind === "complaint" ? "complaints" : "messages");
        } else if (Object.hasOwn(NOTIFICATION_SECTIONS, type)) {
            showSection(NOTIFICATION_SECTIONS[type]);
        } else {
            return false;
        }
        return true;
    }
    window.kambusOpenNotification = openNotification;

    // =========================================================================
    // 10. TODAY'S OPERATIONS
    // =========================================================================

    async function loadTodayOperations() {
        const container = document.getElementById("todayOpsContainer");
        if (!container) return;

        try {
            const data = await loadList(container, "/admin/today-operations", null, loadTodayOperations);

            document.getElementById("opsBusesActive").textContent = data.buses_summary.active_now || 0;
            document.getElementById("opsBusesNotStarted").textContent = data.buses_summary.not_started || 0;
            document.getElementById("opsBusesOffline").textContent = data.buses_summary.offline || 0;

            document.getElementById("opsStudentsExpected").textContent = data.students_summary.total_registered || 0;
            document.getElementById("opsStudentsTravelling").textContent = data.students_summary.travelling_today || 0;
            document.getElementById("opsStudentsNotTravelling").textContent = data.students_summary.not_travelling_today || 0;

            document.getElementById("opsTripsActive").textContent = data.trips_summary.active_now || 0;
            document.getElementById("opsTripsCompleted").textContent = data.trips_summary.completed_today || 0;
        } catch (error) {
            console.error("Failed to load today's operations:", error);
        }
    }

    // =========================================================================
    // 11. GLOBAL SEARCH (CLICKABLE RESULTS FIX BUG-007)
    // =========================================================================

    async function executeGlobalSearch() {
        const input = document.getElementById("globalSearchInput");
        const query = input?.value.trim();
        const resultsContainer = document.getElementById("globalSearchResults");
        if (!query || !resultsContainer) return;

        resultsContainer.innerHTML = `<div class="p-4 text-center text-xs text-slate-400">Searching...</div>`;

        try {
            const data = await apiRequest(`/admin/search?q=${encodeURIComponent(query)}`);

            let html = "";

            if (data.buses && data.buses.length > 0) {
                html += `<div class="mb-3"><h5 class="text-[11px] font-black text-slate-400 uppercase">Buses</h5>` +
                    data.buses.map(b => `<div onclick="window.KambusAdmin.openBusModal(${idArg(b.bus_id)})" class="p-2 hover:bg-slate-50 rounded cursor-pointer text-xs font-bold text-slate-900 flex items-center gap-1.5"><svg class="w-3.5 h-3.5 text-ink-muted shrink-0"><use href="icons.svg#icon-bus"/></svg><span>Bus ${escapeHtml(b.bus_number)} (${escapeHtml(b.driver_name || 'No driver')}) &rarr;</span></div>`).join("") + `</div>`;
            }

            if (data.drivers && data.drivers.length > 0) {
                html += `<div class="mb-3"><h5 class="text-[11px] font-black text-slate-400 uppercase">Drivers</h5>` +
                    data.drivers.map(d => `<div onclick="window.KambusAdmin.openDriverModal(${idArg(d.driver_id)})" class="p-2 hover:bg-slate-50 rounded cursor-pointer text-xs font-bold text-slate-900 flex items-center gap-1.5"><svg class="w-3.5 h-3.5 text-ink-muted shrink-0"><use href="icons.svg#icon-user-tie"/></svg><span>${escapeHtml(d.name)} (${escapeHtml(d.driver_code)}) &rarr;</span></div>`).join("") + `</div>`;
            }

            if (data.students && data.students.length > 0) {
                html += `<div class="mb-3"><h5 class="text-[11px] font-black text-slate-400 uppercase">Students</h5>` +
                    data.students.map(s => `<div onclick="window.KambusAdmin.openAssignStudentModal(${idArg(s.student_id)}, ${jsArg(s.name)}, ${idArg(s.bus_id)}, ${idArg(s.stop_id)})" class="p-2 hover:bg-slate-50 rounded cursor-pointer text-xs font-bold text-slate-900 flex items-center gap-1.5"><svg class="w-3.5 h-3.5 text-ink-muted shrink-0"><use href="icons.svg#icon-user-graduate"/></svg><span>${escapeHtml(s.name)} - ${escapeHtml(s.roll_number)} (${escapeHtml(s.bus_number ? 'Bus ' + s.bus_number : 'No bus')}) &rarr;</span></div>`).join("") + `</div>`;
            }

            if (data.routes && data.routes.length > 0) {
                html += `<div class="mb-3"><h5 class="text-[11px] font-black text-slate-400 uppercase">Routes</h5>` +
                    data.routes.map(r => `<div onclick="window.KambusAdmin.previewRouteRoadMap(${idArg(r.route_id)})" class="p-2 hover:bg-slate-50 rounded cursor-pointer text-xs font-bold text-slate-900 flex items-center gap-1.5"><svg class="w-3.5 h-3.5 text-ink-muted shrink-0"><use href="icons.svg#icon-route"/></svg><span>${escapeHtml(r.name)} (${r.stops_count} stops) &rarr;</span></div>`).join("") + `</div>`;
            }

            if (data.stops && data.stops.length > 0) {
                html += `<div class="mb-3"><h5 class="text-[11px] font-black text-slate-400 uppercase">Stops</h5>` +
                    data.stops.map(st => `<div onclick="window.KambusAdmin.showSection('stops')" class="p-2 hover:bg-slate-50 rounded cursor-pointer text-xs font-bold text-slate-900 flex items-center gap-1.5"><svg class="w-3.5 h-3.5 text-ink-muted shrink-0"><use href="icons.svg#icon-map-pin"/></svg><span>${escapeHtml(st.name)} (Route: ${escapeHtml(st.route_name || '-')}) &rarr;</span></div>`).join("") + `</div>`;
            }

            resultsContainer.innerHTML = html || `<div class="p-4 text-center text-xs text-slate-400">No records found matching "${escapeHtml(query)}"</div>`;
        } catch (e) {
            resultsContainer.innerHTML = `<div class="p-4 text-xs text-red-500">${escapeHtml(e.message)}</div>`;
        }
    }

    // =========================================================================
    // 12. ADMIN ACTIVITY LOGS
    // =========================================================================

    // "UPDATE_DRIVER" -> "Updated driver"
    function describeAction(action) {
        const verbs = { add: "Added", create: "Added", update: "Updated", edit: "Updated", delete: "Deleted", remove: "Removed", assign: "Assigned", send: "Sent", reset: "Reset", approve: "Approved", reject: "Rejected", resolve: "Resolved", record: "Recorded", waive: "Waived", pay: "Paid", review: "Reviewed" };
        const words = String(action || "").toLowerCase().split(/[_\s]+/).filter(Boolean);
        if (words.length === 0) return "Change";
        const first = verbs[words[0]] || words[0].charAt(0).toUpperCase() + words[0].slice(1);
        return [first, ...words.slice(1)].join(" ").replace(/\bsos\b/, "SOS");
    }

    // The server writes "12 has started its trip."
    function withBusWord(message) {
        return String(message ?? "").replace(/^(\w*\d\w*) has /, "Bus $1 has ");
    }

    async function loadActivityLogs() {
        const container = document.getElementById("activityLogsList");
        if (!container) return;

        try {
            const data = await loadList(container, "/admin/activity-logs", null, loadActivityLogs);
            const logs = data.logs || [];

            if (logs.length === 0) {
                container.innerHTML = `<div class="p-8 text-center text-xs text-slate-400">No activity logged.</div>`;
                return;
            }

            container.innerHTML = logs.map(l => `
                <div class="p-4 kx-card flex items-center justify-between gap-3 text-xs">
                    <div class="min-w-0">
                        <span class="font-black text-slate-900">${escapeHtml(describeAction(l.action))}</span>
                        <p class="text-slate-600 mt-0.5">${escapeHtml(l.details || "")}</p>
                    </div>
                    <div class="text-right text-[11px] text-slate-400 shrink-0">
                        <span>by ${escapeHtml(l.admin_name)}</span><br>
                        <span>${formatDateTime(l.created_at)}</span>
                    </div>
                </div>
            `).join("");
        } catch (e) {
            console.warn("Activity logs load failed:", e);
        }
    }

    // =========================================================================
    // WEBSOCKET REAL-TIME DISPATCH FOR ADMIN
    // =========================================================================

    const ADMIN_WS_PING_MS = 25000;
    const ADMIN_WS_RETRY_MAX_MS = 30000;
    let adminWsPingTimer = null;
    let adminWsRetryMs = 4000;
    let adminWsHasConnected = false;

    function scheduleAdminWebSocketReconnect() {
        if (adminWsTimer) return;
        adminWsTimer = setTimeout(() => {
            // Clear the handle first, or every later drop thinks a retry is already queued.
            adminWsTimer = null;
            initAdminWebSocket();
        }, adminWsRetryMs);
        adminWsRetryMs = Math.min(adminWsRetryMs * 2, ADMIN_WS_RETRY_MAX_MS);
    }

    function initAdminWebSocket() {
        const token = getToken();
        if (!token) return;

        if (adminSocket && (adminSocket.readyState === WebSocket.OPEN || adminSocket.readyState === WebSocket.CONNECTING)) {
            return;
        }
        if (adminWsTimer) {
            clearTimeout(adminWsTimer);
            adminWsTimer = null;
        }

        try {
            const socket = window.KambusAuth.openNotificationSocket(WS_BASE, token);
            adminSocket = socket;

            socket.onopen = () => {
                adminWsRetryMs = 4000;
                if (adminWsPingTimer) clearInterval(adminWsPingTimer);
                // Keep-alive: idle connections are closed by the hosting proxy.
                adminWsPingTimer = setInterval(() => {
                    if (socket.readyState === WebSocket.OPEN) {
                        try { socket.send("ping"); } catch (e) {}
                    }
                }, ADMIN_WS_PING_MS);
                if (adminWsHasConnected) {
                    // Alerts sent while disconnected were missed: refresh what they would have updated.
                    loadDashboard(true);
                    if (activeSection === "alerts") loadAlerts();
                }
                adminWsHasConnected = true;
            };

            socket.onmessage = event => {
                try {
                    if (event.data === "pong") return;
                    const data = JSON.parse(event.data);
                    attentionAt = 0;  // something happened: count again

                    if (data.type === "entitlements_updated") {
                        loadAdminCampusEntitlements();
                        return;
                    }

                    if (data.type === "bus_breakdown") {
                        showToast("error", data.title || "Bus breakdown reported", data.message);
                        loadDashboard();
                        loadAlerts();
                    } else if (data.type === "emergency_sos") {
                        showToast("error", data.title || "URGENT EMERGENCY SOS", data.message);
                        loadDashboard();
                        loadAlerts();
                    } else if (data.type === "detour_alert") {
                        showToast("warning", data.title || "Route Detour Reported", data.message);
                        loadDashboard();
                        loadAlerts();
                    } else if (data.type === "delay_alert") {
                        showToast("warning", data.title || "Bus delayed", data.message);
                        loadAlerts();
                    } else if (data.type === "group_request") {
                        showToast("info", data.title, data.message);
                        for (const [section, id, kind] of [["messages", "groupRequestsList", "request"], ["complaints", "groupComplaintsList", "complaint"]]) {
                            const list = document.getElementById(id);
                            if (activeSection === section && list && !hasUnsentText(list)) loadGroupRequests(kind);
                        }
                    } else if (data.title || data.message) {
                        showToast("info", data.title || "KAMBUS Update", data.message);
                        loadDashboard();
                    }
                } catch (e) {}
            };

            socket.onclose = () => {
                if (adminSocket === socket) adminSocket = null;
                if (adminWsPingTimer) {
                    clearInterval(adminWsPingTimer);
                    adminWsPingTimer = null;
                }
                scheduleAdminWebSocketReconnect();
            };
        } catch (e) {
            adminSocket = null;
            scheduleAdminWebSocketReconnect();
        }
    }

    // =========================================================================
    // 9. SUPER ADMIN & CAMPUS MANAGEMENT / ADMIN ACCOUNTS
    // =========================================================================

    function setupSuperAdminNav() {
        const navGroup = document.getElementById("superAdminNavGroup");
        if (isSuperAdmin()) {
            if (navGroup) navGroup.classList.remove("hidden");
        } else {
            if (navGroup) navGroup.classList.add("hidden");
        }
        if (isPlatformSuperAdmin()) {
            document.getElementById("enquiriesNavBtn")?.classList.remove("hidden");
            loadEnquiries();  // for the count beside the name
        }
    }

    function updateCampusHeaderDisplay(campusId) {
        const badge = document.getElementById("superAdminActiveCampusBadge");
        const banner = document.getElementById("dashboardCampusContextBanner");

        if (!isPlatformSuperAdmin()) {
            if (badge) badge.classList.add("hidden");
            if (banner) banner.classList.add("hidden");
            return;
        }

        if (!campusId) {
            if (badge) {
                badge.className = "inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-bold bg-navy-900/60 text-slate-300 border border-slate-600/60 shadow-2xs";
                badge.innerHTML = `<span class="w-2 h-2 rounded-full bg-slate-400 animate-pulse"></span>No Campus Selected`;
                badge.classList.remove("hidden");
            }
            if (banner) {
                banner.className = "p-3.5 rounded-xl border border-line bg-surface text-navy text-xs flex items-center justify-between shadow-xs";
                banner.innerHTML = `<span class="text-ink-muted"><strong class="text-navy">Notice:</strong> No campus currently selected. Select a campus from the top navigation to view operational data.</span>`;
                banner.classList.remove("hidden");
            }
            return;
        }

        const campus = (cachedCampuses || []).find(c => c.id === campusId);
        const campusName = campus ? campus.name : `Campus ${campusId}`;
        const isSchool = campus ? (campus.campus_type === 'school' || campus.type === 'school') : false;
        const typeBadge = isSchool ? 'School' : 'College';

        if (badge) {
            badge.className = "inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-bold bg-navy-900 text-white border border-teal-500/40 shadow-2xs";
            badge.innerHTML = `<span class="w-2 h-2 rounded-full bg-teal-400"></span>${escapeHtml(campusName)} &bull; ${typeBadge}`;
            badge.classList.remove("hidden");
        }
        if (banner) {
            banner.className = "p-3.5 rounded-xl border border-teal-500/25 bg-teal-50/40 text-navy text-xs flex items-center justify-between shadow-xs";
            banner.innerHTML = `<span>Active Context: <strong class="text-navy">${escapeHtml(campusName)} (ID: ${escapeHtml(campusId)})</strong> &bull; <span class="font-bold text-teal-700">${typeBadge}</span>. Showing scoped fleet, routes, and ${isSchool ? 'student & parent' : 'student'} data.</span>`;
            banner.classList.remove("hidden");
        }

        const navBtnParents = document.getElementById("navBtnParents");
        if (navBtnParents) {
            if (isSchool || !campusId) {
                navBtnParents.classList.remove("hidden");
            } else {
                navBtnParents.classList.add("hidden");
                if (activeSection === "parents") {
                    showSection("dashboard");
                }
            }
        }
    }

    async function initSuperAdminCampusSelector() {
        if (!isPlatformSuperAdmin()) return;

        const container = document.getElementById("superAdminCampusSelectorContainer");
        const mobileBar = document.getElementById("superAdminMobileCampusBar");
        if (container) {
            container.classList.add("is-active");
        }
        if (mobileBar) {
            mobileBar.classList.add("is-active");
        }

        const savedCampusId = getSelectedCampusId();
        updateCampusHeaderDisplay(savedCampusId);

        try {
            if (!cachedCampuses || cachedCampuses.length === 0) {
                const data = await apiRequest("/super-admin/campuses");
                cachedCampuses = Array.isArray(data) ? data : [];
            }
            updateCampusDropdowns(cachedCampuses);
            refreshCollegeLocation();
        } catch (e) {
            console.warn("Could not load campuses for context switcher:", e);
        }
    }

    async function handleCampusContextChange(newCampusId) {
        if (!isPlatformSuperAdmin()) return;

        const parsedId = newCampusId ? parseInt(newCampusId, 10) : null;
        setSelectedCampusId(parsedId);
        updateCampusHeaderDisplay(parsedId);
        refreshCollegeLocation();

        // Synchronize desktop & mobile dropdowns
        const superAdminSelect = document.getElementById("superAdminCampusSelect");
        if (superAdminSelect && superAdminSelect.value !== String(newCampusId || "")) {
            superAdminSelect.value = newCampusId || "";
        }
        const mobileSelect = document.getElementById("superAdminMobileCampusSelect");
        if (mobileSelect && mobileSelect.value !== String(newCampusId || "")) {
            mobileSelect.value = newCampusId || "";
        }

        // Reset operational caches so no stale data from previous campus lingers
        clearResponseCache();
        clearAttention();
        cachedBuses = [];
        cachedDrivers = [];
        cachedRoutes = [];
        cachedStops = [];
        cachedStudents = [];
        cachedParents = [];

        // Refresh dropdowns if campus is selected
        if (parsedId) {
            loadBusesDropdown();
            loadRoutesDropdown();
            loadStopsDropdown();
        } else {
            document.querySelectorAll(".bus-select-dropdown").forEach(s => { s.innerHTML = `<option value="">Select Campus First</option>`; });
            document.querySelectorAll(".route-select-dropdown").forEach(s => { s.innerHTML = `<option value="">Select Campus First</option>`; });
            document.querySelectorAll(".stop-select-dropdown").forEach(s => { s.innerHTML = `<option value="">Select Campus First</option>`; });
        }

        // Refresh campus entitlements for newly selected campus context
        await loadAdminCampusEntitlements(parsedId);
        schedulePreload();

        // Refresh whichever section is currently active
        switch (activeSection) {
            case "dashboard":
                loadDashboard();
                break;
            case "buses":
                loadBuses();
                break;
            case "routes":
                loadRoutes();
                break;
            case "stops":
                loadStops();
                break;
            case "students":
                loadStudents();
                break;
            case "parents":
                loadParents();
                break;
            default:
                showSection(activeSection);
                break;
        }
    }

    function updateCampusDropdowns(campuses) {
        if (!Array.isArray(campuses)) return;

        const currentSelected = getSelectedCampusId();
        const activeCampusOptions = `<option value="">Select Campus</option>` +
            campuses.filter(c => c.is_active !== false).map(c => {
                const typeLabel = (c.campus_type === 'school' || c.type === 'school') ? 'School' : 'College';
                return `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)} (${typeLabel})</option>`;
            }).join("");

        // Dropdown in Top Header (Super-Admin Campus Context Switcher)
        const superAdminSelect = document.getElementById("superAdminCampusSelect");
        if (superAdminSelect && isPlatformSuperAdmin()) {
            superAdminSelect.innerHTML = activeCampusOptions;
            if (currentSelected && campuses.some(c => c.id === currentSelected && c.is_active !== false)) {
                superAdminSelect.value = String(currentSelected);
            } else {
                superAdminSelect.value = "";
            }
        }

        // Dropdown in Mobile Bar (< lg Context Switcher)
        const mobileSelect = document.getElementById("superAdminMobileCampusSelect");
        if (mobileSelect && isPlatformSuperAdmin()) {
            mobileSelect.innerHTML = activeCampusOptions;
            if (currentSelected && campuses.some(c => c.id === currentSelected && c.is_active !== false)) {
                mobileSelect.value = String(currentSelected);
            } else {
                mobileSelect.value = "";
            }
        }

        if (isPlatformSuperAdmin()) {
            if (currentSelected && campuses.some(c => c.id === currentSelected && c.is_active !== false)) {
                updateCampusHeaderDisplay(currentSelected);
            } else {
                setSelectedCampusId(null);
                updateCampusHeaderDisplay(null);
            }
        }

        // Dropdown in Add Parent Modal (Super-Admin: only School campuses)
        const addParentSelect = document.getElementById("addParentCampusSelect");
        if (addParentSelect) {
            const currentVal = addParentSelect.value || currentSelected;
            const schoolCampuses = campuses.filter(c => c.is_active !== false && (c.campus_type === 'school' || c.type === 'school'));
            addParentSelect.innerHTML = `<option value="">Select School Campus</option>` +
                schoolCampuses.map(c => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)} (School ID: ${escapeHtml(c.id)})</option>`).join("");
            if (currentVal && schoolCampuses.some(c => String(c.id) === String(currentVal))) {
                addParentSelect.value = String(currentVal);
            }
        }

        // Dropdown in Add Admin Modal
        const addAdminSelect = document.getElementById("addAdminCampusSelect");
        if (addAdminSelect) {
            const currentVal = addAdminSelect.value;
            addAdminSelect.innerHTML = campuses.map(c =>
                `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)} (ID: ${escapeHtml(c.id)})${!c.is_active ? ' - Inactive' : ''}</option>`
            ).join("");
            if (currentVal && campuses.some(c => String(c.id) === String(currentVal))) {
                addAdminSelect.value = currentVal;
            }
        }

        // Dropdown in Allot Admin Modal
        const allotSelect = document.getElementById("allotCampusSelect");
        if (allotSelect) {
            const currentVal = allotSelect.value;
            allotSelect.innerHTML = `
                <option value="">Choose Target Campus</option>
                ${campuses.map(c => `
                    <option value="${escapeHtml(c.id)}">${escapeHtml(c.name)} (ID: ${escapeHtml(c.id)})${!c.is_active ? ' - Inactive' : ''}</option>
                `).join("")}
            `;
            if (currentVal && campuses.some(c => String(c.id) === String(currentVal))) {
                allotSelect.value = currentVal;
            }
        }
    }

    async function loadCampuses() {
        const container = document.getElementById("campusesList");
        if (!container) return;

        try {
            const data = await apiRequest("/super-admin/campuses");
            cachedCampuses = Array.isArray(data) ? data : [];
            updateCampusDropdowns(cachedCampuses);
            refreshCollegeLocation();

            if (cachedCampuses.length === 0) {
                container.innerHTML = `<div class="kx-empty-card text-xs text-slate-400">No campuses provisioned yet. Use Create Campus to add one.</div>`;
                return;
            }

            container.innerHTML = `
                <div class="bg-white border border-slate-200/90 rounded overflow-hidden shadow-xs">
                    <div class="overflow-x-auto">
                        <table class="w-full text-left text-xs border-collapse">
                            <thead class="bg-slate-50 border-b border-slate-200/80 text-[11px] font-black text-slate-500 uppercase tracking-wider">
                                <tr>
                                    <th class="p-3.5">Campus</th>
                                    <th class="p-3.5">Code / Slug</th>
                                    <th class="p-3.5">Type & Plan</th>
                                    <th class="p-3.5">Status</th>
                                    <th class="p-3.5">Created</th>
                                    <th class="p-3.5 text-right">Actions</th>
                                </tr>
                            </thead>
                            <tbody class="divide-y divide-slate-100">
                                ${cachedCampuses.map(c => `
                                    <tr class="hover:bg-slate-50/80 transition">
                                        <td class="p-3.5">
                                            <div class="flex items-center gap-2.5">
                                                <div class="w-7 h-7 rounded-lg bg-emerald-50 text-emerald-700 border border-emerald-200 flex items-center justify-center font-black text-xs">
                                                    ${escapeHtml(c.id)}
                                                </div>
                                                <div>
                                                    <span class="font-bold text-slate-900">${escapeHtml(c.name)}</span>
                                                    <p class="text-[10px] text-slate-400 font-mono">ID: ${escapeHtml(c.id)}</p>
                                                </div>
                                            </div>
                                        </td>
                                        <td class="p-3.5">
                                            <span class="font-mono text-[11px] text-slate-600 bg-slate-100 px-2 py-0.5 rounded border border-slate-200">${escapeHtml(c.slug)}</span>
                                        </td>
                                        <td class="p-3.5 space-x-1">
                                            ${(c.campus_type === 'school' || c.type === 'school')
                                                ? '<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-50 text-amber-800 border border-amber-200">School</span>'
                                                : '<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-blue-50 text-blue-800 border border-blue-200">College</span>'
                                            }
                                            <span class="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-purple-50 text-purple-700 border border-purple-200">${escapeHtml(c.plan_tier || 'basic')}</span>
                                        </td>
                                        <td class="p-3.5">
                                            <span class="px-2 py-0.5 rounded-full text-[10px] font-black ${c.is_active ? "bg-ok/10 text-ok" : "bg-danger/10 text-danger"}">${c.is_active ? "ACTIVE" : "INACTIVE"}</span>
                                        </td>
                                        <td class="p-3.5 text-slate-500">${formatDateTime(c.created_at)}</td>
                                        <td class="p-3.5"><div class="flex flex-wrap justify-end gap-1">
                                            <button type="button" onclick="window.KambusAdmin.openEditCampusModal(${Number(c.id)})" class="px-2.5 py-1 bg-slate-100 hover:bg-slate-200 rounded-lg text-[11px] font-bold text-slate-700 transition" title="Edit Campus Settings">Edit</button>
                                            <button type="button" onclick="window.KambusAdmin.openCollegeLocationModal(${Number(c.id)})" class="px-2.5 py-1 rounded-lg text-[11px] font-bold transition ${collegeCoords(c) ? "bg-slate-100 hover:bg-slate-200 text-slate-700" : "bg-amber-50 text-amber-800 border border-amber-200"}" title="Place this campus on the map">${collegeCoords(c) ? "Location" : "Set location"}</button>
                                            ${c.office_phone === undefined ? "" : `<button type="button" onclick="window.KambusAdmin.openOfficePhoneModal(${Number(c.id)})" class="px-2.5 py-1 rounded-lg text-[11px] font-bold transition ${c.office_phone ? "bg-slate-100 hover:bg-slate-200 text-slate-700" : "bg-amber-50 text-amber-800 border border-amber-200"}" title="${escapeHtml(c.office_phone || "No office number yet")}">${c.office_phone ? "Office number" : "Add office number"}</button>`}
                                            <button type="button" onclick="window.KambusAdmin.openAddAdminForCampus(${Number(c.id)})" class="px-2.5 py-1 bg-emerald-50 text-emerald-700 hover:bg-emerald-600 hover:text-white rounded-lg text-[11px] font-bold border border-emerald-200 transition" title="Add Admin for this campus">+ Admin</button>
                                            <button type="button" onclick="window.KambusAdmin.toggleCampusStatus(${Number(c.id)}, ${Boolean(c.is_active)})" class="px-2.5 py-1 bg-slate-100 hover:bg-danger hover:text-white rounded-lg text-[11px] font-bold text-slate-700 transition">${c.is_active ? "Deactivate" : "Activate"}</button>
                                        </div></td>
                                    </tr>
                                `).join("")}
                            </tbody>
                        </table>
                    </div>
                </div>
            `;
        } catch (e) {
            container.innerHTML = `<div class="p-8 text-center text-xs text-red-500">Failed to load campuses: ${escapeHtml(e.message)}</div>`;
        }
    }

    function handleNewCampusTypeChange(type) {
        const help = document.getElementById("newCampusTypeHelp");
        if (!help) return;
        if (type === "school") {
            help.textContent = "School mode: parent-linked tracking, parental travel notifications, driver scan notifications, and admin/parent-managed student profiles. Students do not self-register.";
        } else {
            help.textContent = "College mode: student-driven passes, student self-signup, attendance logs, and individual travel notifications. Parent portal is disabled.";
        }
    }

    function openCreateCampusModal() {
        const modal = document.getElementById("createCampusModal");
        const errDiv = document.getElementById("createCampusError");
        if (errDiv) {
            errDiv.classList.add("hidden");
            errDiv.textContent = "";
        }
        const nameInput = document.getElementById("newCampusName");
        const slugInput = document.getElementById("newCampusSlug");
        const typeSelect = document.getElementById("newCampusType");
        if (nameInput) nameInput.value = "";
        if (slugInput) {
            slugInput.value = "";
            delete slugInput.dataset.manuallyEdited;
        }
        if (typeSelect) {
            typeSelect.value = "college";
            handleNewCampusTypeChange("college");
        }
        modal?.classList.remove("hidden");
    }

    async function submitCreateCampus(event) {
        event.preventDefault();
        const form = event.target;
        const errDiv = document.getElementById("createCampusError");
        const submitBtn = document.getElementById("btnSubmitCreateCampus");
        if (errDiv) {
            errDiv.classList.add("hidden");
            errDiv.textContent = "";
        }

        const name = form.elements.name.value.trim();
        const slug = form.elements.slug.value.trim().toLowerCase();
        const campus_type = form.elements.campus_type.value;
        const plan_tier = form.elements.plan_tier.value;

        if (!name || !slug) {
            if (errDiv) {
                errDiv.textContent = "Please fill in all required fields.";
                errDiv.classList.remove("hidden");
            }
            return;
        }

        try {
            if (submitBtn) {
                submitBtn.disabled = true;
                submitBtn.textContent = "Creating...";
            }

            const created = await apiRequest("/super-admin/campuses", {
                method: "POST",
                body: {
                    name,
                    slug,
                    campus_type,
                    type: campus_type,
                    plan_tier
                }
            });

            showToast("success", "Campus Created", `Campus "${created.name}" (ID ${created.campus_id || created.id}) provisioned successfully.`);
            document.getElementById("createCampusModal")?.classList.add("hidden");
            form.reset();
            await loadCampuses();
        } catch (e) {
            if (errDiv) {
                errDiv.textContent = e.message || "Failed to create campus.";
                errDiv.classList.remove("hidden");
            }
            showToast("error", "Campus Creation Failed", e.message);
        } finally {
            if (submitBtn) {
                submitBtn.disabled = false;
                submitBtn.textContent = "Create Campus";
            }
        }
    }

    function openEditCampusModal(campusId) {
        const campus = cachedCampuses.find(c => c.id === campusId);
        if (!campus) return;

        const errDiv = document.getElementById("editCampusError");
        if (errDiv) {
            errDiv.classList.add("hidden");
            errDiv.textContent = "";
        }

        document.getElementById("editCampusId").value = campus.id;
        document.getElementById("editCampusSlug").textContent = `Code: ${campus.slug} (ID: ${campus.id})`;
        document.getElementById("editCampusName").value = campus.name || "";
        document.getElementById("editCampusPlanTier").value = (campus.plan_tier || "basic").toLowerCase();
        document.getElementById("editCampusType").value = (campus.campus_type || campus.type || "college").toLowerCase();
        document.getElementById("editCampusLogo").value = campus.logo_url || "";

        document.getElementById("editCampusModal")?.classList.remove("hidden");
    }

    async function submitEditCampus(event) {
        event.preventDefault();
        const form = event.target;
        const campusId = form.campus_id.value;
        const name = form.name.value.trim();
        const plan_tier = form.plan_tier.value;
        const campus_type = form.campus_type.value;
        const logo_url = form.logo_url.value.trim() || null;
        const errDiv = document.getElementById("editCampusError");
        const submitBtn = document.getElementById("btnSubmitEditCampus");

        if (!name) {
            if (errDiv) {
                errDiv.textContent = "Campus name cannot be empty.";
                errDiv.classList.remove("hidden");
            }
            return;
        }

        try {
            if (submitBtn) {
                submitBtn.disabled = true;
                submitBtn.textContent = "Saving...";
            }
            if (errDiv) errDiv.classList.add("hidden");

            await apiRequest(`/super-admin/campuses/${campusId}`, {
                method: "PATCH",
                body: {
                    name,
                    plan_tier,
                    campus_type,
                    type: campus_type,
                    logo_url
                }
            });

            showToast("success", "Campus Updated", `Campus "${name}" properties updated successfully.`);
            document.getElementById("editCampusModal")?.classList.add("hidden");
            await loadCampuses();
            if (getSelectedCampusId() === parseInt(campusId, 10)) {
                await loadAdminCampusEntitlements(parseInt(campusId, 10));
            }
        } catch (e) {
            if (errDiv) {
                errDiv.textContent = e.message || "Failed to update campus.";
                errDiv.classList.remove("hidden");
            }
            showToast("error", "Update Failed", e.message);
        } finally {
            if (submitBtn) {
                submitBtn.disabled = false;
                submitBtn.textContent = "Save Changes";
            }
        }
    }

    async function toggleCampusStatus(campusId, isCurrentlyActive) {
        const target = cachedCampuses.find(c => c.id === campusId);
        const name = target ? target.name : `Campus ${campusId}`;
        const action = isCurrentlyActive ? "deactivate" : "activate";
        const question = isCurrentlyActive
            ? `Deactivate ${name}? Users belonging to this campus will not be able to access the system.`
            : `Activate ${name}?`;
        const confirmed = await confirm(question);
        if (!confirmed) return;

        try {
            await apiRequest(`/super-admin/campuses/${campusId}/${action}`, {
                method: "POST"
            });
            showToast("success", isCurrentlyActive ? "Campus Deactivated" : "Campus Activated", `${name} is now ${isCurrentlyActive ? "inactive" : "active"}.`);
            await loadCampuses();
        } catch (e) {
            showToast("error", "Update Failed", e.message);
        }
    }

    function openAddAdminForCampus(campusId) {
        openAddAdminModal();
        const sel = document.getElementById("addAdminCampusSelect");
        if (sel) {
            sel.value = String(campusId);
        }
    }

    async function loadAdmins() {
        const container = document.getElementById("adminsList");
        if (!container) return;

        try {
            if (cachedCampuses.length === 0) {
                try {
                    const cData = await apiRequest("/super-admin/campuses");
                    cachedCampuses = Array.isArray(cData) ? cData : [];
                    updateCampusDropdowns(cachedCampuses);
                } catch (_) {}
            }

            const data = await loadList(container, "/admin/admins", null, loadAdmins);
            cachedAdmins = Array.isArray(data) ? data : [];

            if (cachedAdmins.length === 0) {
                container.innerHTML = `<div class="kx-empty-card text-xs text-slate-400">No admins yet. Use Add Admin to create one.</div>`;
                return;
            }

            container.innerHTML = `
                <div class="bg-white border border-slate-200/90 rounded overflow-hidden shadow-xs">
                    <div class="overflow-x-auto">
                        <table class="w-full text-left text-xs border-collapse">
                            <thead class="bg-slate-50 border-b border-slate-200/80 text-[11px] font-black text-slate-500 uppercase tracking-wider">
                                <tr>
                                    <th class="p-3.5">Admin</th>
                                    <th class="p-3.5">Campus</th>
                                    <th class="p-3.5">Admin ID (for sign-in)</th>
                                    <th class="p-3.5">Status</th>
                                    <th class="p-3.5">Created</th>
                                    <th class="p-3.5 text-right">Actions</th>
                                </tr>
                            </thead>
                            <tbody class="divide-y divide-slate-100">
                                ${cachedAdmins.map(a => {
                                    const campusObj = cachedCampuses.find(c => c.id === a.campus_id);
                                    const campusLabel = campusObj ? campusObj.name : `Campus ${a.campus_id || '1'}`;
                                    return `
                                    <tr class="hover:bg-slate-50/80 transition">
                                        <td class="p-3.5">
                                             <span class="font-bold text-slate-900">${escapeHtml(a.name)}</span>
                                             <p class="text-[11px] text-slate-400 font-mono">${escapeHtml(a.phone)}</p>
                                             ${a.email ? `<p class="text-[11px] text-slate-400">${escapeHtml(a.email)}</p>` : ""}
                                        </td>
                                        <td class="p-3.5">
                                            <span class="px-2 py-0.5 rounded text-[10px] font-bold bg-slate-100 text-slate-700 border border-slate-200" title="Campus ID: ${escapeHtml(a.campus_id || '1')}">${escapeHtml(campusLabel)}</span>
                                        </td>
                                        <td class="p-3.5 font-mono font-bold text-brand">${escapeHtml(a.admin_id)}</td>
                                        <td class="p-3.5">
                                            <span class="px-2 py-0.5 rounded-full text-[10px] font-black ${a.status === "active" ? "bg-ok/10 text-ok" : "bg-danger/10 text-danger"}">${a.status === "active" ? "ACTIVE" : "DISABLED"}</span>
                                        </td>
                                        <td class="p-3.5 text-slate-500">${formatDateTime(a.created_at)}</td>
                                        <td class="p-3.5 text-right space-x-1">
                                            <button type="button" onclick="window.KambusAdmin.openEditAdminModal(${Number(a.admin_id)})" class="px-2.5 py-1 bg-slate-100 hover:bg-slate-200 rounded-lg text-[11px] font-bold text-slate-700 transition">Edit</button>
                                            <button type="button" onclick="window.KambusAdmin.openAllotAdminModal(${Number(a.admin_id)})" class="px-2.5 py-1 bg-blue-50 text-blue-700 hover:bg-blue-600 hover:text-white rounded-lg text-[11px] font-bold border border-blue-200 transition" title="Allot or reassign to a campus">Allot Campus</button>
                                            <button type="button" onclick="window.KambusAdmin.openResetAdminPasswordModal(${Number(a.admin_id)})" class="px-2.5 py-1 bg-slate-100 hover:bg-brand hover:text-white rounded-lg text-[11px] font-bold text-slate-700 transition">Reset password</button>
                                            <button type="button" onclick="window.KambusAdmin.toggleAdminStatus(${Number(a.admin_id)})" class="px-2.5 py-1 bg-slate-100 hover:bg-danger hover:text-white rounded-lg text-[11px] font-bold text-slate-700 transition">${a.status === "active" ? "Disable" : "Enable"}</button>
                                        </td>
                                    </tr>
                                    `;
                                }).join("")}
                            </tbody>
                        </table>
                    </div>
                </div>
            `;
        } catch (e) {
            container.innerHTML = `<div class="p-8 text-center text-xs text-red-500">Failed to load admins: ${escapeHtml(e.message)}</div>`;
        }
    }

    function openAddAdminModal() {
        if (cachedCampuses.length > 0) {
            updateCampusDropdowns(cachedCampuses);
        }
        document.getElementById("addAdminModal")?.classList.remove("hidden");
    }

    async function submitAddAdmin(event) {
        event.preventDefault();
        const form = event.target;
        const name = form.elements.name.value.trim();
        const phone = form.elements.phone.value.trim();
        const password = form.elements.password.value;
        const campusIdVal = form.elements.campus_id ? form.elements.campus_id.value : null;
        const campus_id = campusIdVal ? parseInt(campusIdVal, 10) : 1;

        try {
            const created = await apiRequest("/admin/create", {
                method: "POST",
                body: { name, phone, password, campus_id }
            });
            showToast("success", "Admin Created", `${created.name} can sign in on the Admin tab with Admin ID ${created.admin_id} (Campus ${created.campus_id}).`);
            document.getElementById("addAdminModal")?.classList.add("hidden");
            form.reset();
            loadAdmins();
        } catch (e) {
            showToast("error", "Failed to Add Admin", e.message);
        }
    }

    async function openAllotAdminModal(adminId) {
        const admin = cachedAdmins.find(a => a.admin_id === adminId);
        if (!admin) return;

        const modal = document.getElementById("allotAdminCampusModal");
        const errDiv = document.getElementById("allotAdminError");
        if (errDiv) {
            errDiv.classList.add("hidden");
            errDiv.textContent = "";
        }

        document.getElementById("allotTargetAdminId").value = admin.admin_id;
        document.getElementById("allotAdminNameDisplay").textContent = admin.name;
        document.getElementById("allotAdminPhoneDisplay").textContent = `Phone: ${admin.phone || '-'}`;

        const currentCampus = cachedCampuses.find(c => c.id === admin.campus_id);
        const currentCampusText = currentCampus ? `${currentCampus.name} (ID: ${currentCampus.id})` : `Campus ID ${admin.campus_id || '1'}`;
        document.getElementById("allotAdminCurrentCampusDisplay").textContent = `Current: ${currentCampusText}`;

        if (cachedCampuses.length === 0) {
            try {
                const camps = await apiRequest("/super-admin/campuses");
                cachedCampuses = Array.isArray(camps) ? camps : [];
                updateCampusDropdowns(cachedCampuses);
            } catch (e) {
                console.warn("Could not load campuses for allotment modal:", e);
            }
        } else {
            updateCampusDropdowns(cachedCampuses);
        }

        const sel = document.getElementById("allotCampusSelect");
        if (sel && admin.campus_id) {
            sel.value = String(admin.campus_id);
        }

        modal?.classList.remove("hidden");
    }

    async function submitAllotAdminCampus(event) {
        event.preventDefault();
        const errDiv = document.getElementById("allotAdminError");
        const submitBtn = document.getElementById("btnSubmitAllotAdmin");
        if (errDiv) {
            errDiv.classList.add("hidden");
            errDiv.textContent = "";
        }

        const adminId = document.getElementById("allotTargetAdminId")?.value;
        const campusIdVal = document.getElementById("allotCampusSelect")?.value;

        if (!adminId || !campusIdVal) {
            if (errDiv) {
                errDiv.textContent = "Please select a target campus.";
                errDiv.classList.remove("hidden");
            }
            return;
        }

        const campus_id = parseInt(campusIdVal, 10);
        try {
            if (submitBtn) {
                submitBtn.disabled = true;
                submitBtn.textContent = "Allotting...";
            }

            const res = await apiRequest(`/super-admin/admins/${adminId}/allot-campus`, {
                method: "POST",
                body: { campus_id }
            });

            showToast("success", "Admin Allotted", res.message || `Admin successfully allotted to campus ${campus_id}.`);
            document.getElementById("allotAdminCampusModal")?.classList.add("hidden");
            await loadAdmins();
        } catch (e) {
            if (errDiv) {
                errDiv.textContent = e.message || "Failed to allot admin.";
                errDiv.classList.remove("hidden");
            }
            showToast("error", "Allotment Failed", e.message);
        } finally {
            if (submitBtn) {
                submitBtn.disabled = false;
                submitBtn.textContent = "Save Allotment";
            }
        }
    }

    async function toggleAdminStatus(adminId) {
        const admin = cachedAdmins.find(a => a.admin_id === adminId);
        if (!admin) return;
        const disabling = admin.status === "active";
        const question = disabling
            ? `Disable ${admin.name}? They will not be able to sign in. An admin who is signed in now keeps access for up to an hour.`
            : `Enable ${admin.name}? They will be able to sign in again.`;
        const confirmed = await confirm(question);
        if (!confirmed) return;

        try {
            await apiRequest(`/admin/admins/${adminId}/${disabling ? "disable" : "enable"}`, { method: "POST" });
            showToast("success", disabling ? "Admin Disabled" : "Admin Enabled", `${admin.name} is now ${disabling ? "disabled" : "active"}.`);
            loadAdmins();
        } catch (e) {
            showToast("error", "Update Failed", e.message);
        }
    }

    function openResetAdminPasswordModal(adminId) {
        const admin = cachedAdmins.find(a => a.admin_id === adminId);
        if (!admin) return;
        document.getElementById("resetAdminId").value = admin.admin_id;
        document.getElementById("resetAdminName").textContent = `Admin: ${admin.name} (ID ${admin.admin_id})`;
        const passwordInput = document.querySelector("#resetAdminPasswordModal input[name='password']");
        if (passwordInput) passwordInput.value = "";
        document.getElementById("resetAdminPasswordModal")?.classList.remove("hidden");
    }

    async function submitResetAdminPassword(event) {
        event.preventDefault();
        const form = event.target;
        const adminId = form.elements.admin_id.value;
        const password = form.elements.password.value;

        try {
            await apiRequest(`/admin/admins/${adminId}/reset-password`, {
                method: "POST",
                body: { password }
            });
            showToast("success", "Password Reset", "The admin can sign in with the new password.");
            document.getElementById("resetAdminPasswordModal")?.classList.add("hidden");
            form.reset();
        } catch (e) {
            showToast("error", "Reset Failed", e.message);
        }
    }

    let adminBeingEdited = null;

    function openEditAdminModal(adminId) {
        const admin = cachedAdmins.find(a => a.admin_id === adminId);
        if (!admin) return;
        adminBeingEdited = admin;
        document.getElementById("editAdminName").value = admin.name || "";
        document.getElementById("editAdminPhone").value = admin.phone || "";
        document.getElementById("editAdminEmail").value = admin.email || "";
        showFormError("editAdminError", "");
        document.getElementById("editAdminModal").classList.remove("hidden");
    }

    async function submitEditAdmin(event) {
        event.preventDefault();
        const admin = adminBeingEdited;
        if (!admin) return;
        const button = document.getElementById("btnSaveEditAdmin");
        button.disabled = true;
        showFormError("editAdminError", "");
        try {
            const saved = await apiRequest(`/admin/admins/${admin.admin_id}`, {
                method: "PATCH",
                body: {
                    name: document.getElementById("editAdminName").value.trim(),
                    phone: document.getElementById("editAdminPhone").value.trim(),
                    email: document.getElementById("editAdminEmail").value.trim()
                }
            });
            if (!saved) return;  // signed out meanwhile
            document.getElementById("editAdminModal").classList.add("hidden");
            showToast("success", "Admin saved", saved.changed.length ? `Changed: ${saved.changed.join(", ")}.` : "Nothing was changed.");
            loadAdmins();
        } catch (error) {
            showFormError("editAdminError", error.message);
        } finally {
            button.disabled = false;
        }
    }

    // =========================================================================
    // MY ACCOUNT: whoever is signed in
    // =========================================================================

    let myAccount = null;

    function showFormError(id, text) {
        const box = document.getElementById(id);
        box.textContent = text || "";
        box.classList.toggle("hidden", !text);
    }

    function showMyAccount(account) {
        myAccount = account;
        const initials = account.name.trim().split(/\s+/).map(word => Array.from(word)[0]).slice(0, 2).join("").toUpperCase();
        const role = account.role === "super_admin" ? "KAMBUS team" : account.campus_name || "Admin";
        document.querySelectorAll("[data-my-name]").forEach(el => { el.textContent = account.name; });
        document.querySelectorAll("[data-my-initials]").forEach(el => { el.textContent = initials; });
        document.querySelectorAll("[data-my-role]").forEach(el => { el.textContent = role; });
        const dateLine = document.getElementById("dashboardDate");
        const today = new Date().toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long" });
        if (dateLine) dateLine.textContent = `Hello, ${account.name} \u00b7 ${today}`;
    }

    async function loadMyAccount() {
        const account = await apiRequest("/admin/profile");
        if (account?.name) showMyAccount(account);
        return account;
    }

    async function loadAccount() {
        const failed = document.getElementById("accountLoadError");
        failed.classList.add("hidden");
        ["accountForm", "passwordForm"].forEach(id => document.getElementById(id).reset());
        ["accountError", "passwordError"].forEach(id => showFormError(id, ""));
        const shown = myAccount;
        if (shown) fillMyDetails();
        try {
            if (await loadMyAccount()) fillMyDetails(shown);
        } catch (_) {
            failed.classList.remove("hidden");
        }
    }

    /** What was typed while the details were still loading stays: only a field that shows the older value is filled. */
    function fillMyDetails(shown) {
        for (const [id, key] of [["accountName", "name"], ["accountPhone", "phone"], ["accountEmail", "email"]]) {
            const field = document.getElementById(id);
            if (field.value === (shown?.[key] || "")) field.value = myAccount[key] || "";
        }
        document.getElementById("accountAdminId").textContent = myAccount.admin_id;
    }

    /** The sign-in page fills in what was typed last time; an old name or number no longer works there. */
    function rememberNewSignIn(before, after) {
        const saved = localStorage.getItem("kambus_saved_identifier");
        if (!saved) return;
        const same = value => value && String(value).toLowerCase() === saved.trim().toLowerCase();
        const field = ["name", "phone", "email"].find(key => same(before[key]));
        if (field && !same(after[field])) localStorage.setItem("kambus_saved_identifier", after[field] || after.phone);
    }

    async function saveMyDetails(event) {
        event.preventDefault();
        if (!myAccount) {
            showFormError("accountError", "Your details are not loaded yet. Please wait a moment and try again.");
            return;
        }
        const before = myAccount;
        const button = document.getElementById("btnSaveAccount");
        button.disabled = true;
        showFormError("accountError", "");
        try {
            const saved = await apiRequest("/admin/profile", {
                method: "PATCH",
                body: {
                    name: document.getElementById("accountName").value.trim(),
                    phone: document.getElementById("accountPhone").value.trim(),
                    email: document.getElementById("accountEmail").value.trim(),
                    current_password: document.getElementById("accountPassword").value
                }
            });
            if (!saved) return;  // signed out meanwhile
            showMyAccount(saved);
            document.getElementById("accountForm").reset();
            fillMyDetails();
            rememberNewSignIn(before, saved);
            if (saved.changed.length) showToast("success", "Details saved", `Changed: ${saved.changed.join(", ")}. Next time, sign in with the new one.`);
            else showToast("info", "Nothing to save", "Your details are the same as before.");
        } catch (error) {
            showFormError("accountError", error.message);
        } finally {
            button.disabled = false;
        }
    }

    async function changeMyPassword(event) {
        event.preventDefault();
        const next = document.getElementById("passwordNew").value;
        if (next !== document.getElementById("passwordAgain").value) {
            showFormError("passwordError", "The two new passwords are not the same.");
            return;
        }
        const button = document.getElementById("btnChangePassword");
        button.disabled = true;
        showFormError("passwordError", "");
        try {
            const saved = await apiRequest("/admin/profile", {
                method: "PATCH",
                body: { password: next, current_password: document.getElementById("passwordNow").value }
            });
            if (!saved) return;  // signed out meanwhile: nothing was changed
            showToast("success", "Password changed", "Sign in with your new password.");
            setTimeout(leaveToSignIn, 1500);
        } catch (error) {
            showFormError("passwordError", error.message);
            button.disabled = false;
        }
    }

    // =========================================================================
    // ACTIVE SESSIONS & FORCE LOGOUT
    // =========================================================================

    let _allSessionsData = [];
    let _activeSessionRoleFilter = "all";
    let _sessionSearchQuery = "";

    async function loadSessions() {
        const container = document.getElementById("sessionsListContainer");
        if (!container) return;

        try {
            const sessions = await loadList(container, "/admin/sessions", `<div class="p-8 text-center text-xs text-ink-muted">Loading active sessions...</div>`, loadSessions);
            _allSessionsData = Array.isArray(sessions) ? sessions : [];
            updateSessionCounts();
            renderSessionsList();
        } catch (e) {
            container.innerHTML = `<div class="p-4 text-xs text-red-500">${escapeHtml(e.message)}</div>`;
        }
    }

    function updateSessionCounts() {
        const total = _allSessionsData.length;
        const students = _allSessionsData.filter(s => s.role === "student").length;
        const drivers = _allSessionsData.filter(s => s.role === "driver").length;
        const admins = _allSessionsData.filter(s => s.role === "admin" || s.role === "super_admin").length;
        const parents = _allSessionsData.filter(s => s.role === "parent").length;

        const elAll = document.getElementById("sessionsCountAll");
        const elStu = document.getElementById("sessionsCountStudent");
        const elDrv = document.getElementById("sessionsCountDriver");
        const elAdm = document.getElementById("sessionsCountAdmin");
        const elPar = document.getElementById("sessionsCountParent");

        if (elAll) elAll.textContent = total;
        if (elStu) elStu.textContent = students;
        if (elDrv) elDrv.textContent = drivers;
        if (elAdm) elAdm.textContent = admins;
        if (elPar) elPar.textContent = parents;
    }

    function filterSessionsByRole(role) {
        _activeSessionRoleFilter = role;
        const tabs = document.querySelectorAll("#sessionsRoleFilterTabs .session-tab-btn");
        tabs.forEach(btn => {
            const tabRole = btn.getAttribute("data-role-filter");
            if (tabRole === role) {
                btn.className = "session-tab-btn active px-3 py-1.5 text-xs font-semibold rounded-full bg-navy text-white transition flex items-center gap-1.5";
                const countSpan = btn.querySelector("span:last-child");
                if (countSpan) countSpan.className = "px-1.5 py-0.2 rounded-full text-[10px] bg-white/20 text-white";
            } else {
                btn.className = "session-tab-btn px-3 py-1.5 text-xs font-semibold rounded-full bg-slate-100 hover:bg-slate-200 text-slate-700 transition flex items-center gap-1.5";
                const countSpan = btn.querySelector("span:last-child");
                if (countSpan) countSpan.className = "px-1.5 py-0.2 rounded-full text-[10px] bg-slate-200 text-slate-700";
            }
        });
        renderSessionsList();
    }

    function filterSessionsSearch(query) {
        _sessionSearchQuery = (query || "").trim().toLowerCase();
        renderSessionsList();
    }

    function renderSessionsList() {
        const container = document.getElementById("sessionsListContainer");
        if (!container) return;

        let filtered = _allSessionsData;

        // Role filter
        if (_activeSessionRoleFilter === "student") {
            filtered = filtered.filter(s => s.role === "student");
        } else if (_activeSessionRoleFilter === "driver") {
            filtered = filtered.filter(s => s.role === "driver");
        } else if (_activeSessionRoleFilter === "admin") {
            filtered = filtered.filter(s => s.role === "admin" || s.role === "super_admin");
        } else if (_activeSessionRoleFilter === "parent") {
            filtered = filtered.filter(s => s.role === "parent");
        }

        // Text search filter
        if (_sessionSearchQuery) {
            filtered = filtered.filter(s => {
                const searchCorpus = [
                    s.name || "",
                    String(s.user_id || ""),
                    s.role || "",
                    s.roll_number || "",
                    s.driver_code || "",
                    s.department || "",
                    s.bus_number || "",
                    s.phone || "",
                    s.login_id || "",
                    s.campus_name || "",
                    s.session_id || ""
                ].join(" ").toLowerCase();
                return searchCorpus.includes(_sessionSearchQuery);
            });
        }

        if (filtered.length === 0) {
            container.innerHTML = `<div class="kx-empty-card text-xs text-slate-400">No active sessions matching criteria.</div>`;
            return;
        }

        container.innerHTML = `
            <div class="bg-white border border-slate-200/90 rounded overflow-hidden shadow-xs">
                <div class="overflow-x-auto">
                    <table class="w-full text-left text-xs border-collapse">
                        <thead class="bg-slate-50 border-b border-slate-200/80 text-[11px] font-black text-slate-500 uppercase tracking-wider">
                            <tr>
                                <th class="p-3.5">User</th>
                                <th class="p-3.5">Role</th>
                                <th class="p-3.5">Campus / Bus</th>
                                <th class="p-3.5">Status</th>
                                <th class="p-3.5">Session ID</th>
                                <th class="p-3.5">Last Login</th>
                                <th class="p-3.5 text-right">Actions</th>
                            </tr>
                        </thead>
                        <tbody class="divide-y divide-slate-100">
                            ${filtered.map(s => {
                                let roleBadge = "";
                                let detailsSubtext = "";

                                if (s.role === "driver") {
                                    roleBadge = `<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-50 text-amber-800 border border-amber-200">Driver</span>`;
                                    detailsSubtext = `Code: ${escapeHtml(s.driver_code || "-")}${s.bus_number ? ` • Bus: ${escapeHtml(s.bus_number)}` : ""}`;
                                } else if (s.role === "student") {
                                    roleBadge = `<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-50 text-emerald-800 border border-emerald-200">Student</span>`;
                                    detailsSubtext = `Roll: ${escapeHtml(s.roll_number || "-")}${s.department ? ` • ${escapeHtml(s.department)}` : ""}`;
                                } else if (s.role === "parent") {
                                    roleBadge = `<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-indigo-50 text-indigo-800 border border-indigo-200">Parent</span>`;
                                    detailsSubtext = `Phone: ${escapeHtml(s.phone || "-")}${s.login_id ? ` • ID: ${escapeHtml(s.login_id)}` : ""}`;
                                } else if (s.role === "super_admin") {
                                    roleBadge = `<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-purple-50 text-purple-800 border border-purple-200">Super Admin</span>`;
                                    detailsSubtext = `Platform Operations`;
                                } else {
                                    roleBadge = `<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-blue-50 text-blue-800 border border-blue-200">Campus Admin</span>`;
                                    detailsSubtext = `Admin ID: ${escapeHtml(String(s.user_id))}`;
                                }

                                const campusLabel = s.campus_name || (s.campus_id ? `Campus ${s.campus_id}` : 'Platform');
                                const formattedTime = s.last_login_at ? parseServerTime(s.last_login_at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : 'Recent';
                                const sessionDisplay = s.session_id ? (s.session_id.substring(0, 8) + '...') : '-';

                                const liveBadge = s.is_online
                                    ? `<span class="inline-flex items-center gap-1.5 text-[11px] font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full" title="Active WebSocket Connection">
                                         <span class="w-2 h-2 rounded-full bg-emerald-500 animate-pulse"></span>
                                         <span>Online</span>
                                       </span>`
                                    : `<span class="inline-flex items-center gap-1.5 text-[11px] text-slate-500 bg-slate-100 border border-slate-200 px-2 py-0.5 rounded-full" title="No Active WebSocket Connected">
                                         <span class="w-2 h-2 rounded-full bg-slate-400"></span>
                                         <span>Offline</span>
                                       </span>`;

                                return `
                                <tr class="hover:bg-slate-50/80 transition" id="session-row-${escapeHtml(String(s.user_id))}">
                                    <td class="p-3.5">
                                        <div class="font-bold text-slate-900">${escapeHtml(s.name)}</div>
                                        <div class="text-[11px] text-slate-500 font-mono mt-0.5">${detailsSubtext}</div>
                                    </td>
                                    <td class="p-3.5">${roleBadge}</td>
                                    <td class="p-3.5">
                                        <div class="flex items-center gap-1.5 flex-wrap">
                                            <span class="px-2 py-0.5 rounded text-[10px] font-bold bg-slate-100 text-slate-700 border border-slate-200">${escapeHtml(campusLabel)}</span>
                                            ${s.bus_number ? `<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-teal-50 text-teal-800 border border-teal-200">Bus ${escapeHtml(s.bus_number)}</span>` : ""}
                                        </div>
                                    </td>
                                    <td class="p-3.5">${liveBadge}</td>
                                    <td class="p-3.5 font-mono text-[11px] text-slate-600" title="${escapeHtml(s.session_id || '')}">
                                        <code>${escapeHtml(sessionDisplay)}</code>
                                    </td>
                                    <td class="p-3.5 text-slate-600">${escapeHtml(formattedTime)}</td>
                                    <td class="p-3.5 text-right">
                                        <button type="button" onclick="window.KambusAdmin.forceLogoutSession('${escapeHtml(s.role)}', ${Number(s.user_id)})"
                                            class="px-2.5 py-1 bg-red-50 hover:bg-red-100 text-red-700 font-semibold text-[11px] rounded border border-red-200 transition flex items-center gap-1 ml-auto">
                                            <svg class="w-3.5 h-3.5" aria-hidden="true"><use href="icons.svg#icon-logout"/></svg>
                                            <span>Sign out</span>
                                        </button>
                                    </td>
                                </tr>
                                `;
                            }).join("")}
                        </tbody>
                    </table>
                </div>
            </div>
        `;
    }

    async function forceLogoutSession(role, userId) {
        const message = "Are you sure you want to force log out this user? Their active session will be invalidated immediately.";
        const confirmed = (typeof KambusNotify !== "undefined" && typeof KambusNotify.confirm === "function")
            ? await KambusNotify.confirm({
                title: "Force Log Out",
                message,
                confirmText: "Confirm",
                cancelText: "Cancel",
                danger: true
            })
            : await confirm(message);
        if (!confirmed) {
            return;
        }

        try {
            await apiRequest(`/admin/sessions/${encodeURIComponent(role)}/${encodeURIComponent(userId)}/force-logout`, {
                method: "POST"
            });
            showToast("success", "Session Terminated", `Successfully forced logout for ${role}.`);
            await loadSessions();
        } catch (e) {
            showToast("error", "Logout Failed", e.message);
        }
    }

    // =========================================================================
    // INITIALIZATION ON DOM READY
    // =========================================================================

    document.addEventListener("DOMContentLoaded", () => {
        if (!checkAuth()) return;

        setupSuperAdminNav();
        // Features decide which sections exist, so preload right after them.
        loadAdminCampusEntitlements().finally(() => schedulePreload(150));
        initSuperAdminCampusSelector();
        initAdminWebSocket();
        loadMyAccount().catch(() => {});  // offline: the page works without the name
        showSection("dashboard");

        // Live Entitlements auto-refresh on foreground / interval (mitigation for tier upgrades)
        document.addEventListener("visibilitychange", () => {
            if (document.visibilityState === "visible") {
                loadAdminCampusEntitlements();
                // Reconnect at once instead of waiting out the retry delay.
                if (!adminSocket) initAdminWebSocket();
            }
        });
        window.addEventListener("focus", () => {
            loadAdminCampusEntitlements();
        });
        setInterval(() => {
            loadAdminCampusEntitlements();
        }, 60000);

        // Preload super admin campuses & wire slug listener
        if (isSuperAdmin()) {
            loadCampuses();
        } else {
            apiRequest("/admin/campuses").then(campuses => {
                if (Array.isArray(campuses)) {
                    cachedCampuses = campuses;
                    refreshCollegeLocation();
                    const payload = getJwtPayload();
                    const adminCampusId = payload ? payload.campus_id : 1;
                    const myCampus = campuses.find(c => c.id === adminCampusId);
                    const isSchool = myCampus ? (myCampus.campus_type === 'school' || myCampus.type === 'school') : false;
                    const navBtnParents = document.getElementById("navBtnParents");
                    if (navBtnParents) {
                        if (isSchool) {
                            navBtnParents.classList.remove("hidden");
                        } else {
                            navBtnParents.classList.add("hidden");
                        }
                    }
                }
            }).catch(() => {});
        }

        const campusNameInput = document.getElementById("newCampusName");
        const campusSlugInput = document.getElementById("newCampusSlug");
        if (campusNameInput && campusSlugInput) {
            campusNameInput.addEventListener("input", (e) => {
                if (!campusSlugInput.dataset.manuallyEdited) {
                    campusSlugInput.value = e.target.value.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
                }
            });
            campusSlugInput.addEventListener("input", () => {
                campusSlugInput.dataset.manuallyEdited = "true";
            });
        }

        // Initial pre-load of dropdowns in background
        loadBusesDropdown();
        loadDriversDropdown();
        loadRoutesDropdown();
        loadStopsDropdown();

        // Auto refresh stats and operational screens
        setInterval(() => {
            if (activeSection === "dashboard") loadDashboard(true);
            loadAttention();
            // Ask again, but redraw only when something changed
            if (activeSection === "alerts") cachedGet("/admin/alerts", loadAlerts).catch(() => {});
            if (activeSection === "today-operations") cachedGet("/admin/today-operations", loadTodayOperations).catch(() => {});
        }, 3000);
    });

    let cachedMessages = [];

    function groupRequestCard(request) {
        const waiting = request.status === "open" || request.status === "expired";
        const label = { open: "Waiting", expired: "Not answered in time", accepted: request.kind === "complaint" ? "Action taken" : "Accepted", declined: "Declined" }[request.status] || request.status;
        const count = (request.students || []).length;
        const id = Number(request.id);
        return `
            <div class="kx-card p-4 space-y-2 text-xs">
                <div class="flex items-center gap-2 flex-wrap">
                    <span class="text-sm font-bold text-navy">${count} student${count === 1 ? "" : "s"}</span>
                    <span class="text-ink-muted">${escapeHtml(request.author_name ? `sent by ${request.author_name}` : "")}</span>
                    <span class="px-2 py-0.5 rounded text-[10px] font-bold ${waiting ? "bg-amber-100 text-amber-800" : "bg-slate-200 text-slate-600"}">${escapeHtml(label)}</span>
                    <span class="text-ink-muted ml-auto">${escapeHtml(request.created_at ? parseServerTime(request.created_at).toLocaleDateString([], { dateStyle: "medium" }) : "")}</span>
                </div>
                ${request.about ? `<p class="text-sm font-semibold text-navy">${escapeHtml(request.about)}</p>` : ""}
                <p class="text-sm text-slate-800 whitespace-pre-wrap break-words">${escapeHtml(request.message)}</p>
                <details class="text-slate-600"><summary class="font-semibold cursor-pointer">Who is in the group?</summary><ul class="mt-1 space-y-1">${(request.students || []).map(s =>
                    `<li>${escapeHtml(s.name || "Student")} (${escapeHtml(s.roll_number || "-")})${s.phone ? ` · ${escapeHtml(s.phone)}` : ""}</li>`).join("")}</ul></details>
                ${request.reply ? `<p class="p-3 rounded-lg bg-teal-50 text-slate-800 whitespace-pre-wrap break-words"><b>Your answer:</b> ${escapeHtml(request.reply)}</p>` : ""}
                ${waiting ? `
                    <label for="groupReply-${id}" class="block font-semibold text-navy">Answer to all of them</label>
                    <textarea id="groupReply-${id}" rows="2" maxlength="500" placeholder="Needed when you decline" class="w-full p-2.5 border border-line rounded"></textarea>
                    <div class="flex gap-2">
                        <button type="button" onclick="window.KambusAdmin.answerGroupRequest(${id}, true, this)" class="flex-1 py-2.5 bg-brand text-white font-semibold rounded">${request.kind === "complaint" ? "Action taken" : "Accept"}</button>
                        <button type="button" onclick="window.KambusAdmin.answerGroupRequest(${id}, false, this)" class="flex-1 py-2.5 bg-white text-danger border border-danger/20 font-semibold rounded">Decline</button>
                    </div>` : ""}
            </div>`;
    }

    // Requests stand in Messages, complaints in Complaints.
    async function loadGroupRequests(kind) {
        const container = document.getElementById(kind === "complaint" ? "groupComplaintsList" : "groupRequestsList");
        if (!container || !hasAdminEntitlement("student_to_admin_query")) {
            container?.parentElement.classList.add("hidden");
            return;
        }
        container.parentElement.classList.remove("hidden");
        try {
            const data = await loadList(container, "/admin/group-requests", `<p class="text-xs text-slate-400">Loading…</p>`, () => loadGroupRequests(kind));
            container.innerHTML = (data.group_requests || []).filter(request => request.kind === kind).map(groupRequestCard).join("") ||
                `<div class="kx-empty-card text-xs text-slate-400">No group ${kind}s.</div>`;
        } catch (error) {
            container.innerHTML = `<p class="text-xs text-red-500">${escapeHtml(error.message)}</p>`;
        }
    }

    async function answerGroupRequest(requestId, accepted, button) {
        const field = document.getElementById(`groupReply-${requestId}`);
        const reply = field ? field.value.trim() : "";
        if (!accepted && !reply) {
            showToast("warning", "Say why", "Please write a short reason for the students.");
            field?.focus();
            return;
        }
        button.disabled = true;
        try {
            const res = await apiRequest(`/admin/group-requests/${requestId}/answer`, { method: "POST", body: JSON.stringify({ accepted, reply: reply || null }) });
            showToast("success", "Answer sent", res.message);
            loadGroupRequests("request");
            loadGroupRequests("complaint");
        } catch (error) {
            button.disabled = false;
            showToast("error", "Couldn’t send the answer", error.message);
        }
    }

    async function loadMessages() {
        loadGroupRequests("request");
        const container = document.getElementById("messagesList");
        if (!container) return;

        try {
            const catFilter = document.getElementById("messageFilterCategory")?.value || "";
            const statusFilter = document.getElementById("messageFilterStatus")?.value || "";

            let queryParams = [];
            if (catFilter) queryParams.push(`category=${encodeURIComponent(catFilter)}`);
            if (statusFilter) queryParams.push(`status=${encodeURIComponent(statusFilter)}`);
            const qs = queryParams.length ? `?${queryParams.join("&")}` : "";

            const data = await loadList(container, `/admin/messages${qs}`, `<div class="p-8 text-center text-xs text-slate-400">Loading messages...</div>`, loadMessages);
            cachedMessages = data.messages || [];

            const statTotal = document.getElementById("messagesStatTotal");
            const statUnread = document.getElementById("messagesStatUnread");
            const statBusRelated = document.getElementById("messagesStatBusRelated");

            if (statTotal) statTotal.textContent = cachedMessages.length;
            if (statUnread) statUnread.textContent = cachedMessages.filter(m => m.status === "unread").length;
            if (statBusRelated) statBusRelated.textContent = cachedMessages.filter(m => m.category === "bus-related").length;

            if (cachedMessages.length === 0) {
                container.innerHTML = `<div class="kx-empty-card text-xs text-slate-400">No student messages found.</div>`;
                return;
            }

            container.innerHTML = cachedMessages.map(m => {
                const isUnread = m.status === "unread";
                const isReplied = m.status === "replied" || !!m.reply;
                const catBadge = m.category === "bus-related"
                    ? `<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-sky-100 text-sky-800 border border-sky-200">Bus-Related</span>`
                    : `<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-slate-100 text-slate-700 border border-slate-200">General</span>`;
                const statusBadge = isReplied
                    ? `<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-teal-100 text-teal-800 border border-teal-200">Replied</span>`
                    : (isUnread
                        ? `<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-100 text-amber-800 border border-amber-200">Unread</span>`
                        : `<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-100 text-emerald-800 border border-emerald-200">Read</span>`);

                const dateStr = m.created_at ? parseServerTime(m.created_at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "-";
                const replyDateStr = m.replied_at ? parseServerTime(m.replied_at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "";

                return `
                    <div class="kx-card p-4 flex flex-col gap-3 ${isUnread ? 'border-amber-300' : ''}">
                        <div class="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                            <div class="space-y-1.5 flex-1 min-w-0">
                                <div class="flex items-center gap-2 flex-wrap">
                                    <span class="text-xs font-bold text-navy">${escapeHtml(m.student_name)}</span>
                                    <span class="text-[11px] text-ink-muted">(${escapeHtml(m.student_roll_number || 'No roll')})</span>
                                    ${catBadge}
                                    ${statusBadge}
                                    <span class="text-[10px] text-ink-muted ml-auto sm:ml-0">${escapeHtml(dateStr)}</span>
                                </div>
                                <p class="text-xs text-slate-800 whitespace-pre-wrap break-words leading-relaxed">${escapeHtml(m.message)}</p>
                            </div>
                            <div class="flex items-center gap-2 shrink-0 self-start sm:self-center">
                                ${isUnread ? `
                                    <button type="button" onclick="window.KambusAdmin.markMessageRead(${idArg(m.id)})" class="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold rounded transition">
                                        Mark Read
                                    </button>
                                ` : ''}
                                <button type="button" onclick="window.KambusAdmin.toggleReplyForm(${idArg(m.id)})" class="px-3 py-1.5 bg-brand hover:bg-brand/90 text-white text-xs font-semibold rounded transition">
                                    ${m.reply ? 'Edit Reply' : 'Reply'}
                                </button>
                            </div>
                        </div>

                        ${m.reply ? `
                            <div class="mt-1 p-3 rounded-lg bg-teal-50/70 border border-teal-200/60 text-xs">
                                <div class="flex items-center gap-1.5 font-bold text-teal-900 mb-1">
                                    <span class="inline-block w-2 h-2 rounded-full bg-teal-500"></span>
                                    <span>${escapeHtml(m.admin_name || 'Admin')} Reply</span>
                                    ${replyDateStr ? `<span class="text-[10px] font-normal text-slate-500 ml-auto">${escapeHtml(replyDateStr)}</span>` : ''}
                                </div>
                                <p class="text-slate-800 whitespace-pre-wrap break-words leading-relaxed">${escapeHtml(m.reply)}</p>
                            </div>
                        ` : ''}

                        <div id="replyForm-${escapeHtml(m.id)}" class="hidden mt-2 p-4 bg-white border-2 border-brand/20 rounded-xl space-y-3 shadow-lg">
                            <div class="flex items-center justify-between mb-1">
                                <label for="replyInput-${escapeHtml(m.id)}" class="block text-xs font-bold text-navy uppercase tracking-wider">Reply to ${escapeHtml(m.student_name)}</label>
                                <button type="button" onclick="window.KambusAdmin.toggleReplyForm(${idArg(m.id)})" class="text-ink-muted hover:text-ink text-xs">Close</button>
                            </div>
                            <textarea id="replyInput-${escapeHtml(m.id)}" rows="4" class="w-full p-3 text-xs border border-slate-200 rounded-lg focus:border-brand focus:outline-none resize-none bg-slate-50" placeholder="Type your reply to the student...">${escapeHtml(m.reply || '')}</textarea>
                            <div class="flex items-center justify-end gap-2 pt-1 border-t border-slate-100">
                                <button type="button" onclick="window.KambusAdmin.toggleReplyForm(${idArg(m.id)})" class="px-4 py-2 text-xs font-semibold text-slate-600 bg-slate-100 hover:bg-slate-200 rounded-lg transition">Cancel</button>
                                <button type="button" onclick="window.KambusAdmin.submitMessageReply(${idArg(m.id)})" class="px-4 py-2 bg-brand text-white text-xs font-bold rounded-lg hover:bg-brandDark transition shadow-sm">Send Reply</button>
                            </div>
                        </div>
                    </div>
                `;
            }).join("");
        } catch (e) {
            container.innerHTML = `<div class="p-8 text-center text-xs text-red-500">Failed to load messages: ${escapeHtml(e.message)}</div>`;
        }
    }

    async function markMessageRead(messageId) {
        try {
            await apiRequest(`/admin/messages/${messageId}/read`, { method: "PATCH" });
            loadMessages();
        } catch (e) {
            alert(`Failed to update message: ${e.message}`);
        }
    }

    function toggleReplyForm(messageId) {
        const form = document.getElementById(`replyForm-${messageId}`);
        if (!form) return;
        form.classList.toggle("hidden");
        if (!form.classList.contains("hidden")) {
            const input = document.getElementById(`replyInput-${messageId}`);
            if (input) input.focus();
        }
    }

    async function submitMessageReply(messageId) {
        const input = document.getElementById(`replyInput-${messageId}`);
        const reply = input ? input.value.trim() : "";
        if (!reply) {
            alert("Please type a reply before sending.");
            return;
        }
        try {
            await apiRequest(`/admin/messages/${messageId}/reply`, {
                method: "POST",
                body: JSON.stringify({ reply })
            });
            loadMessages();
        } catch (e) {
            alert(`Failed to send reply: ${e.message}`);
        }
    }

    // =========================================================================
    // GLOBAL MODAL & DRAWER DISMISS LISTENERS (FIX-2)
    // =========================================================================
    const activeModalStack = [];

    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" || e.key === "Esc") {
            const visibleFromStack = activeModalStack.filter(m => !m.classList.contains("hidden") && document.body.contains(m));
            const openModals = visibleFromStack.length > 0 ? visibleFromStack : Array.from(document.querySelectorAll('[data-modal="true"]:not(.hidden)'));
            if (openModals.length > 0) {
                // Close only the topmost open modal (last opened)
                const topmost = openModals[openModals.length - 1];
                const hasCloseBtn = topmost.querySelector('button, [onclick*="hidden"], .close, [aria-label*="Close"]');
                if (hasCloseBtn) {
                    topmost.classList.add("hidden");
                    const idx = activeModalStack.indexOf(topmost);
                    if (idx !== -1) activeModalStack.splice(idx, 1);
                    unlockScroll();
                }
            } else if (document.getElementById("adminSidebar")?.classList.contains("open")) {
                closeMobileSidebar();
            }
        }
    });

    document.addEventListener("click", (e) => {
        // Backdrop click on genuine modal overlay with close button
        if (e.target && e.target.matches && e.target.matches('[data-modal="true"]')) {
            const hasCloseBtn = e.target.querySelector('button, [onclick*="hidden"], .close, [aria-label*="Close"]');
            if (hasCloseBtn) {
                e.target.classList.add("hidden");
                const idx = activeModalStack.indexOf(e.target);
                if (idx !== -1) activeModalStack.splice(idx, 1);
                unlockScroll();
            }
        }
        // Sync scroll lock with active modals on any button/interactive click
        setTimeout(() => {
            document.querySelectorAll('[data-modal="true"]:not(.hidden)').forEach(m => {
                if (!activeModalStack.includes(m)) activeModalStack.push(m);
            });
            for (let i = activeModalStack.length - 1; i >= 0; i--) {
                if (activeModalStack[i].classList.contains("hidden")) {
                    activeModalStack.splice(i, 1);
                }
            }
            const hasOpenModal = document.querySelector('[data-modal="true"]:not(.hidden)');
            const sidebarOpen = document.getElementById("adminSidebar")?.classList.contains("open");
            if (hasOpenModal || sidebarOpen) {
                lockScroll();
            } else {
                unlockScroll();
            }
        }, 15);
    });

    window.KambusAdmin = {
        loadAccount,
        saveMyDetails,
        changeMyPassword,
        openEditAdminModal,
        submitEditAdmin,
        openCollegeLocationModal,
        closeCollegeLocationModal,
        searchCollegePlace,
        saveCollegeLocation,
        openOfficePhoneModal,
        closeOfficePhoneModal,
        saveOfficePhone,
        lockScroll,
        unlockScroll,
        showSection,
        openGroup,
        openAttention,
        openSetupStep,
        hideSetup,
        recheckAttention: () => { attentionAt = 0; return loadAttention(); },
        toggleMobileSidebar,
        closeMobileSidebar,
        loadBusesDropdown,
        loadDriversDropdown,
        loadRoutesDropdown,
        loadStopsDropdown,
        handleAdminLogout,
        openAddBusModal,
        showAddNoBusDay,
        cancelNoBusDay,
        openBusModal,
        replaceCurrentBus,
        submitUpdateBusGeneralProps,
        deleteBus,
        submitAddBus,
        openAddDriverModal: () => {
            lockScroll();
            document.getElementById("addDriverModal")?.classList.remove("hidden");
        },
        openDriverModal,
        openEditDriverModal,
        deleteDriver,
        submitAddDriver,
        submitEditDriver,
        loadStudents,
        openAddStudentModal,
        openAssignStudentModal,
        openNormalizeStopModal,
        revertStudentToOriginal,
        onAssignBusChanged,
        onAddStudentBusChanged,
        openNewStopFor,
        submitAssignStudent,
        openEditStudentModal,
        submitEditStudent,
        deleteStudent,
        reactivateStudent,
        permanentlyDeleteStudent,
        submitAddStudent,
        toggleStudentSelect,
        toggleSelectAllStudents,
        clearStudentSelection,
        openBulkAssignBusModal,
        submitBulkAssignBus,
        loadParents,
        openAddParentModal,
        submitAddParent,
        openEditParentModal,
        submitEditParent,
        openLinkChildModal,
        onSearchLinkStudents,
        selectLinkStudent,
        clearSelectedLinkStudent,
        submitLinkChild,
        toggleParentChildren,
        unlinkChild,
        loadStops,
        openAddStopModal,
        openEditStopModal,
        submitAddStop,
        submitEditStop,
        deleteStop,
        loadComplaints,
        filterComplaintsList,
        openComplaintDetailModal,
        loadGeofenceLogs,
        loadTemporaryStopLogs,
        filterTempStopLogs,
        approveTemporaryStopRequest,
        rejectTemporaryStopRequest,
        deleteTemporaryStopChange,
        loadPermanentStopRequests,
        filterPermanentStopRequests,
        approvePermanentStopRequest,
        rejectPermanentStopRequest,
        openAddAdminModal,
        submitAddAdmin,
        toggleAdminStatus,
        openResetAdminPasswordModal,
        submitResetAdminPassword,
        loadCampuses,
        openCreateCampusModal,
        openEditCampusModal,
        submitEditCampus,
        handleNewCampusTypeChange,
        submitCreateCampus,
        toggleCampusStatus,
        openAddAdminForCampus,
        openAllotAdminModal,
        submitAllotAdminCampus,
        submitAddRoute,
        openEditRouteModal,
        submitEditRoute,
        deleteRoute,
        reorderRouteStop,
        previewRouteRoadMap,
        onAnnouncementTargetTypeChanged,
        updateAnnouncementTemplateFields,
        previewAnnouncementText,
        calculateAffectedStudents,
        submitBroadcastAnnouncement,
        cancelAdminBusChange,
        openRouteChangeModal,
        submitRouteChange,
        cancelRouteChange,
        answerGroupRequest,
        acknowledgeAlert,
        resolveBreakdownIncident,
        dispatchReplacementForBreakdown,
        executeGlobalSearch,
        loadMessages,
        markMessageRead,
        toggleReplyForm,
        submitMessageReply,
        handleCampusContextChange,
        initSuperAdminCampusSelector,
        loadSessions,
        forceLogoutSession,
        filterSessionsByRole,
        filterSessionsSearch,
        // Voice assistant drawer
        openAiAssistantDrawer,
        closeAiAssistantDrawer,
        toggleAiAssistantDrawer,
        askAiPreset,
        apiRequest,
        askAi: (question, skill) => handleAiQuerySubmission(question, false, skill),
        handleAiTextSubmit,
        toggleListeningAi,
        stopListeningAi,
        toggleAiSpeechMute,
        setAiLanguage,
        repeatAiSpeech,
        confirmAiAction,
        cancelAiAction,
        loadSpeedAlerts,
        acknowledgeSpeedAlert,
        showSetSpeedLimitModal,
        saveSpeedLimit,
        loadAnalytics,
        loadSOSAlerts,
        resolveSOSAlert,
        loadTripReplay,
        closeQuickForm,
        showFeeTab,
        loadFeeSummary,
        loadFeePlans,
        showAddFeePlan,
        editFeePlan,
        loadFeeRecords,
        showAssignFee,
        showBulkAssignFee,
        recordFeePayment,
        recordOpenFeePayment,
        openFeePayment,
        closeFeePayment,
        cancelFeeQr,
        feeQrMissing,
        openTestEmail,
        loadEnquiries,
        setEnquiryStatus,
        openEnquiryNote,
        deleteEnquiry,
        openImportStudents,
        closeImportStudents,
        getImportTemplate,
        exportStudents,
        checkImportFile,
        toggleImportFeeDate,
        confirmImportStudents,
        editPaymentAccount,
        openCollegeMoney,
        closeCollegeMoney,
        editCollegePayments,
        enterKambusAmount,
        recordCollegeTransfer,
        removeSettlement,
        waiveFee,
        editFee,
        assignFeeTo,
        assignFeeToOpenStudent,
        openStudentFees,
        openFeesFromEdit,
        closeStudentFees,
        showStudentsWithoutFee,
        toggleStudentFeeDate,
        showComplianceTab,
        loadComplianceOverview,
        loadVehicleDocs,
        showAddVehicleDoc,
        editVehicleDoc,
        deleteVehicleDoc,
        loadDriverDocs,
        showAddDriverDoc,
        editDriverDoc,
        loadChallans,
        showAddChallan,
        markChallanPaid,
        addDocHere,
        addChallanHere,
        openTripReplay
    };

})();
