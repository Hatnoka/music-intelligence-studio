# `services/ai-transcription` — Python AI Transcription Service

Independent FastAPI service responsible for audio preprocessing (FFmpeg, Librosa) and piano audio-to-Music-IR transcription via an extensible model provider interface (starting with Spotify Basic Pitch).

## Runtime Requirement
- **Python 3.11** (pinned in `Dockerfile` and `pyproject.toml` due to `basic-pitch` / numerical dependency compatibility).
- **No ML dependencies are installed during the foundation phase.** Inference pipelines will be implemented in a subsequent phase after architectural sign-off.
