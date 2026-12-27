package com.example.kambus

import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import android.util.Base64
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import kotlin.concurrent.thread

/**
 * Files for the page: `<input type="file">` opens the phone's file picker, and
 * window.AndroidFiles saves a file where the person chooses. Both use Android's
 * own screens, so the app needs no storage permission and sees no other file.
 *
 * Create it before the activity starts: Android asks for that.
 */
class PageFiles(private val activity: ComponentActivity, private val sendToPage: (String) -> Unit) {

    private class Pending(val id: String, val bytes: ByteArray)

    private var picking: ValueCallback<Array<Uri>>? = null
    private var saving: Pending? = null

    private val picker = activity.registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        picking?.onReceiveValue(if (uri == null) null else arrayOf(uri))
        picking = null
    }

    private val saver = activity.registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val file = saving
        saving = null
        val uri = result.data?.data
        when {
            uri == null -> file?.let { answer(it.id, "cancelled") }
            // Android closed the app meanwhile: the contents are gone, so leave no empty file behind.
            file == null -> delete(uri)
            else -> thread {
                val saved = runCatching {
                    activity.contentResolver.openOutputStream(uri, "w")!!.use { it.write(file.bytes) }
                }.isSuccess
                if (!saved) delete(uri)
                answer(file.id, if (saved) "saved" else "failed")
            }
        }
    }

    /** Called by the WebView. The page gets an answer every time, or its button stays dead. */
    fun pick(accept: Array<String>?, callback: ValueCallback<Array<Uri>>): Boolean {
        picking?.onReceiveValue(null)
        picking = callback
        try {
            picker.launch(FileTypes.forPicker(accept))
        } catch (_: ActivityNotFoundException) {
            picking = null
            callback.onReceiveValue(null)
        }
        return true
    }

    @JavascriptInterface
    fun save(id: String, name: String, type: String, base64: String) {
        val bytes = runCatching { Base64.decode(base64, Base64.DEFAULT) }.getOrNull()
        activity.runOnUiThread {
            if (bytes == null || saving != null) return@runOnUiThread answer(id, "failed")
            saving = Pending(id, bytes)
            try {
                saver.launch(
                    Intent(Intent.ACTION_CREATE_DOCUMENT)
                        .addCategory(Intent.CATEGORY_OPENABLE)
                        .setType(type)
                        .putExtra(Intent.EXTRA_TITLE, name)
                )
            } catch (_: ActivityNotFoundException) {
                saving = null
                answer(id, "failed")
            }
        }
    }

    private fun answer(id: String, result: String) {
        val quoted = org.json.JSONObject.quote(id)
        sendToPage("window.KambusFiles && window.KambusFiles.saved($quoted, '$result');")
    }

    private fun delete(uri: Uri) {
        runCatching { DocumentsContract.deleteDocument(activity.contentResolver, uri) }
    }
}

/** Plain strings in and out, so it can be unit-tested without Android. */
object FileTypes {
    private val BY_EXTENSION = mapOf(
        ".xlsx" to listOf("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
        // Phones and file apps name CSV files in several ways.
        ".csv" to listOf("text/csv", "text/comma-separated-values", "application/csv", "application/vnd.ms-excel", "text/plain"),
    )

    /** What `accept` of a file input means to Android's picker. Something unknown shows every file. */
    fun forPicker(accept: Array<String>?): Array<String> {
        val wanted = accept.orEmpty().flatMap { it.split(",") }.map { it.trim().lowercase() }.filter { it.isNotEmpty() }
        val types = wanted.flatMap { if ("/" in it) listOf(it) else BY_EXTENSION[it] ?: listOf("*/*") }.distinct()
        return if (types.isEmpty() || "*/*" in types) arrayOf("*/*") else types.toTypedArray()
    }
}
