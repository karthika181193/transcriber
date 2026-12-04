# Live Transcription

A small transcription pipeline in Python. It takes audio from a microphone or a file, turns it into text with the Gemini API, and then processes the text so it can be used further: cleaned transcript, summary, key points, action items, and a `.txt` or `.json` export.

For live audio, the words are typed out on the page while you are still speaking.

## Overall approach

I split the problem into three parts:

1. **Getting audio in**: live from the microphone in Chrome, or from an uploaded file (WAV, MP3, M4A, OGG and similar).
2. **Turning it into text**: for live audio, the text should show up while the person is talking, not only at the end.
3. **Making the text useful**: clean it up, summarise it, pull out key points and action items, and export it in a format that people or other systems can use.

I also wanted to test the whole thing without talking into a mic every time, so I added demo scripts: short spoken clips that go through the exact same live path as the microphone, and get scored against the original text.

```
          Browser (Chrome)                         Python server (FastAPI)                 Gemini API
 ┌───────────────────────────────┐          ┌───────────────────────────────────┐
 │ Mic / demo clip ─> 16 kHz PCM ┼─ WS /ws ─┼─> audio queue ─> Live session ────┼──> gemini-3.5-transcribe-live
 │ Word-by-word typing <─────────┼──────────┼── interim / phrase messages       │     (fallback: 3.1-flash-live)
 │ Upload file ──────────────────┼── POST ──┼─> /api/transcribe-file ───────────┼──> gemini-3.5-flash
 │ Clean up & summarise ─────────┼── POST ──┼─> /api/process (JSON schema) ─────┼──> gemini-3.5-flash
 │ Save as speech ───────────────┼── POST ──┼─> /api/demo ─> demo/audio/*.wav ──┼──> gemini-3.1-flash-tts-preview
 └───────────────────────────────┘          └───────────────────────────────────┘
```

## Code structure

```
app.py              FastAPI server: live audio WebSocket, file transcription, post-processing, demo scripts
audio.py            Small wav helpers (read, write, resample to 16 kHz)
stream_file.py      Streams a wav file into the live server from the command line
static/index.html   The page
static/app.js       Mic and clip capture, WebSocket client, word-by-word typing, demo scripts, downloads
demo/scripts.json   Demo scripts (title, voice, text)
demo/audio/         The spoken clip for each script
requirements.txt
.env.example
```

## How it works

**Audio input.** The page captures the mic with `getUserMedia` (echo cancellation and noise suppression on), converts it from the device rate (usually 48 kHz) to 16 kHz mono 16-bit PCM, and sends it to the server over a WebSocket in chunks of about 40 ms. All audio is sent, silence included, because Gemini uses the pauses to decide where a phrase ends.

**Live transcription.** The server opens one Gemini Live session per connection and forwards the audio with `send_realtime_input`. A queue sits between the browser and Gemini, so a slow or reconnecting session never blocks the browser. The model is `gemini-3.5-transcribe-live`, which sends two kinds of text:

- `interim_input_transcription`: the phrase being spoken right now, updated as you talk
- `input_transcription`: the final text of the phrase, sent when you pause

If that model cannot be opened, the server falls back to `gemini-3.1-flash-live-preview`, which only sends final text, so it arrives in bigger steps. Live sessions are limited to 10 minutes, so the server starts a new one every 9 minutes while audio keeps queueing. If a session drops, it retries up to three times before showing an error.

**Word-by-word typing.** The page keeps the final text and the in-progress phrase separately. Every 60 ms it compares the words on screen with the latest text and adds the next word. If Gemini corrects a word, the page goes back to the last matching word and types forward again. If it falls far behind, it types a few words per tick to catch up. Words that may still change are shown in grey.

**File transcription.** Uploaded files (up to 20 MB) are sent to `gemini-3.5-flash` in one request with a "transcribe only" prompt. The text is typed out the same way. The page also shows an audio player for the file, and a **Play and transcribe live** button that sends it through the live path instead.

**Processing the transcript.** `/api/process` sends the transcript to `gemini-3.5-flash` with a fixed response schema, so the result always has the same four fields: `clean_text` (fillers and repeats removed, punctuation fixed), `summary`, `key_points` and `action_items`. The `.txt` download is for reading. The `.json` download is for other systems and also includes the raw text, source, model, duration and word count.

## Key design decisions

- **Python backend that holds the API key.** The browser never sees the key. It adds one hop, but on localhost the delay is tiny, and it is what a real deployment would need anyway.
- **WebSocket for live audio.** Audio goes up and text comes down continuously on one connection. Sending each chunk as a separate HTTP request would be slower and heavier.
- **A dedicated live transcription model.** The interim words are what make the typing feel live. The fallback model is a speech-to-speech model that also generates a spoken reply on every turn, which costs money and is never used, so it is only a backup.
- **Resampling in the browser.** Sending 16 kHz instead of 48 kHz cuts the upload to a third and keeps the server simple.
- **Files in one request, not streamed.** A 15 to 20 second clip comes back in 3 to 5 seconds, which is faster and simpler than replaying it through a live session in real time. The live option is still there when you want to watch it type.
- **Structured output for processing.** A response schema guarantees the shape of the result, so the code never parses free text and a bad response fails clearly.
- **Text-to-speech for mock data.** Generated clips are repeatable and have a known correct answer, which is what you need for testing and demos.

## Assumptions, considerations and trade-offs

**Assumptions**

- It runs locally for one user, on a Mac with Chrome. There is no login, rate limiting or database.
- The speech is in English.
- Uploaded files are under 20 MB.

**Trade-offs**

- `ScriptProcessorNode` is used to capture audio. It is deprecated in favour of `AudioWorklet`, but it works in every Chrome version and keeps the capture code short.
- Resampling uses simple linear interpolation. It is good enough for speech, though a proper filter would be cleaner.
- Generated speech is cleaner than real recordings with accents, background noise or two people talking, so the accuracy scores are a sanity check, not a benchmark.
- Demo scripts are stored in a JSON file. That is easy to read and edit, but not safe if several people add scripts at the same time.
- Transcripts are not stored on the server. They stay in the page until you download them.

**Things I ran into**

- The current Gemini Python library defaults to API version `v1`, where the Live API does not exist (HTTP 404), so the client uses `v1beta`.
- `gemini-2.5-flash` is not available to new API keys, so the text model is `gemini-3.5-flash`.
- Chrome kept the audio context paused when it was created after the mic permission prompt, so no audio was captured. It is now created on the button click and resumed after permission. The page also warns if no sound arrives within five seconds.
- The latest `opentelemetry-api` breaks FastAPI 0.165, so it is pinned in `requirements.txt`.

**What I would do next**

- Normalise numbers, times and currency before scoring, so the accuracy score only counts real mistakes.
- Return timestamps for each segment.
- Use the Gemini Files API or chunking for files over 20 MB.
- Add test clips with noise, accents and more than one speaker.
- Add automated tests with a fake Live session, so the server can be tested without an API key.

## Mock data and testing

`demo/scripts.json` has five short scripts that cover different cases: a team standup (names, technical words), an interview question (long sentences), a support call (order number, money), a lecture snippet and a voice note (times, dates, amounts). Each was turned into speech with Gemini text-to-speech in a different voice and saved in `demo/audio/`, so playing them costs nothing. On the page you can also type your own text, pick a voice and save it as a new spoken script.

When a clip finishes, the page compares the transcript with the script and shows word accuracy (word-level edit distance, ignoring case and punctuation).

Results from streaming each clip in real time:

| Clip | Length | Live accuracy | File accuracy |
| --- | --- | --- | --- |
| Team standup | 19.4 s | 98.2% | 98.2% |
| Interview question | 15.4 s | 100% | 100% |
| Customer support call | 17.8 s | 85.5% | 85.5% |
| Lecture snippet | 19.4 s | 100% | 98.2% |
| Voice note with numbers | 14.6 s | 70.0% | 70.0% |

First words show up about 1.3 seconds after the audio starts, and the final phrase about 1.2 seconds after it ends. The two lower scores are not real mistakes: the scripts spell numbers out ("ten thirty") and the transcript writes them as digits ("10:30"), which a plain word comparison counts as wrong.

## Setup (Mac)

You need Python 3.11 or newer (`python3 --version`, or `brew install python@3.12`), Google Chrome, and a Gemini API key from https://aistudio.google.com/apikey.

1. Clone the project and go into the folder:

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

4. Copy `.env.example` to `.env` and add your key:

   ```
   GEMINI_API_KEY=your-key-here
   ```

5. Start the server:

   ```bash
   uvicorn app:app --port 8000
   ```

6. Open Chrome at http://localhost:8000

## Using it

- **Live:** click **Start recording**, allow the microphone, and speak. Click **Stop recording** when you are done.
- **File:** click **Upload audio** and pick a file. The transcript appears right away, and a player lets you listen to it. **Play and transcribe live** plays it out loud while the words type out.
- **Demo scripts:** scroll down and click **Play** on any script. To add your own, type a title and some text, pick a voice and click **Save as speech**.
- **Processing:** click **Clean up and summarise**, then **Download .txt** or **Download .json**.

From the command line (with the server running):

```bash
curl -F "file=@recording.mp3" http://localhost:8000/api/transcribe-file
```

```bash
python stream_file.py demo/audio/standup.wav
```

The first returns the transcript of a file as JSON. The second streams a wav file into the live endpoint as if it were a mic, and prints the words as they arrive.

To stop the server, press `Ctrl+C`.

## API

| Method | Path | What it does |
| --- | --- | --- |
| GET | `/` | The page |
| GET | `/api/health` | Server status and whether the API key is set |
| WS | `/ws` | Live transcription. Send 16 kHz mono 16-bit PCM as binary frames, and the text `stop` to end. Receives JSON messages: `ready`, `interim`, `phrase`, `piece`, `status`, `error` |
| POST | `/api/transcribe-file` | Multipart upload (`file`), returns `{ "text": ... }` |
| POST | `/api/process` | `{ "text": ... }` in, returns `clean_text`, `summary`, `key_points`, `action_items` |
| GET | `/api/demo` | Demo scripts and available voices |
| POST | `/api/demo` | `{ "title", "text", "voice" }` in, generates the speech and saves the script |
| GET | `/api/demo/{id}/audio` | The script's wav clip (generated if missing) |
| DELETE | `/api/demo/{id}` | Deletes a script you added |

## Troubleshooting

- **"GEMINI_API_KEY is missing"**: add the key to `.env` and restart the server.
- **"Microphone access was denied"**: click the lock icon in Chrome's address bar, allow the microphone and reload.
- **"No sound from the microphone"**: check System Settings > Privacy & Security > Microphone and make sure Chrome is allowed, then restart Chrome.
- **Nothing appears while speaking**: check that the status says "Listening", and look at the Terminal running the server for errors.
- Use `localhost`, not your machine's IP address. Chrome only allows the microphone on `localhost` or HTTPS pages.
