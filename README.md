# Live Transcription

A small web app that turns speech into text as you talk. Audio from the microphone is streamed to the Gemini Live API through a Python backend, and the transcript is typed out on the page word by word while you speak. You can also upload an audio file instead.

When you are done, the transcript can be cleaned up and summarised (clean text, short summary, key points, action items) and downloaded as `.txt` or `.json`.

For demos and testing without speaking, the page has a list of demo scripts. Each one is a spoken clip that is played and streamed through the live pipeline exactly like the microphone, and the result is scored against the original script. You can type your own text, turn it into speech and add it to the list.

## Project layout

```
DESIGN.md           Design notes, test results and trade-offs
app.py              FastAPI server: live audio WebSocket, file transcription, post-processing, demo scripts
audio.py            Small wav helpers (read, write, resample to 16 kHz)
stream_file.py      Streams a wav file into the live server from the command line
static/index.html   The page
static/app.js       Mic and clip capture, WebSocket client, word-by-word typing, demo scripts, downloads
demo/scripts.json   Demo scripts (text, voice)
demo/audio/         The spoken clips for each script
requirements.txt
.env.example
```

## Requirements

- macOS with Python 3.11 or newer (`python3 --version`). If you need it: `brew install python@3.12`
- Google Chrome
- A Gemini API key from https://aistudio.google.com/apikey

## Setup (Mac)

1. Open Terminal, clone the project and go into the folder:

   ```bash
   git clone https://github.com/karthika181193/transcriber.git
   cd transcriber
   ```

2. Create and activate a virtual environment:

   ```bash
   python3 -m venv .venv
   source .venv/bin/activate
   ```

3. Install the dependencies:

   ```bash
   pip install -r requirements.txt
   ```

4. Add your API key. Open `.env` (copy it from `.env.example` if it is missing) and set:

   ```
   GEMINI_API_KEY=your-key-here
   ```

5. Start the server:

   ```bash
   uvicorn app:app --port 8000
   ```

6. Open Chrome at http://localhost:8000

7. Click **Start recording** and allow microphone access when Chrome asks. Speak, and the words appear as you talk. Click **Stop recording** when finished.

8. Optional: click **Clean up and summarise**, then **Download .txt** or **Download .json**.

To try it without speaking, scroll to **Demo scripts** and click **Play** on any script. You will hear the clip, and the transcript types out as it plays. When it finishes, the status shows the word accuracy against the script. To add your own, type a title and some text, pick a voice and click **Save as speech**. It is added to the list and can be played like the others.

To transcribe a file instead, click **Upload audio** and pick an mp3, wav, m4a, ogg or similar file (up to 20 MB). The transcript appears straight away and a player shows up above it so you can listen to the file. **Play and transcribe live** plays the file out loud and streams it through the live pipeline instead, so the words type out as you hear them.

To stream a clip from the command line instead of the browser (with the server running, in a second Terminal tab with the venv activated):

```bash
python stream_file.py demo/audio/standup.wav
```

It prints the words as they arrive and the full transcript at the end. Any 16-bit wav file works.

To transcribe a file without the page (WAV, MP3, M4A and so on):

```bash
curl -F "file=@recording.mp3" http://localhost:8000/api/transcribe-file
```

To stop the server press `Ctrl+C`. Next time you only need `cd transcriber`, step 2 (just `source .venv/bin/activate`), 5 and 6.

## API

| Method | Path | What it does |
| --- | --- | --- |
| GET | `/` | The page |
| GET | `/api/health` | Server status and whether the API key is set |
| WS | `/ws` | Live transcription. Send 16 kHz mono 16-bit PCM as binary frames, send the text `stop` to end. Receives JSON messages: `ready`, `interim`, `phrase`, `piece`, `status`, `error` |
| POST | `/api/transcribe-file` | Multipart upload (`file`), returns `{ "text": ... }` |
| POST | `/api/process` | `{ "text": ... }` in, returns `clean_text`, `summary`, `key_points`, `action_items` |
| GET | `/api/demo` | Demo scripts and available voices |
| POST | `/api/demo` | `{ "title", "text", "voice" }` in, generates the speech and saves the script |
| GET | `/api/demo/{id}/audio` | The script's wav clip (generated if it is missing) |
| DELETE | `/api/demo/{id}` | Deletes a script you added |

## How it works

The page sends 16 kHz audio over a WebSocket to the server, which streams it into a Gemini Live session (`gemini-3.5-transcribe-live`). Words come back while you are still speaking and are typed out on the page one at a time, in grey until each phrase is final. Uploaded files are transcribed in one request with `gemini-3.5-flash`, which also produces the cleaned text, summary, key points and action items. Demo clips are made with Gemini text-to-speech and played through the same live path as the mic.

See [DESIGN.md](DESIGN.md) for the full design: architecture, each stage of the pipeline, the decisions and trade-offs, the mock data and test results, and what I would do next.

## Troubleshooting

- **"GEMINI_API_KEY is missing"**: add the key to `.env` and restart the server.
- **"Microphone access was denied"**: click the lock icon in Chrome's address bar, allow the microphone and reload. On macOS also check System Settings > Privacy & Security > Microphone and make sure Chrome is allowed.
- **Nothing appears while speaking**: check the status shows "Listening", and look at the Terminal running the server for errors. An invalid key or a key without Live API access shows up there.
- Use `localhost`, not your machine's IP address: Chrome only allows the microphone on `localhost` or HTTPS pages.
