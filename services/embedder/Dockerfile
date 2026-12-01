FROM python:3.12-slim

# ffmpeg decodes any audio/video container for Whisper (and extracts video frames/audio in Phase 4).
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*

# CPU-only torch: Docker on macOS has no GPU access anyway, and the CPU wheel is far smaller.
RUN pip install --no-cache-dir torch==2.15.0 --index-url https://download.pytorch.org/whl/cpu
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

WORKDIR /app
COPY main.py .
ENV HF_HOME=/models
EXPOSE 8001
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8001"]
