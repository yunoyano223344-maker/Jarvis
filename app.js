// JARVIS v1: voice in (Chrome speech recognition), Gemini brain, voice out (speech synthesis), timers.

const MODELS = ["gemini-flash-latest", "gemini-2.5-flash"]; // first one that works is used
const MAX_TURNS = 20; // how many past messages Jarvis remembers

const $ = (id) => document.getElementById(id);
const logEl = $("log"), statusEl = $("status"), micBtn = $("mic");

let history = JSON.parse(localStorage.getItem("jarvis_history") || "[]");
let busy = false;

// ---------- settings ----------
const getKey = () => localStorage.getItem("jarvis_key") || "";
const getName = () => localStorage.getItem("jarvis_name") || "sir";

function openSettings() {
  $("keyInput").value = getKey();
  $("nameInput").value = localStorage.getItem("jarvis_name") || "";
  $("settings").showModal();
}
$("settingsBtn").onclick = openSettings;
$("saveSettings").onclick = () => {
  localStorage.setItem("jarvis_key", $("keyInput").value.trim());
  localStorage.setItem("jarvis_name", $("nameInput").value.trim());
  $("settings").close();
  setStatus("Saved. Tap the circle and speak.");
};
$("clearBtn").onclick = () => {
  history = [];
  saveHistory();
  logEl.innerHTML = "";
  addMsg("sys", "New conversation started.");
};

// ---------- UI helpers ----------
function addMsg(who, text) {
  const div = document.createElement("div");
  div.className = "msg " + who;
  div.textContent = text;
  logEl.appendChild(div);
  logEl.scrollTop = logEl.scrollHeight;
}
function setStatus(t) { statusEl.textContent = t; }
function setMode(mode) { micBtn.className = mode || ""; micBtn.textContent = { listening: "LISTENING", thinking: "…", speaking: "STOP" }[mode] || "TALK"; }
function saveHistory() { localStorage.setItem("jarvis_history", JSON.stringify(history.slice(-MAX_TURNS))); }

// ---------- voice out ----------
let voice = null;
function pickVoice() {
  const vs = speechSynthesis.getVoices().filter(v => v.lang.startsWith("en"));
  voice = vs.find(v => /en-GB/i.test(v.lang) && /male|daniel|george|arthur/i.test(v.name))
       || vs.find(v => /en-GB/i.test(v.lang))
       || vs[0] || null;
}
speechSynthesis.onvoiceschanged = pickVoice;
pickVoice();

function speak(text) {
  return new Promise((resolve) => {
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    if (voice) u.voice = voice;
    u.rate = 1.02; u.pitch = 0.9;
    let done = false;
    const finish = () => { if (done) return; done = true; if (micBtn.className === "speaking") setMode(); resolve(); };
    u.onend = u.onerror = finish;
    // Some Android versions never fire onend; don't get stuck waiting.
    setTimeout(() => { if (!speechSynthesis.speaking) finish(); }, 4000 + text.length * 90);
    setMode("speaking");
    speechSynthesis.speak(u);
  });
}

// ---------- voice in ----------
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
let rec = null;

function listen() {
  if (!SR) { setStatus("Voice input isn't supported in this browser. Use Chrome, or type below."); return; }
  rec = new SR();
  rec.lang = navigator.language || "en-US";
  rec.interimResults = true;
  rec.maxAlternatives = 1;
  let finalText = "";
  rec.onstart = () => { setMode("listening"); setStatus("Listening…"); };
  rec.onresult = (e) => {
    let interim = "";
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      if (r.isFinal) finalText += r[0].transcript; else interim += r[0].transcript;
    }
    setStatus(finalText + interim);
  };
  rec.onerror = (e) => {
    setMode();
    if (e.error === "not-allowed") setStatus("Microphone blocked. Allow mic access for this site in Chrome settings.");
    else if (e.error === "no-speech") setStatus("I didn't hear anything. Tap and try again.");
    else setStatus("Mic error: " + e.error);
  };
  rec.onend = () => {
    rec = null;
    if (micBtn.className === "listening") setMode();
    if (finalText.trim()) handle(finalText.trim());
  };
  rec.start();
}

micBtn.onclick = () => {
  if (speechSynthesis.speaking) { speechSynthesis.cancel(); setMode(); return; }
  if (rec) { rec.stop(); return; }
  if (busy) return;
  listen();
};

$("typebar").onsubmit = (e) => {
  e.preventDefault();
  const t = $("typed").value.trim();
  if (!t || busy) return;
  $("typed").value = "";
  handle(t);
};

// ---------- brain ----------
function systemPrompt() {
  return `You are J.A.R.V.I.S., a witty, loyal, highly capable British AI assistant, like the one in the films. ` +
    `Address the user as "${getName()}". Your replies are spoken aloud, so keep them short (1 to 3 sentences unless asked for detail), ` +
    `conversational, and free of markdown, bullet points, emojis or URLs. ` +
    `Current local date and time: ${new Date().toString()}. ` +
    `If the user asks for a timer or reminder, set timer_seconds to the delay in seconds and timer_label to a short description, ` +
    `and confirm it in "say". Otherwise leave timer_seconds as 0. ` +
    `If you don't know something current (news, live prices, weather), say so honestly.`;
}

let workingModel = null;

async function askGemini(userText) {
  const key = getKey();
  if (!key) throw new Error("NO_KEY");
  const contents = [...history, { role: "user", parts: [{ text: userText }] }];
  const body = {
    systemInstruction: { parts: [{ text: systemPrompt() }] },
    contents,
    generationConfig: {
      temperature: 0.8,
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: {
          say: { type: "STRING" },
          timer_seconds: { type: "INTEGER" },
          timer_label: { type: "STRING" }
        },
        required: ["say"]
      }
    }
  };
  const models = workingModel ? [workingModel] : MODELS;
  let lastErr;
  for (const m of models) {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify(body)
    });
    if (res.status === 404) { lastErr = new Error("Model not found: " + m); continue; }
    const data = await res.json();
    if (!res.ok) {
      const msg = data?.error?.message || res.statusText;
      if (res.status === 429) throw new Error("RATE_LIMIT");
      if (res.status === 400 && /API key/i.test(msg)) throw new Error("BAD_KEY");
      throw new Error(msg);
    }
    workingModel = m;
    const raw = data?.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("") || "";
    try { return JSON.parse(raw); } catch { return { say: raw || "I'm afraid I lost my train of thought." }; }
  }
  throw lastErr;
}

async function handle(text) {
  busy = true;
  addMsg("you", text);
  setMode("thinking"); setStatus("Thinking…");
  try {
    const out = await askGemini(text);
    const say = (out.say || "").trim() || "Done.";
    history.push({ role: "user", parts: [{ text }] }, { role: "model", parts: [{ text: say }] });
    saveHistory();
    addMsg("jarvis", say);
    if (out.timer_seconds > 0) startTimer(out.timer_seconds, out.timer_label || "Timer");
    setStatus("Tap the circle and speak.");
    await speak(say);
  } catch (err) {
    setMode();
    let msg;
    if (err.message === "NO_KEY") { msg = "I need a Gemini API key first. Tap the gear icon."; openSettings(); }
    else if (err.message === "BAD_KEY") msg = "That API key doesn't seem to work. Check it in settings.";
    else if (err.message === "RATE_LIMIT") msg = "I've hit the free usage limit for now. Give me a minute.";
    else msg = "Something went wrong: " + err.message;
    addMsg("sys", msg);
    setStatus("Tap the circle and speak.");
    speak(msg.split(":")[0]);
  } finally {
    busy = false;
  }
}

// ---------- timers ----------
let timers = JSON.parse(localStorage.getItem("jarvis_timers") || "[]");
function saveTimers() { localStorage.setItem("jarvis_timers", JSON.stringify(timers)); }

function startTimer(seconds, label) {
  const t = { id: Date.now(), due: Date.now() + seconds * 1000, label };
  timers.push(t); saveTimers();
  if ("Notification" in window && Notification.permission === "default") Notification.requestPermission();
}

function fireTimer(t) {
  timers = timers.filter(x => x.id !== t.id); saveTimers();
  const msg = `Pardon the interruption, ${getName()}. Your ${t.label} is up.`;
  addMsg("jarvis", "⏰ " + msg);
  if (navigator.vibrate) navigator.vibrate([300, 150, 300, 150, 300]);
  if ("Notification" in window && Notification.permission === "granted" && navigator.serviceWorker) {
    navigator.serviceWorker.ready.then(r => r.showNotification("JARVIS", { body: msg, icon: "icon.svg", vibrate: [300, 150, 300] }));
  }
  speak(msg);
}

setInterval(() => {
  const now = Date.now();
  for (const t of [...timers]) if (t.due <= now) fireTimer(t);
}, 1000);

// ---------- start up ----------
for (const h of history) addMsg(h.role === "user" ? "you" : "jarvis", h.parts[0].text);
if (!getKey()) {
  addMsg("sys", "Welcome. Tap the gear icon and paste your free Gemini API key to wake me up.");
} else if (!history.length) {
  addMsg("sys", "Online. Tap the circle and speak.");
}
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
