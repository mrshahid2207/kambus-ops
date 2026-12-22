package com.example.kambus

/**
 * Decides where a link or page navigation inside the WebView may go.
 *
 * Only the app's own pages, served by WebViewAssetLoader, load inside the app,
 * because those pages can call the AndroidSession and AndroidTTS bridges and
 * read the stored login token. Everything else leaves the app or is blocked.
 * Plain strings in, so it can be unit-tested without Android.
 */
object NavigationPolicy {
    const val APP_HOST = "appassets.androidplatform.net"

    enum class Action {
        /** Load inside the WebView. */
        IN_APP,
        /** Open the phone dialer with the number (tel: links). */
        DIAL,
        /** Hand to another app, e.g. the browser or a mail app. */
        EXTERNAL,
        /** Do nothing. */
        BLOCK,
    }

    fun decide(scheme: String?, host: String?, port: Int, isMainFrame: Boolean): Action {
        val s = scheme?.lowercase()
        if (s == "https" && host.equals(APP_HOST, ignoreCase = true) && port == -1) {
            return Action.IN_APP
        }
        // A frame inside a page never opens anything outside the app.
        if (!isMainFrame) return Action.BLOCK
        return when (s) {
            "tel" -> Action.DIAL
            "http", "https", "mailto" -> Action.EXTERNAL
            // intent:, javascript:, file:, content:, data: and anything else.
            else -> Action.BLOCK
        }
    }
}
