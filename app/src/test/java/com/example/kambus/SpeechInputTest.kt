package com.example.kambus

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SpeechInputTest {
    @Test
    fun languageTags() {
        assertEquals("te-IN", SpeechInput.languageTag("te"))
        assertEquals("hi-IN", SpeechInput.languageTag("HI"))
        assertEquals("en-IN", SpeechInput.languageTag("en"))
        assertEquals("en-IN", SpeechInput.languageTag(null))
        assertEquals("en-IN", SpeechInput.languageTag("fr"))
    }

    @Test
    fun resultEventCarriesTextAndAlternatives() {
        val o = JSONObject(SpeechInput.event("result", text = "బస్ 12 ఎక్కడ", alternatives = listOf("బస్ 12 ఎక్కడ", "బస్ 2 ఎక్కడ")))
        assertEquals("result", o.getString("type"))
        assertEquals("బస్ 12 ఎక్కడ", o.getString("text"))
        assertEquals(2, o.getJSONArray("alternatives").length())
        assertFalse(o.has("code"))
    }

    @Test
    fun eventIsSafeToPassToJavaScript() {
        // Quotes and script-like text stay inside a JSON string.
        val json = SpeechInput.event("partial", text = "\"); alert(1); //")
        assertEquals("\"); alert(1); //", JSONObject(json).getString("text"))
        assertTrue(json.startsWith("{") && json.endsWith("}"))
    }

    @Test
    fun errorMessagesAreReadable() {
        // 9 = ERROR_INSUFFICIENT_PERMISSIONS, 2 = ERROR_NETWORK, 7 = ERROR_NO_MATCH
        assertTrue(SpeechInput.errorMessage(9).contains("Microphone permission"))
        assertTrue(SpeechInput.errorMessage(2).contains("offline language pack"))
        assertTrue(SpeechInput.errorMessage(7).contains("try again"))
        assertTrue(SpeechInput.errorMessage(999).contains("999"))
    }
}
