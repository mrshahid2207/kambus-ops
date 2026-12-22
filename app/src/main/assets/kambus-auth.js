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
//   - the notifications WebSocket, as its first frame, sent only by
//     openNotificationSocket() (never in the socket URL)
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

    /** URL for the notifications WebSocket. It carries no token. */
    function notificationSocketUrl(wsBase) {
        return `${wsBase}/ws/notifications`;
    }

    function defaultSocketCtor() {
        return global.WebSocket || (typeof WebSocket !== "undefined" ? WebSocket : undefined);
    }

    /** The first frame a notifications socket sends: it logs the socket in. */
    function socketAuthFrame(token = getToken()) {
        return JSON.stringify({ type: "auth", token: token || "" });
    }

    /**
     * Open the notifications WebSocket and log it in with its first frame, so
     * the token never appears in a URL (or a server access log). The caller
     * sets onopen/onmessage/onclose as before; the auth frame is sent first.
     */
    function openNotificationSocket(wsBase, token = getToken(), SocketCtor = defaultSocketCtor()) {
        const socket = new SocketCtor(notificationSocketUrl(wsBase));
        socket.addEventListener("open", () => {
            try { socket.send(socketAuthFrame(token)); } catch (_) {}
        });
        return socket;
    }

    const api = { TOKEN_KEY, getToken, setToken, clearToken, notificationSocketUrl, socketAuthFrame, openNotificationSocket };
    global.KambusAuth = api;
    if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
