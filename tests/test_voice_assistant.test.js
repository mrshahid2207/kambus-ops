// Admin voice assistant: phone speech bridge, language choice, spoken replies,
// and that the drawer's buttons are reachable from the page.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const adminJs = fs.readFileSync(path.join(__dirname, '..', 'app/src/main/assets/admin.js'), 'utf-8');
const adminHtml = fs.readFileSync(path.join(__dirname, '..', 'app/src/main/assets/admin.html'), 'utf-8');

function speechSection() {
    const start = adminJs.indexOf('    let aiSpeechRecognition = null;');
    const end = adminJs.indexOf('    function openAiAssistantDrawer() {');
    assert.ok(start > 0 && end > start, 'speech section must exist');
    return adminJs.slice(start, end);
}

function load({ androidSpeech, androidTts, storedLang } = {}) {
    const submitted = [];
    const notices = [];
    const spoken = [];
    const store = { kambus_ai_lang: storedLang || null };
    const elements = {};
    const el = (id) => (elements[id] = elements[id] || {
        id, value: '', textContent: '', placeholder: '', title: '', innerHTML: '',
        attrs: {},
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        setAttribute(k, v) { this.attrs[k] = v; },
        getAttribute(k) { return this.attrs[k]; },
    });
    const window = { AndroidSpeech: androidSpeech, AndroidTTS: androidTts };
    window.speechSynthesis = { speaking: false, cancel() {}, speak(u) { spoken.push({ text: u.text, lang: u.lang }); } };
    const sandbox = {
        window,
        document: { getElementById: el, querySelectorAll: () => [] },
        localStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; } },
        SpeechSynthesisUtterance: function (text) { this.text = text; },
        handleAiQuerySubmission: (text, voice) => submitted.push({ text, voice }),
        renderAiSystemMessage: (m) => notices.push(m),
        console,
    };
    vm.runInNewContext(
        speechSection() + '\nthis.api = { toggleListeningAi, stopListeningAi, setAiLanguage, speakAiAnswer, speakableText, getLang: () => aiLang };',
        sandbox
    );
    return { api: sandbox.api, window, submitted, notices, spoken, store, el };
}

test('every assistant button in admin.html calls a function that admin.js exports', () => {
    const exportBlock = adminJs.slice(adminJs.indexOf('window.KambusAdmin = {'));
    const used = new Set([...adminHtml.matchAll(/window\.KambusAdmin\.(\w*Ai\w*)\(/g)].map((m) => m[1]));
    used.add('confirmAiAction');
    used.add('cancelAiAction');
    used.add('repeatAiSpeech');
    assert.ok(used.has('toggleAiAssistantDrawer') && used.has('setAiLanguage'));
    for (const name of used) {
        assert.match(exportBlock, new RegExp(`\\b${name}\\b`), `${name} must be exported on window.KambusAdmin`);
    }
});

test('the mic uses the phone recognizer in the chosen language and sends the result as a voice turn', () => {
    const starts = [];
    const { api, window, submitted } = load({
        androidSpeech: { isAvailable: () => true, start: (lang) => starts.push(lang), cancel() {} },
    });
    api.setAiLanguage('te');
    api.toggleListeningAi();
    assert.deepEqual(starts, ['te']);
    window.KambusSpeech._event({ type: 'start' });
    window.KambusSpeech._event({ type: 'partial', text: 'బస్ 12' });
    assert.equal(submitted.length, 0, 'partial results are not sent');
    window.KambusSpeech._event({ type: 'result', text: ' బస్ 12 ఎక్కడ ఉంది ' });
    assert.deepEqual(submitted, [{ text: 'బస్ 12 ఎక్కడ ఉంది', voice: true }]);
});

test('recognizer errors are shown; an empty result sends nothing', () => {
    const { window, submitted, notices } = load({
        androidSpeech: { isAvailable: () => true, start() {}, cancel() {} },
    });
    window.KambusSpeech._event({ type: 'result', text: '' });
    window.KambusSpeech._event({ type: 'error', message: 'Microphone permission is needed for voice commands.' });
    assert.equal(submitted.length, 0);
    assert.deepEqual(notices, ['Microphone permission is needed for voice commands.']);
});

test('with no recognizer at all the admin is told to type', () => {
    const { api, notices } = load({ androidSpeech: { isAvailable: () => false, start() { throw new Error('no'); } } });
    api.toggleListeningAi();
    assert.equal(notices.length, 1);
    assert.match(notices[0], /type/i);
});

test('language choice is remembered and only en/te/hi are accepted', () => {
    const { api, store } = load({ storedLang: 'hi' });
    assert.equal(api.getLang(), 'hi');
    api.setAiLanguage('fr');
    assert.equal(api.getLang(), 'hi');
    api.setAiLanguage('en');
    assert.equal(store.kambus_ai_lang, 'en');
    assert.equal(load({ storedLang: 'xx' }).api.getLang(), 'en');
});

test('replies are spoken with the phone voice for that language, else the browser voice', () => {
    const calls = [];
    const ok = load({ androidTts: { speakIn: (t, l) => { calls.push([t, l]); return true; }, stop() {} } });
    ok.api.speakAiAnswer('बस 12 Ashok Nagar के पास है।', 'hi');
    assert.deepEqual(calls, [['बस 12 Ashok Nagar के पास है।', 'hi']]);
    assert.equal(ok.spoken.length, 0);

    const noVoice = load({ androidTts: { speakIn: () => false, stop() {} } });
    noVoice.api.speakAiAnswer('బస్ 12 దగ్గర ఉంది', 'te');
    assert.deepEqual(noVoice.spoken, [{ text: 'బస్ 12 దగ్గర ఉంది', lang: 'te-IN' }]);
});

test('spoken text drops tokens and markdown and collapses whitespace', () => {
    const { api } = load();
    // Regression: the old code used /s+/ and replaced the letter "s".
    assert.equal(api.speakableText('**Buses**  active:\n 3'), 'Buses active: 3');
    assert.equal(api.speakableText('Reply with confirmation token abcDEF1234567890xyz to proceed'), 'Reply with to proceed');
});
