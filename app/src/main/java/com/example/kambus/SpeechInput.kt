package com.example.kambus

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import org.json.JSONArray
import org.json.JSONObject

/**
 * Speech to text with the phone's own recognizer (the one the keyboard mic
 * uses): no API key, and offline where the phone has the language pack.
 * The WebView has no Web Speech API, so pages get results through the
 * AndroidSpeech bridge, as JSON events sent to window.KambusSpeech._event().
 *
 * Must be used on the main thread.
 */
class SpeechInput(
    private val context: Context,
    private val emit: (String) -> Unit,
) {
    private var recognizer: SpeechRecognizer? = null

    fun isAvailable(): Boolean = SpeechRecognizer.isRecognitionAvailable(context)

    fun start(lang: String) {
        stop()
        if (!isAvailable()) {
            emit(event("error", code = SpeechRecognizer.ERROR_CLIENT, message = "Speech recognition is not available on this phone."))
            return
        }
        val r = SpeechRecognizer.createSpeechRecognizer(context)
        recognizer = r
        r.setRecognitionListener(object : RecognitionListener {
            override fun onReadyForSpeech(params: Bundle?) { emit(event("start")) }
            override fun onBeginningOfSpeech() {}
            override fun onRmsChanged(rmsdB: Float) {}
            override fun onBufferReceived(buffer: ByteArray?) {}
            override fun onEndOfSpeech() {}
            override fun onEvent(eventType: Int, params: Bundle?) {}

            override fun onPartialResults(partialResults: Bundle?) {
                val texts = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                texts?.firstOrNull()?.takeIf { it.isNotBlank() }?.let { emit(event("partial", text = it)) }
            }

            override fun onResults(results: Bundle?) {
                val texts = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION).orEmpty()
                emit(event("result", text = texts.firstOrNull() ?: "", alternatives = texts))
                emit(event("end"))
                release()
            }

            override fun onError(error: Int) {
                emit(event("error", code = error, message = errorMessage(error)))
                emit(event("end"))
                release()
            }
        })
        r.startListening(recognizerIntent(lang))
    }

    fun stop() {
        recognizer?.stopListening()
    }

    fun cancel() {
        recognizer?.cancel()
        release()
    }

    private fun release() {
        recognizer?.destroy()
        recognizer = null
    }

    private fun recognizerIntent(lang: String): Intent {
        val tag = languageTag(lang)
        return Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_LANGUAGE, tag)
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, tag)
            putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 3)
            putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, context.packageName)
        }
    }

    companion object {
        /** App language code (en, te, hi) to the recognizer's tag; anything else is Indian English. */
        fun languageTag(lang: String?): String = when (lang?.lowercase()) {
            "te", "te-in" -> "te-IN"
            "hi", "hi-in" -> "hi-IN"
            else -> "en-IN"
        }

        fun errorMessage(code: Int): String = when (code) {
            SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "Didn't catch that. Please try again."
            SpeechRecognizer.ERROR_AUDIO -> "The microphone could not be used."
            SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "Microphone permission is needed for voice commands."
            SpeechRecognizer.ERROR_NETWORK, SpeechRecognizer.ERROR_NETWORK_TIMEOUT ->
                "No internet for speech recognition. Download the offline language pack in the phone's voice settings, or type."
            SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> "The recognizer is busy. Please try again."
            else -> "Speech recognition stopped (code $code)."
        }

        fun event(
            type: String,
            text: String? = null,
            alternatives: List<String>? = null,
            code: Int? = null,
            message: String? = null,
        ): String {
            val o = JSONObject().put("type", type)
            if (text != null) o.put("text", text)
            if (alternatives != null) o.put("alternatives", JSONArray(alternatives))
            if (code != null) o.put("code", code)
            if (message != null) o.put("message", message)
            return o.toString()
        }
    }
}
