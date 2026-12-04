import wave
from array import array

SAMPLE_RATE = 16000


def resample(pcm, rate, target=SAMPLE_RATE):
    if rate == target:
        return pcm
    samples = array("h")
    samples.frombytes(pcm)
    ratio = rate / target
    out = array("h", [0]) * int(len(samples) / ratio)
    last = len(samples) - 1
    for i in range(len(out)):
        pos = i * ratio
        a = int(pos)
        b = min(a + 1, last)
        t = pos - a
        out[i] = int(samples[a] * (1 - t) + samples[b] * t)
    return out.tobytes()


def write_wav(path, pcm, rate=SAMPLE_RATE):
    with wave.open(str(path), "wb") as f:
        f.setnchannels(1)
        f.setsampwidth(2)
        f.setframerate(rate)
        f.writeframes(pcm)


def read_wav(path):
    with wave.open(str(path), "rb") as f:
        if f.getsampwidth() != 2:
            raise ValueError("Only 16-bit wav files are supported.")
        pcm = f.readframes(f.getnframes())
        if f.getnchannels() == 2:
            stereo = array("h")
            stereo.frombytes(pcm)
            pcm = array("h", stereo[::2]).tobytes()
        return resample(pcm, f.getframerate())
