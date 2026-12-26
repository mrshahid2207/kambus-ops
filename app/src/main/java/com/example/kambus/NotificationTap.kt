package com.example.kambus

/**
 * What a tapped notification of the phone's own list is about. While the app is
 * in the background Android shows the notification itself, and a tap starts
 * MainActivity with the message's data as text extras.
 */
object NotificationTap {
    private val TYPE = Regex("[a-z_]{1,40}")

    /** The data that our server sent, or null when this start is not such a tap. */
    fun data(extras: Map<String, String?>): Map<String, String>? {
        if (extras["type"]?.matches(TYPE) != true) return null
        return extras.entries
            .filter { (key, value) -> value != null && !key.startsWith("google.") && !key.startsWith("gcm.") && key !in OWN_KEYS }
            .associate { (key, value) -> key to value.orEmpty() }
    }

    private val OWN_KEYS = setOf("from", "collapse_key")
}
