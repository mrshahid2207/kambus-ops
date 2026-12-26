package com.example.kambus

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class NotificationTapTest {
    @Test
    fun aTapKeepsOnlyWhatOurServerSent() {
        assertEquals(
            mapOf("type" to "fee_payment", "fee_id" to "7"),
            NotificationTap.data(
                mapOf(
                    "type" to "fee_payment", "fee_id" to "7", "nothing" to null,
                    "google.message_id" to "0:1", "gcm.n.analytics_data" to "x", "from" to "123", "collapse_key" to "com.example"
                )
            )
        )
    }

    @Test
    fun anOrdinaryStartIsNoTap() {
        assertNull(NotificationTap.data(emptyMap()))
        assertNull(NotificationTap.data(mapOf("google.message_id" to "0:1")))
        assertNull(NotificationTap.data(mapOf("type" to "<script>")))
    }
}
