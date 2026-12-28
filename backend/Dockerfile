FROM python:3.14.4-slim AS claude-cli

COPY backend/install_claude.py /tmp/install_claude.py
RUN python /tmp/install_claude.py

FROM python:3.14.4-slim

COPY --from=claude-cli /usr/local/bin/claude /usr/local/bin/claude

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    UV_COMPILE_BYTECODE=1 \
    UV_DEFAULT_INDEX=https://nexus.devops.foxconn.com/repository/python-group/simple

WORKDIR /app
RUN pip install --no-cache-dir --index-url "${UV_DEFAULT_INDEX}" uv==0.14.0

COPY backend/pyproject.toml backend/uv.lock /app/backend/
WORKDIR /app/backend
RUN uv lock --default-index "${UV_DEFAULT_INDEX}" && uv sync --frozen --no-dev

COPY backend/app /app/backend/app
COPY backend/migrations /app/backend/migrations
COPY backend/alembic.ini /app/backend/alembic.ini
RUN mkdir -p /app/workspaces /app/claude-home && chmod 700 /app/workspaces /app/claude-home

EXPOSE 8000
CMD ["uv", "run", "--no-sync", "uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--no-access-log"]
