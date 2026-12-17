# Non-root hardened container image for Music Intelligence Studio AI Transcription Service.
# Python 3.11 is retained as the baseline runtime image for broad audio/ML wheel compatibility.
# Recommended runtime security options:
#   read_only: true
#   tmpfs: /tmp:rw,noexec,nosuid,size=256m
#   security_opt: [no-new-privileges:true]
#   cpus: '2.0'
#   mem_limit: 2g

FROM python:3.11-slim AS base

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    AI_APP_ENV=production \
    AI_MODEL_ARTIFACTS_DIR=/var/lib/mis-ai/models \
    AI_PREPROCESSING_TMP_DIR=/tmp/mis-ai-prep

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg libsndfile1 \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 1001 misai \
    && useradd --uid 1001 --gid 1001 --create-home --shell /usr/sbin/nologin misai \
    && mkdir -p /var/lib/mis-ai/models /tmp/mis-ai-prep \
    && chown -R misai:misai /var/lib/mis-ai /tmp/mis-ai-prep

WORKDIR /app

COPY pyproject.toml ./
RUN pip install --upgrade pip && pip install .

COPY --chown=misai:misai app ./app
USER misai

EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/health/live', timeout=3)"

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
