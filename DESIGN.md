# Design notes

This document explains how the transcription pipeline is built, why it is built this way, how it was tested, and what I would change with more time. Setup and run instructions are in the [README](README.md).

## The problem

Build a pipeline that turns audio into text and processes the result for downstream use. I read that as three parts:

1. **Input**: get audio in, both live from a microphone and from an existing file.
2. **Transcription**: convert it to text, and for live audio show the words while the person is still talking, not only at the end.
3. **Downstream processing**: turn the raw transcript into something another person or system can use directly: cleaned text, a summary, key points, action items, and a structured export.

I also wanted a way to run and check the pipeline without speaking into a mic every time, which is where the mock data comes in.

## Architecture

```
                 Browser (Chrome)                              Python server (FastAPI)                  Gemini API
 ┌───────────────────────────────────────┐            ┌───────────────────────────────────┐
 │ Mic (getUserMedia)  ─┐                │            │                                   │
 │ Demo clip / upload  ─┼─> 16 kHz PCM ──┼── WS /ws ──┼─> audio queue ─> Live session ─────┼──> gemini-3.5-transcribe-live
 │                      │   (40 ms)      │            │                  (recycled 9 min) │     (fallback: 3.1-flash-live)
 │ Word-by-word typing <┼── interim/     │<───────────┼── interim / phrase messages <──────┤
 │                      │   phrase JSON  │            │                                   │
 │ Upload file ─────────┼────────────────┼─ POST ─────┼─> /api/transcribe-file ────────────┼──> gemini-3.5-flash
 │ Clean up & summarise ┼────────────────┼─ POST ─────┼─> /api/process (JSON schema) ──────┼──> gemini-3.5-flash
 │ Download .txt/.json  │                │            │                                   │
 │ Save as speech ──────┼────────────────┼─ POST ─────┼─> /api/demo ─> demo/audio/*.wav ───┼──> gemini-3.1-flash-tts-preview
 └───────────────────────────────────────┘            └───────────────────────────────────┘
```

Files:

- `app.py`: all server routes, the Live session handling, and the demo script store
- `audio.py`: reading, writing and resampling 16-bit wav audio
- `stream_file.py`: command line client that streams a wav into `/ws` as if it were a mic
- `static/index.html`, `static/app.js`: the page
- `demo/scripts.json`, `demo/audio/`: the demo scripts and their spoken clips

## How each stage works

### 1. Audio input

The browser captures the mic with `getUserMedia` (echo cancellation and noise suppression on), converts each block of samples from the device rate (usually 48 kHz) to 16 kHz mono 16-bit PCM, and sends it over a WebSocket as binary frames of about 40 ms. 16 kHz PCM is the input format the Gemini Live API expects, so no transcoding happens on the server.

Demo clips and uploaded files that are played live go through exactly the same code: the page decodes them with the Web Audio API, plays them through the speakers, and feeds the same audio node into the capture path. The server cannot tell the difference between a clip and a real mic, which is the point: the demo exercises the real pipeline.

All audio is sent, including silence. Gemini uses the pauses to decide where a phrase ends, so cutting silence out to save bandwidth makes the transcript arrive later.

### 2. Live transcription

The server opens one Gemini Live session per browser connection and forwards audio chunks with `send_realtime_input`. Reading from the browser and sending to Gemini are decoupled by a queue, so a slow or reconnecting Gemini session never blocks the browser socket.

The main model is `gemini-3.5-transcribe-live`, a dedicated live transcription model. It returns two kinds of text:

- `interim_input_transcription`: the phrase being spoken right now, updated every few hundred milliseconds
- `input_transcription`: the final text of the phrase, sent when the speaker pauses

The server passes these to the page as `interim` and `phrase` messages. If the transcription model cannot be opened within the first five seconds, the server falls back to `gemini-3.1-flash-live-preview`, a speech-to-speech Live model with input transcription turned on. It only sends final pieces (`piece` messages), so the text arrives in bigger steps, but nothing else changes.

Session handling:

- Live transcription sessions are limited to 10 minutes, so the server closes and reopens the session every 9 minutes. Audio keeps queueing during the switch, so nothing is dropped.
- If a session fails, the server retries up to three times, two seconds apart, and then reports the error to the page.

### 3. Word-by-word typing

The page keeps two strings: `committed` (all final phrases) and `interim` (the phrase in progress). Every 60 ms it compares the words on screen with the words of `committed + interim`:

- if the screen is behind, it adds the next word
- if Gemini revised a word in the interim text, it drops back to the last matching word and types forward again
- if it is far behind (for example, a whole file transcript arrives at once), it types several words per tick so it catches up in about a second

Final words are shown in normal text and interim words in grey, so the reader can see what might still change.

### 4. File transcription

Uploaded files (mp3, wav, m4a, ogg and so on, up to 20 MB) are sent to `gemini-3.5-flash` in one `generate_content` call with a strict "transcribe only" prompt. The result is typed out on the page in the same way. The page also shows an audio player for the file, and a "Play and transcribe live" button that sends it through the live path instead.

### 5. Downstream processing

`/api/process` sends the transcript to `gemini-3.5-flash` with a Pydantic response schema, so the output always has the same four fields:

- `clean_text`: filler words, false starts and repeated words removed, punctuation and paragraphs fixed, meaning unchanged
- `summary`: two or three sentences
- `key_points`: short phrases
- `action_items`: tasks and follow-ups, empty if none

Using a schema instead of asking for "JSON in the reply" means the server never has to parse free text, and a bad response fails loudly instead of producing half a result.

The `.txt` export is for people (clean text, summary, points, then the raw transcript). The `.json` export is for other systems: raw and clean text, summary, key points, action items, source (mic, file or demo), model, duration, word count, and for demo clips the original script and the accuracy score.

## Mock data and testing

Testing a live speech pipeline by talking into a mic is slow and not repeatable. So I used generated speech as mock input:

- **Starter scripts.** `demo/scripts.json` holds five short scripts written to cover different cases: a team standup (names, technical terms), an interview question (long sentences), a support call (order number, money), a lecture (an explanation with a clear structure) and a voice note (times, dates, amounts). Each was turned into speech with Gemini text-to-speech in a different voice and saved as a 16 kHz wav in `demo/audio/`. The clips are included, so playing them costs nothing.
- **Your own scripts.** The page lets you type any text, pick a voice and save it as a new spoken script. This makes it easy to test a specific word, phrase or edge case.
- **Scoring.** Because each clip comes from a known script, the page compares the transcript with the script when playback ends and shows word accuracy (1 minus word error rate: word-level edit distance, ignoring case and punctuation).
- **Command line.** `python stream_file.py demo/audio/standup.wav` streams a clip into the live server and prints the words as they arrive. I used this to test the server on its own, without the page.

### Results

Measured on a MacBook with a home internet connection, streaming each clip in real time through `/ws`, and through `/api/transcribe-file` for the file path.

| Clip | Length | Live accuracy | File accuracy | File time |
| --- | --- | --- | --- | --- |
| Team standup | 19.4 s | 98.2% | 98.2% | 5.3 s |
| Interview question | 15.4 s | 100% | 100% | 3.1 s |
| Customer support call | 17.8 s | 85.5% | 85.5% | 4.1 s |
| Lecture snippet | 19.4 s | 100% | 98.2% | 4.1 s |
| Voice note with numbers | 14.6 s | 70.0% | 70.0% | 4.6 s |

Live timing for every clip was very similar:

- first words on screen about **1.3 s** after the audio starts (this includes the short silence at the start of each clip)
- the final phrase arrives about **1.2 s** after the audio ends

The two low scores are not real transcription errors. The scripts spell numbers out ("ten thirty", "one hundred and twelve pounds", "four eight two seven one") and the model writes them as numbers ("10:30", "£112", "48271"), which a plain word comparison counts as wrong. Reading the transcripts, all five are correct. A number normaliser before scoring would fix this, and it is a good example of why a single accuracy number needs to be read alongside the actual output.

## Decisions and trade-offs

- **The server holds the API key.** The browser never sees it. The cost is one extra hop (browser to server to Gemini), which adds very little latency on localhost and is what a real deployment would need anyway.
- **A WebSocket, not HTTP requests, for live audio.** Audio goes up and text comes down continuously on one connection. Polling or one request per chunk would add latency and overhead.
- **Dedicated transcription model first.** The interim words are what make the typing feel live. The speech-to-speech fallback is slower and also generates a spoken reply for every turn that is billed but never used, so it is only a fallback.
- **The page does the resampling.** Sending 16 kHz instead of 48 kHz cuts upload bandwidth to a third and keeps the server simple. Linear interpolation is enough for speech; a proper low-pass filter would be better for music.
- **ScriptProcessorNode for capture.** It is deprecated in favour of AudioWorklet but works in every version of Chrome and keeps the capture code in one short function. Moving to AudioWorklet would take audio work off the main thread.
- **Files are not streamed through the live session.** One `generate_content` call returns a full transcript in 3 to 5 seconds for a 15 to 20 second clip, which is faster and simpler than replaying the file in real time. The live option is still there when you want to see it type.
- **Structured output for post-processing.** A response schema guarantees the shape of the result, so downstream code can rely on it.
- **Mock audio from text-to-speech.** It is clean, repeatable and has a known correct answer, which makes it good for demos and for spotting regressions. It is also easier to transcribe than real recordings with accents, crosstalk or background noise, so the scores are a sanity check, not a benchmark.
- **Demo scripts in a JSON file, no database.** Easy to read and edit by hand, enough for one person on one machine, but not safe for several people writing at once. Transcripts are not stored on the server at all; they live in the page until downloaded.
- **Local, single user.** No login or rate limiting. It is meant to run on your own machine.

## Problems I hit along the way

- **Live connection returned HTTP 404.** The current Gemini Python library defaults to API version `v1`, where the Live API does not exist. The client is now created with `api_version="v1beta"`.
- **Older text model not available to new keys.** `gemini-2.5-flash` returns 404 for newly created keys, so file transcription and processing use `gemini-3.5-flash`.
- **Microphone sent nothing.** The page created its audio context after awaiting the mic permission prompt, and Chrome kept that context suspended, so no audio was captured. The context is now created on the button click and resumed after permission is granted. The page also warns if no sound arrives within five seconds, which catches the macOS microphone permission case.
- **Dependency conflict.** The latest `opentelemetry-api` breaks requests in FastAPI 0.165, so it is pinned to 1.45.3 in `requirements.txt`.

## Limitations and next steps

- **Number-aware scoring.** Normalise numbers, times and currency before comparing, so the accuracy score reflects real errors only.
- **Real-world mock data.** Add recordings with background noise, accents and two speakers, or mix noise into the generated clips, to see where the transcript breaks down.
- **Speaker labels.** Separate speakers in the transcript, which matters for meetings and calls.
- **Large files.** Use the Gemini Files API for uploads over 20 MB, and split very long recordings into chunks.
- **Tests in CI.** Turn the `stream_file.py` checks into automated tests with a fake Live session, so the server logic can be tested without network calls or an API key.
- **AudioWorklet capture.** Move audio processing off the main thread.
