package com.example.kambus

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class FileTypesTest {
    @Test
    fun spreadsheets() {
        for (accept in listOf(arrayOf(".xlsx,.csv"), arrayOf(".XLSX", " .csv"))) {
            val types = FileTypes.forPicker(accept)
            assertTrue("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" in types)
            assertTrue("text/csv" in types && "text/comma-separated-values" in types)
            assertTrue("*/*" !in types)
        }
    }

    @Test
    fun mimeTypesStayAsTheyAre() {
        assertArrayEquals(arrayOf("image/*"), FileTypes.forPicker(arrayOf("image/*")))
    }

    @Test
    fun anythingUnknownShowsEveryFile() {
        for (accept in listOf(null, emptyArray(), arrayOf(""), arrayOf(".zip"), arrayOf(".csv", ".zip"))) {
            assertArrayEquals(arrayOf("*/*"), FileTypes.forPicker(accept))
        }
    }
}
