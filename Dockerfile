FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    TZ=Asia/Jakarta

WORKDIR /app

# Install curl for container healthcheck
RUN apt-get update \
    && apt-get install -y --no-install-recommends curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Copy SkyGuard core backend & static assets
COPY server.py database.py fir_indonesia.geojson ./
COPY static/ ./static/
COPY data/ ./data/

# Include Feniks static assets (685 Indonesia airports + 51 airline PNG logos)
COPY feniks-flight-scraper-kit/data/airports_indonesia.json ./feniks-flight-scraper-kit/data/airports_indonesia.json
COPY feniks-flight-scraper-kit/data/logos/ ./feniks-flight-scraper-kit/data/logos/

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8080/api/health || curl -fsS http://127.0.0.1:8080/ > /dev/null || exit 1

CMD ["python3", "-u", "server.py"]
