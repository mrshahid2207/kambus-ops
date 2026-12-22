// ========================================================================
// KAMBUS - the one place the login token (JWT) is read, stored and cleared.
//
// Pages load this before any other app script. Nothing else should touch the
// "kambus_token" key or AndroidSession.getToken() directly: call
// KambusAuth.getToken() / setToken() / clearToken() instead.
//
// Where the token lives:
//   - localStorage "kambus_token"  (per WebView origin; the working copy)
//   - localStorage "token"         (legacy key from older builds; read only)
//   - AndroidSession bridge        (EncryptedSharedPreferences; survives an
//                                   origin change or cleared web storage)
// Where it is sent:
//   - "Authorization: Bearer <token>" on API requests (built by each caller)
//   - the notifications WebSocket URL, built only by notificationSocketUrl()
// ========================================================================
(function (global) {
    "use strict";

    const TOKEN_KEY = "kambus_token";
    const LEGACY_TOKEN_KEYS = ["token"];

    function storage() {
        try {
            return global.localStorage || (typeof localStorage !== "undefined" ? localStorage : null);
        } catch (_) { return null; }
    }

    function read(key) {
        const store = storage();
        if (!store) return null;
        try { return store.getItem(key) || null; } catch (_) { return null; }
    }

    function nativeToken() {
        const bridge = global.AndroidSession;
        if (!bridge || typeof bridge.getToken !== "function") return null;
        try { return bridge.getToken() || null; } catch (_) { return null; }
    }

    /** The current token, or null. Recovers it from the native session if web storage lost it. */
    function getToken() {
        let token = read(TOKEN_KEY);
        if (!token) {
            for (const key of LEGACY_TOKEN_KEYS) {
                token = read(key);
                if (token) break;
            }
        }
        if (!token) {
            token = nativeToken();
            if (token) setToken(token);
        }
        return token || null;
    }

    /** Store a freshly issued token in web storage (the native session is saved by the login code). */
    function setToken(token) {
        const store = storage();
        if (!store || !token) return;
        try { store.setItem(TOKEN_KEY, token); } catch (_) {}
    }

    /** Remove the token, and the legacy copies, from web storage. */
    function clearToken() {
        const store = storage();
        if (!store) return;
        for (const key of [TOKEN_KEY, ...LEGACY_TOKEN_KEYS]) {
            try { store.removeItem(key); } catch (_) {}
        }
    }

    /**
     * URL for the notifications WebSocket. The backend currently reads the
     * token from the "token" query parameter; this is the only place that
     * puts it in a URL, so moving it out later is a one-line change here.
     */
    function notificationSocketUrl(wsBase, token = getToken()) {
        return `${wsBase}/ws/notifications?token=${encodeURIComponent(token || "")}`;
    }

    const api = { TOKEN_KEY, getToken, setToken, clearToken, notificationSocketUrl };
    global.KambusAuth = api;
    if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
