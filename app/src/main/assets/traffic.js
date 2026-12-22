/*
 * KambusTraffic: shows the traffic picture the server sends with a bus's live
 * location ({status, level, delay_minutes, jams, stop_etas}).
 * The same file is used by both apps; keep the copies identical.
 */
(function (root) {
    "use strict";

    const COLORS = { slow: "#E39A2D", heavy: "#C8473F" };
    const MIN_DELAY_SHOWN = 3;   // smaller numbers are ordinary variation
    const ready = t => Boolean(t && t.status === "ready");

    /** Minutes of delay worth showing, otherwise 0. */
    function delayMinutes(t) {
        const n = ready(t) ? Number(t.delay_minutes) : 0;
        return Number.isFinite(n) && n >= MIN_DELAY_SHOWN ? n : 0;
    }

    /** One short line for people, or "" when there is nothing to say. */
    function label(t) {
        if (!ready(t)) return "";
        const delay = delayMinutes(t);
        const slow = t.level === "heavy" || t.level === "slow";
        if (delay) return `${slow ? "Slow traffic, about" : "About"} ${delay} min delay`;
        return t.level === "heavy" ? "Slow traffic ahead" : "";
    }

    /** Minutes until the bus reaches a stop, or null to use the app's own estimate. */
    function stopEta(t, stopId) {
        if (!ready(t) || stopId === null || stopId === undefined) return null;
        const n = Number(t.stop_etas?.[stopId]);
        return Number.isFinite(n) && n > 0 ? n : null;
    }

    /** Draw the slow stretches; `group` is a Leaflet layer group. */
    function draw(L, group, t) {
        group.clearLayers();
        if (!ready(t)) return;
        (t.jams || []).forEach(jam => {
            if (!COLORS[jam.level] || !Array.isArray(jam.points) || jam.points.length < 2) return;
            L.polyline(jam.points, { color: "#ffffff", weight: 10, opacity: 0.9, interactive: false }).addTo(group);
            L.polyline(jam.points, { color: COLORS[jam.level], weight: 7, opacity: 1, interactive: false }).addTo(group);
        });
    }

    const api = { COLORS, delayMinutes, label, stopEta, draw };
    if (typeof module !== "undefined" && module.exports) module.exports = api;
    root.KambusTraffic = api;
})(typeof window !== "undefined" ? window : globalThis);
