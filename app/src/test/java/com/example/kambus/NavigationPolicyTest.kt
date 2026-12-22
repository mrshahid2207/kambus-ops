package com.example.kambus

import com.example.kambus.NavigationPolicy.Action
import org.junit.Assert.assertEquals
import org.junit.Test

class NavigationPolicyTest {
    private fun main(scheme: String?, host: String?, port: Int = -1) =
        NavigationPolicy.decide(scheme, host, port, isMainFrame = true)

    @Test
    fun appPagesStayInApp() {
        assertEquals(Action.IN_APP, main("https", "appassets.androidplatform.net"))
        assertEquals(Action.IN_APP, main("HTTPS", "AppAssets.AndroidPlatform.net"))
        assertEquals(Action.IN_APP, NavigationPolicy.decide("https", "appassets.androidplatform.net", -1, isMainFrame = false))
    }

    @Test
    fun lookalikesOfTheAppHostDoNotStayInApp() {
        assertEquals(Action.EXTERNAL, main("http", "appassets.androidplatform.net"))
        assertEquals(Action.EXTERNAL, main("https", "appassets.androidplatform.net", port = 8443))
        assertEquals(Action.EXTERNAL, main("https", "appassets.androidplatform.net.evil.example"))
        assertEquals(Action.EXTERNAL, main("https", "evil-appassets.androidplatform.net"))
    }

    @Test
    fun webAndMailLinksOpenOutsideTheApp() {
        assertEquals(Action.EXTERNAL, main("https", "www.openstreetmap.org"))
        assertEquals(Action.EXTERNAL, main("http", "example.com"))
        assertEquals(Action.EXTERNAL, main("mailto", null))
    }

    @Test
    fun telOpensDialer() {
        assertEquals(Action.DIAL, main("tel", null))
    }

    @Test
    fun otherSchemesAreBlocked() {
        for (s in listOf("intent", "javascript", "file", "content", "data", "about", "market", null)) {
            assertEquals("scheme $s", Action.BLOCK, main(s, null))
        }
    }

    @Test
    fun subFramesNeverLeaveTheApp() {
        for (s in listOf("https", "http", "tel", "mailto")) {
            assertEquals("scheme $s", Action.BLOCK, NavigationPolicy.decide(s, "example.com", -1, isMainFrame = false))
        }
    }
}
