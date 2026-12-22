"""Loopback-only OpenAI transcription endpoint using the verified real Whisper CLI."""
import json
import subprocess
import sys
from email.parser import BytesParser
from email.policy import default
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory


class Whisper(BaseHTTPRequestHandler):
    def do_POST(self):
        if self.path != "/v1/audio/transcriptions":
            self.send_error(404)
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            size = 0
        if not 0 < size <= 5_000_000:
            self.send_error(400, "Expected a bounded multipart audio upload")
            return
        mime = f"Content-Type: {self.headers['Content-Type']}\r\n\r\n".encode()
        message = BytesParser(policy=default).parsebytes(mime + self.rfile.read(size))
        wav = next((part.get_payload(decode=True) for part in message.iter_parts()
                    if part.get_param("name", header="content-disposition") == "file"), None)
        if not wav or not wav.startswith(b"RIFF") or wav[8:12] != b"WAVE":
            self.send_error(400, "Expected a WAV file")
            return
        with TemporaryDirectory() as directory:
            audio = Path(directory) / "clip.wav"
            audio.write_bytes(wav)
            try:
                subprocess.run(["whisper-cli", "-m", sys.argv[1], "-l", "en", "-t", "4",
                                "-ng", "-nt", "-otxt", str(audio)], check=True, timeout=50,
                               stdout=subprocess.DEVNULL)
                text = audio.with_suffix(".wav.txt").read_text().strip()
            except (subprocess.SubprocessError, OSError) as error:
                print(f"Whisper inference failed: {error}", file=sys.stderr, flush=True)
                self.send_error(502, "Whisper inference failed")
                return
        data = json.dumps({"text": text}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


HTTPServer(("127.0.0.1", 8178), Whisper).serve_forever()
