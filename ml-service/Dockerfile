# ReSell ML Microservice Dockerfile (FastAPI + CLIP + LightGBM)
# Using Python 3.10 (supported until Oct 2026).
# Python 3.11 upgrade verified compatible with numpy 2.4.6, scipy 1.17.1, scikit-learn 1.8.0, pandas 2.2.3.
# Python 3.12 would require numpy 2.x, scikit-learn 1.9+, scipy 1.18+, pandas 3.x.
FROM python:3.10-slim

WORKDIR /app

# Install OS libraries for image processing, network healthcheck, and building Python packages
RUN apt-get update && apt-get install -y --no-install-recommends \
    libglib2.0-0 \
    libsm6 \
    libxext6 \
    libxrender-dev \
    libgl1 \
    wget \
    curl \
    build-essential \
    g++ \
    && rm -rf /var/lib/apt/lists/*

# Install Python dependencies from lockfile for reproducible builds
COPY requirements.lock .
# Use CPU-only PyTorch to avoid downloading massive CUDA dependencies
RUN pip install --no-cache-dir --extra-index-url https://download.pytorch.org/whl/cpu torch==2.7.0 torchvision==0.22.0 && \
    pip install --no-cache-dir -r requirements.lock pytest==9.0.2

# pdqhash is optional: hashing.py falls back to pHash-only when it is absent.
# 0.2.8 failed to build on Linux; 0.2.9 ships wheels on some platforms. Uncomment
# the line below in environments where a compatible wheel is available.
# RUN pip install --no-cache-dir pdqhash>=0.2.9

# Copy source code and modules
COPY . .

# Create non-root user
RUN useradd -m -u 1000 mluser && \
    mkdir -p /home/mluser/.cache/huggingface /home/mluser/.cache/torch && \
    chmod u+rwx /app/models_saved && \
    chown -R mluser:mluser /app /home/mluser/.cache
USER mluser

# Expose FastAPI service port (default 8000)
EXPOSE 8000

ENV PORT=8000
ENV PYTHONUNBUFFERED=1

CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1"]
