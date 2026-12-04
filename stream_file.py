import argparse
import asyncio
import json
import shutil

import websockets

from audio import SAMPLE_RATE, read_wav

CHUNK_MS = 40


async def stream(path, url, speed):
    pcm = read_wav(path)
    chunk = SAMPLE_RATE * 2 * CHUNK_MS // 1000
    silence = b"\x00" * chunk
    width = shutil.get_terminal_size().columns - 1
    lines = []

    async with websockets.connect(url) as ws:
        msg = json.loads(await ws.recv())
        if msg["type"] != "ready":
            print(msg.get("message", msg))
            return
        print(f"Connected ({msg['model']}). Streaming {path}...\n")

        async def send():
            for i in range(0, len(pcm), chunk):
                await ws.send(pcm[i:i + chunk])
                await asyncio.sleep(CHUNK_MS / 1000 / speed)
            for _ in range(2000 // CHUNK_MS):
                await ws.send(silence)
                await asyncio.sleep(CHUNK_MS / 1000)
            await ws.send("stop")

        sender = asyncio.create_task(send())
        try:
            async for raw in ws:
                msg = json.loads(raw)
                if msg["type"] == "interim":
                    print("\r" + ("... " + msg["text"])[-width:].ljust(width), end="", flush=True)
                elif msg["type"] in ("phrase", "piece"):
                    lines.append(msg["text"].strip())
                    print("\r" + msg["text"].strip().ljust(width))
                elif msg["type"] == "error":
                    print("\nError:", msg["message"])
        finally:
            sender.cancel()

    print("\nFull transcript:\n" + " ".join(lines))


def main():
    parser = argparse.ArgumentParser(description="Stream a wav file into the live transcription server as if it were the microphone.")
    parser.add_argument("file", help="16-bit wav file, for example demo/audio/standup.wav")
    parser.add_argument("--url", default="ws://localhost:8000/ws")
    parser.add_argument("--speed", type=float, default=1.0, help="playback speed, 1.0 is real time")
    args = parser.parse_args()
    asyncio.run(stream(args.file, args.url, args.speed))


if __name__ == "__main__":
    main()
