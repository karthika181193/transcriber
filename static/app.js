const SAMPLE_RATE = 16000;
const WORD_INTERVAL_MS = 60;

const recordBtn = document.getElementById("record");
const fileInput = document.getElementById("file");
const uploadLabel = document.getElementById("uploadLabel");
const clearBtn = document.getElementById("clear");
const processBtn = document.getElementById("process");
const txtBtn = document.getElementById("downloadTxt");
const jsonBtn = document.getElementById("downloadJson");
const box = document.getElementById("transcript");
const statusText = document.getElementById("statusText");
const statusEl = document.getElementById("status");
const dot = document.getElementById("dot");
const timerEl = document.getElementById("timer");
const player = document.getElementById("player");
const playerBox = document.getElementById("playerBox");
const playLiveBtn = document.getElementById("playLive");

let committed = "";
let interim = "";
let shown = [];
let recording = false;
let busy = false;
let processed = null;
let source = null;
let model = null;

let socket = null;
let stream = null;
let audioCtx = null;
let processor = null;
let startedAt = 0;
let elapsed = 0;
let clock = null;
let lastRender = "";
let demoScript = null;
let accuracy = null;
let loudest = 0;
let uploaded = null;

function setStatus(text, kind) {
  statusText.textContent = text;
  statusEl.classList.toggle("error", kind === "error");
  dot.classList.toggle("live", kind === "live");
}

function addText(text, spaced) {
  if (spaced && committed && !/\s$/.test(committed) && !/^\s/.test(text)) {
    committed += " ";
  }
  committed += text;
}

function fullText() {
  if (!interim) return committed;
  if (committed && !/\s$/.test(committed) && !/^\s/.test(interim)) return committed + " " + interim;
  return committed + interim;
}

function words(text) {
  return text.split(/\s+/).filter(Boolean);
}

function typeNextWords() {
  const target = words(fullText());
  let same = 0;
  while (same < shown.length && same < target.length && shown[same] === target[same]) same++;
  shown = shown.slice(0, same);

  const behind = target.length - shown.length;
  const step = Math.max(1, Math.ceil(behind / 12));
  if (behind > 0) shown = target.slice(0, shown.length + step);

  render(words(committed).length);
}

function render(committedCount) {
  const typing = shown.length < words(fullText()).length;
  const key = [shown.join(" "), committedCount, recording, busy, typing].join("|");
  if (key === lastRender) return;
  lastRender = key;
  if (!shown.length && !recording && !busy) {
    box.innerHTML = '<span class="hint">Transcript will appear here.</span>';
    return;
  }
  const done = shown.slice(0, committedCount).join(" ");
  const pending = shown.slice(committedCount).join(" ");
  box.textContent = "";
  box.append(done);
  if (pending) {
    const span = document.createElement("span");
    span.className = "pending";
    span.textContent = (done ? " " : "") + pending;
    box.append(span);
  }
  if (recording || busy || typing) {
    const caret = document.createElement("span");
    caret.className = "caret";
    box.append(caret);
  }
  box.scrollTop = box.scrollHeight;
  updateButtons();
}

function updateButtons() {
  const hasText = fullText().trim().length > 0;
  const idle = !recording && !busy;
  processBtn.disabled = !hasText || !idle;
  txtBtn.disabled = !hasText || !idle;
  jsonBtn.disabled = !hasText || !idle;
  clearBtn.disabled = !idle;
  fileInput.disabled = !idle;
  uploadLabel.style.opacity = idle ? 1 : 0.45;
  recordBtn.disabled = busy;
  playLiveBtn.disabled = !idle || !uploaded;
}

function toPcm16(input, rate) {
  const ratio = rate / SAMPLE_RATE;
  const length = Math.round(input.length / ratio);
  const out = new Int16Array(length);
  for (let i = 0; i < length; i++) {
    const pos = i * ratio;
    const a = Math.floor(pos);
    const b = Math.min(a + 1, input.length - 1);
    const t = pos - a;
    const s = Math.max(-1, Math.min(1, input[a] * (1 - t) + input[b] * t));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

function tickClock() {
  const total = elapsed + (recording ? Date.now() - startedAt : 0);
  const secs = Math.floor(total / 1000);
  timerEl.textContent = Math.floor(secs / 60) + ":" + String(secs % 60).padStart(2, "0");
}

function resetTranscript() {
  committed = "";
  interim = "";
  shown = [];
  elapsed = 0;
  processed = null;
  demoScript = null;
  accuracy = null;
  timerEl.textContent = "0:00";
  document.getElementById("results").style.display = "none";
}

function openSocket() {
  return new Promise((resolve) => {
    const protocol = location.protocol === "https:" ? "wss" : "ws";
    socket = new WebSocket(`${protocol}://${location.host}/ws`);
    socket.binaryType = "arraybuffer";
    socket.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      handleMessage(msg);
      if (msg.type === "ready") resolve(true);
      if (msg.type === "error") resolve(false);
    };
    socket.onclose = () => {
      resolve(false);
      if (recording) stopRecording();
    };
  });
}

function startLive(input, label) {
  processor = audioCtx.createScriptProcessor(2048, 1, 1);
  const mute = audioCtx.createGain();
  mute.gain.value = 0;
  input.connect(processor);
  processor.connect(mute);
  mute.connect(audioCtx.destination);
  processor.onaudioprocess = (e) => {
    const samples = e.inputBuffer.getChannelData(0);
    for (const v of samples) loudest = Math.max(loudest, Math.abs(v));
    if (!recording || !socket || socket.readyState !== WebSocket.OPEN) return;
    const pcm = toPcm16(samples, audioCtx.sampleRate);
    socket.send(pcm.buffer);
  };

  recording = true;
  startedAt = Date.now();
  clock = setInterval(tickClock, 250);
  recordBtn.textContent = label;
  recordBtn.classList.add("on");
  setStatus("Connecting...");
  updateButtons();
  return openSocket();
}

async function startRecording() {
  audioCtx = new AudioContext();
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
    });
  } catch (err) {
    audioCtx.close();
    audioCtx = null;
    setStatus("Microphone access was denied", "error");
    return;
  }
  await audioCtx.resume();
  if (source !== "mic") resetTranscript();
  source = "mic";
  processed = null;
  document.getElementById("results").style.display = "none";

  loudest = 0;
  startLive(audioCtx.createMediaStreamSource(stream), "Stop recording");
  setTimeout(checkMicLevel, 5000);
}

function checkMicLevel() {
  if (!recording || source !== "mic") return;
  if (loudest < 0.01) {
    setStatus("No sound from the microphone. Check that Chrome is allowed in System Settings > Privacy & Security > Microphone, and that the right input is selected.", "error");
  }
}

async function playScript(script) {
  await playClip(script.title, async () => {
    const res = await fetch(`/api/demo/${script.id}/audio`);
    if (!res.ok) throw new Error((await res.json()).detail || "Could not load the clip");
    return res.arrayBuffer();
  }, script);
}

async function playUploadLive() {
  player.pause();
  await playClip(uploaded.name, () => uploaded.arrayBuffer(), null);
}

async function playClip(title, load, script) {
  if (recording || busy) return;
  resetTranscript();
  source = script ? "demo" : "file";
  demoScript = script;
  busy = true;
  setStatus("Loading " + title + "...", "live");
  updateButtons();

  audioCtx = new AudioContext();
  let buffer;
  try {
    buffer = await audioCtx.decodeAudioData(await load());
  } catch (err) {
    busy = false;
    audioCtx.close();
    audioCtx = null;
    setStatus(err.message || "Could not play this file", "error");
    updateButtons();
    return;
  }
  busy = false;

  const clip = audioCtx.createBufferSource();
  clip.buffer = buffer;
  clip.connect(audioCtx.destination);
  const ready = await startLive(clip, "Stop playback");
  if (!ready || !recording) return;
  setStatus("Playing " + title, "live");
  clip.onended = () => setTimeout(() => {
    if (recording) stopRecording();
  }, 1500);
  clip.start();
}

function handleMessage(msg) {
  if (msg.type === "ready") {
    model = msg.model;
    setStatus("Listening", "live");
  } else if (msg.type === "interim") {
    interim = msg.text;
  } else if (msg.type === "phrase") {
    interim = "";
    addText(msg.text, true);
  } else if (msg.type === "piece") {
    addText(msg.text, false);
  } else if (msg.type === "status") {
    setStatus(msg.message);
  } else if (msg.type === "error") {
    setStatus(msg.message, "error");
  }
}

function stopRecording() {
  recording = false;
  elapsed += Date.now() - startedAt;
  clearInterval(clock);
  tickClock();
  recordBtn.textContent = "Start recording";
  recordBtn.classList.remove("on");

  if (processor) processor.disconnect();
  if (audioCtx) audioCtx.close();
  if (stream) stream.getTracks().forEach((t) => t.stop());
  processor = null;
  audioCtx = null;
  stream = null;

  const ws = socket;
  socket = null;
  if (ws && ws.readyState === WebSocket.OPEN) {
    busy = true;
    setStatus("Finishing...");
    setTimeout(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send("stop");
      finishRecording();
    }, 1500);
  } else {
    finishRecording();
  }
}

function finishRecording() {
  busy = false;
  if (interim) {
    addText(interim, true);
    interim = "";
  }
  if (statusEl.classList.contains("error")) {
    updateButtons();
    return;
  }
  if (source === "demo" && demoScript && committed.trim()) {
    accuracy = wordAccuracy(demoScript.text, committed);
    setStatus(`Done. ${accuracy}% word accuracy against the script`);
  } else {
    setStatus("Stopped");
  }
  updateButtons();
}

function normalise(text) {
  return words(text.toLowerCase().replace(/[^a-z0-9'\s]/g, " "));
}

function wordAccuracy(expected, actual) {
  const a = normalise(expected);
  const b = normalise(actual);
  if (!a.length) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = row;
  }
  return Math.max(0, Math.round((1 - prev[b.length] / a.length) * 100));
}

async function uploadFile(file) {
  if (!file) return;
  resetTranscript();
  source = "file";
  uploaded = file;
  if (player.src) URL.revokeObjectURL(player.src);
  player.src = URL.createObjectURL(file);
  playerBox.style.display = "flex";
  busy = true;
  setStatus("Transcribing " + file.name + "...", "live");
  updateButtons();

  const form = new FormData();
  form.append("file", file);
  try {
    const res = await fetch("/api/transcribe-file", { method: "POST", body: form });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || "Transcription failed");
    model = data.model;
    committed = data.text;
    setStatus("Done");
  } catch (err) {
    setStatus(err.message, "error");
  } finally {
    busy = false;
    fileInput.value = "";
    updateButtons();
  }
}

async function processTranscript() {
  busy = true;
  updateButtons();
  setStatus("Processing...", "live");
  try {
    const res = await fetch("/api/process", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: fullText() }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || "Processing failed");
    processed = data;
    showResults(data);
    setStatus("Processed");
  } catch (err) {
    setStatus(err.message, "error");
  } finally {
    busy = false;
    updateButtons();
  }
}

function fillList(el, items) {
  el.innerHTML = "";
  for (const item of items) {
    const li = document.createElement("li");
    li.textContent = item;
    el.append(li);
  }
}

function showResults(data) {
  document.getElementById("summary").textContent = data.summary;
  document.getElementById("cleanText").textContent = data.clean_text;
  fillList(document.getElementById("keyPoints"), data.key_points);
  fillList(document.getElementById("actionItems"), data.action_items);
  document.getElementById("actionsBlock").style.display = data.action_items.length ? "block" : "none";
  document.getElementById("results").style.display = "block";
}

function download(name, content, type) {
  const blob = new Blob([content], { type });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
}

function stamp() {
  return new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
}

function downloadTxt() {
  let text = fullText().trim();
  if (processed) {
    text = processed.clean_text + "\n\nSummary\n" + processed.summary + "\n\nKey points\n" +
      processed.key_points.map((p) => "- " + p).join("\n");
    if (processed.action_items.length) {
      text += "\n\nAction items\n" + processed.action_items.map((p) => "- " + p).join("\n");
    }
    text += "\n\nRaw transcript\n" + fullText().trim();
  }
  download(`transcript-${stamp()}.txt`, text + "\n", "text/plain");
}

function downloadJson() {
  const data = {
    created_at: new Date().toISOString(),
    source: source,
    model: model,
    duration_seconds: source !== "file" ? Math.round(elapsed / 1000) : null,
    word_count: words(fullText()).length,
    demo_script: demoScript ? demoScript.text : null,
    word_accuracy: accuracy,
    raw_text: fullText().trim(),
    clean_text: processed ? processed.clean_text : null,
    summary: processed ? processed.summary : null,
    key_points: processed ? processed.key_points : [],
    action_items: processed ? processed.action_items : [],
  };
  download(`transcript-${stamp()}.json`, JSON.stringify(data, null, 2), "application/json");
}

function clearAll() {
  resetTranscript();
  source = null;
  uploaded = null;
  player.pause();
  player.removeAttribute("src");
  playerBox.style.display = "none";
  setStatus("Ready");
  render(0);
}

recordBtn.onclick = () => (recording ? stopRecording() : startRecording());
fileInput.onchange = () => uploadFile(fileInput.files[0]);
clearBtn.onclick = clearAll;
playLiveBtn.onclick = playUploadLive;
processBtn.onclick = processTranscript;
txtBtn.onclick = downloadTxt;
jsonBtn.onclick = downloadJson;

const scriptList = document.getElementById("scripts");
const newTitle = document.getElementById("newTitle");
const newText = document.getElementById("newText");
const newVoice = document.getElementById("newVoice");
const saveBtn = document.getElementById("saveScript");

async function loadScripts() {
  const res = await fetch("/api/demo");
  const data = await res.json();
  if (!newVoice.options.length) {
    for (const voice of data.voices) newVoice.append(new Option(voice, voice));
  }
  scriptList.innerHTML = "";
  for (const script of data.scripts) {
    const li = document.createElement("li");
    const info = document.createElement("div");
    info.className = "info";
    const title = document.createElement("strong");
    title.textContent = script.title;
    const voice = document.createElement("span");
    voice.className = "voice";
    voice.textContent = script.voice;
    const text = document.createElement("div");
    text.className = "preview";
    text.textContent = script.text;
    info.append(title, voice, text);

    const play = document.createElement("button");
    play.textContent = "Play";
    play.onclick = () => playScript(script);
    li.append(info, play);

    if (script.custom) {
      const remove = document.createElement("button");
      remove.textContent = "Delete";
      remove.onclick = () => deleteScript(script);
      li.append(remove);
    }
    scriptList.append(li);
  }
}

async function saveScript() {
  const title = newTitle.value.trim();
  const text = newText.value.trim();
  if (!title || !text) {
    setStatus("Add a title and some text first", "error");
    return;
  }
  saveBtn.disabled = true;
  saveBtn.textContent = "Generating speech...";
  try {
    const res = await fetch("/api/demo", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, text, voice: newVoice.value }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || "Could not save the script");
    newTitle.value = "";
    newText.value = "";
    setStatus(`Saved "${data.title}"`);
    await loadScripts();
  } catch (err) {
    setStatus(err.message, "error");
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = "Save as speech";
  }
}

async function deleteScript(script) {
  if (!confirm(`Delete "${script.title}"?`)) return;
  const res = await fetch(`/api/demo/${script.id}`, { method: "DELETE" });
  if (!res.ok) {
    setStatus((await res.json()).detail, "error");
    return;
  }
  await loadScripts();
}

saveBtn.onclick = saveScript;
loadScripts();

setInterval(typeNextWords, WORD_INTERVAL_MS);

fetch("/api/health")
  .then((r) => r.json())
  .then((h) => {
    if (!h.key_set) setStatus("GEMINI_API_KEY is not set in .env", "error");
  });
