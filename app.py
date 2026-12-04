import asyncio
import json
import mimetypes
import os
import re
import time
from pathlib import Path
from typing import List

from dotenv import load_dotenv
from fastapi import FastAPI, File, HTTPException, UploadFile, WebSocket
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from google import genai
from google.genai import types
from pydantic import BaseModel

from audio import SAMPLE_RATE, resample, write_wav

BASE_DIR = Path(__file__).parent
load_dotenv(BASE_DIR / ".env")

LIVE_MODEL = "gemini-3.5-transcribe-live"
FALLBACK_LIVE_MODEL = "gemini-3.1-flash-live-preview"
TEXT_MODEL = "gemini-3.5-flash"
TTS_MODEL = "gemini-3.1-flash-tts-preview"
VOICES = ["Kore", "Puck", "Charon", "Aoede", "Leda", "Fenrir"]
SESSION_SECONDS = 9 * 60
MAX_UPLOAD_MB = 20
MAX_SCRIPT_CHARS = 1500

STATIC_DIR = BASE_DIR / "static"
DEMO_DIR = BASE_DIR / "demo"
AUDIO_DIR = DEMO_DIR / "audio"
SCRIPTS_FILE = DEMO_DIR / "scripts.json"

TRANSCRIBE_PROMPT = (
    "Transcribe this audio to English text only. Output nothing but the exact spoken words. "
    "No summary, no commentary, no \"Here is the transcript\". Plain transcription only."
)

PROCESS_PROMPT = (
    "Below is a raw speech transcript. Return:\n"
    "- clean_text: the same content with filler words (um, uh, like, you know), false starts "
    "and repeated words removed, proper punctuation and casing, split into paragraphs. "
    "Do not add or change meaning.\n"
    "- summary: two or three sentences.\n"
    "- key_points: the main points, short phrases.\n"
    "- action_items: tasks or follow-ups mentioned, empty if none.\n\n"
    "Transcript:\n"
)

app = FastAPI()
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


class TranscriptIn(BaseModel):
    text: str


class NewScript(BaseModel):
    title: str
    text: str
    voice: str = "Kore"


class Processed(BaseModel):
    clean_text: str
    summary: str
    key_points: List[str]
    action_items: List[str]


def make_client():
    key = os.getenv("GEMINI_API_KEY", "").strip()
    if not key:
        raise RuntimeError("GEMINI_API_KEY is missing. Add it to the .env file and restart the server.")
    return genai.Client(api_key=key, http_options={"api_version": "v1beta"})


@app.get("/")
async def index():
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/api/health")
async def health():
    return {
        "ok": True,
        "key_set": bool(os.getenv("GEMINI_API_KEY", "").strip()),
        "live_model": LIVE_MODEL,
        "text_model": TEXT_MODEL,
    }


@app.post("/api/transcribe-file")
async def transcribe_file(file: UploadFile = File(...)):
    data = await file.read()
    if not data:
        raise HTTPException(400, "The file is empty.")
    if len(data) > MAX_UPLOAD_MB * 1024 * 1024:
        raise HTTPException(413, f"Files up to {MAX_UPLOAD_MB} MB are supported.")
    mime = file.content_type or ""
    if not mime.startswith(("audio/", "video/")):
        mime = mimetypes.guess_type(file.filename or "")[0] or ""
    if not mime.startswith(("audio/", "video/")):
        raise HTTPException(400, "Please upload an audio file.")
    try:
        client = make_client()
        response = await client.aio.models.generate_content(
            model=TEXT_MODEL,
            contents=[TRANSCRIBE_PROMPT, types.Part.from_bytes(data=data, mime_type=mime)],
        )
    except RuntimeError as e:
        raise HTTPException(500, str(e))
    except Exception as e:
        raise HTTPException(502, f"Transcription failed: {e}")
    return {"text": (response.text or "").strip(), "model": TEXT_MODEL}


@app.post("/api/process")
async def process(body: TranscriptIn):
    text = body.text.strip()
    if not text:
        raise HTTPException(400, "There is no transcript to process.")
    try:
        client = make_client()
        response = await client.aio.models.generate_content(
            model=TEXT_MODEL,
            contents=PROCESS_PROMPT + text,
            config=types.GenerateContentConfig(
                response_mime_type="application/json",
                response_schema=Processed,
            ),
        )
    except RuntimeError as e:
        raise HTTPException(500, str(e))
    except Exception as e:
        raise HTTPException(502, f"Processing failed: {e}")
    result = response.parsed
    if result is None:
        raise HTTPException(502, "The model returned an unexpected response.")
    return result.model_dump()


def load_scripts():
    if not SCRIPTS_FILE.exists():
        return []
    return json.loads(SCRIPTS_FILE.read_text())


def save_scripts(scripts):
    SCRIPTS_FILE.write_text(json.dumps(scripts, indent=2) + "\n")


def find_script(script_id):
    for script in load_scripts():
        if script["id"] == script_id:
            return script
    raise HTTPException(404, "Script not found.")


def make_id(title, scripts):
    base = re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")[:40] or "script"
    taken = {s["id"] for s in scripts}
    script_id = base
    n = 2
    while script_id in taken:
        script_id = f"{base}-{n}"
        n += 1
    return script_id


async def speak(client, text, voice):
    response = await client.aio.models.generate_content(
        model=TTS_MODEL,
        contents=text,
        config=types.GenerateContentConfig(
            response_modalities=["AUDIO"],
            speech_config=types.SpeechConfig(
                voice_config=types.VoiceConfig(
                    prebuilt_voice_config=types.PrebuiltVoiceConfig(voice_name=voice)
                )
            ),
        ),
    )
    blob = response.candidates[0].content.parts[0].inline_data
    match = re.search(r"rate=(\d+)", blob.mime_type or "")
    rate = int(match.group(1)) if match else 24000
    return resample(blob.data, rate)


async def make_audio(script):
    path = AUDIO_DIR / f"{script['id']}.wav"
    try:
        pcm = await speak(make_client(), script["text"], script["voice"])
    except RuntimeError as e:
        raise HTTPException(500, str(e))
    except Exception as e:
        raise HTTPException(502, f"Speech generation failed: {e}")
    AUDIO_DIR.mkdir(parents=True, exist_ok=True)
    write_wav(path, pcm)
    return path


@app.get("/api/demo")
async def list_scripts():
    return {"voices": VOICES, "scripts": load_scripts()}


@app.post("/api/demo")
async def add_script(body: NewScript):
    title = body.title.strip()
    text = body.text.strip()
    if not title or not text:
        raise HTTPException(400, "Please give the script a title and some text.")
    if len(text) > MAX_SCRIPT_CHARS:
        raise HTTPException(400, f"Keep the text under {MAX_SCRIPT_CHARS} characters.")
    if body.voice not in VOICES:
        raise HTTPException(400, "Unknown voice.")
    scripts = load_scripts()
    script = {"id": make_id(title, scripts), "title": title, "voice": body.voice, "custom": True, "text": text}
    await make_audio(script)
    scripts.append(script)
    save_scripts(scripts)
    return script


@app.get("/api/demo/{script_id}/audio")
async def script_audio(script_id: str):
    script = find_script(script_id)
    path = AUDIO_DIR / f"{script_id}.wav"
    if not path.exists():
        await make_audio(script)
    return FileResponse(path, media_type="audio/wav")


@app.delete("/api/demo/{script_id}")
async def delete_script(script_id: str):
    script = find_script(script_id)
    if not script["custom"]:
        raise HTTPException(400, "Starter scripts can't be deleted.")
    save_scripts([s for s in load_scripts() if s["id"] != script_id])
    (AUDIO_DIR / f"{script_id}.wav").unlink(missing_ok=True)
    return {"deleted": script_id}


@app.websocket("/ws")
async def live(ws: WebSocket):
    await ws.accept()
    try:
        client = make_client()
    except RuntimeError as e:
        await ws.send_json({"type": "error", "message": str(e)})
        await ws.close()
        return

    audio = asyncio.Queue()
    stopped = asyncio.Event()

    async def read_browser():
        try:
            while True:
                msg = await ws.receive()
                if msg["type"] == "websocket.disconnect" or msg.get("text") == "stop":
                    break
                if msg.get("bytes"):
                    await audio.put(msg["bytes"])
        finally:
            stopped.set()

    reader = asyncio.create_task(read_browser())
    model = LIVE_MODEL
    failures = 0
    try:
        while not stopped.is_set():
            started = time.monotonic()
            try:
                await run_session(client, model, ws, audio, stopped)
                failures = 0
            except Exception as e:
                if stopped.is_set():
                    break
                quick = time.monotonic() - started < 5
                if model == LIVE_MODEL and quick:
                    model = FALLBACK_LIVE_MODEL
                    continue
                failures += 1
                if failures > 3:
                    await ws.send_json({"type": "error", "message": f"Live connection failed: {e}"})
                    break
                await ws.send_json({"type": "status", "message": "Reconnecting..."})
                await asyncio.sleep(2)
    finally:
        reader.cancel()
        try:
            await ws.close()
        except Exception:
            pass


async def run_session(client, model, ws, audio, stopped):
    transcribe = model == LIVE_MODEL
    config = {
        "response_modalities": ["TEXT" if transcribe else "AUDIO"],
        "input_audio_transcription": {},
    }
    async with client.aio.live.connect(model=model, config=config) as session:
        await ws.send_json({"type": "ready", "model": model})

        async def send_audio():
            while True:
                chunk = await audio.get()
                await session.send_realtime_input(
                    audio=types.Blob(data=chunk, mime_type=f"audio/pcm;rate={SAMPLE_RATE}")
                )

        async def receive():
            while True:
                async for msg in session.receive():
                    content = msg.server_content
                    if not content:
                        continue
                    interim = content.interim_input_transcription
                    if interim and interim.text:
                        await ws.send_json({"type": "interim", "text": interim.text})
                    final = content.input_transcription
                    if final and final.text:
                        kind = "phrase" if transcribe else "piece"
                        await ws.send_json({"type": kind, "text": final.text})

        tasks = [
            asyncio.create_task(send_audio()),
            asyncio.create_task(receive()),
            asyncio.create_task(stopped.wait()),
            asyncio.create_task(asyncio.sleep(SESSION_SECONDS)),
        ]
        done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in pending:
            task.cancel()
        for task in done:
            if task.exception():
                raise task.exception()
