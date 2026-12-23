# builder stage installs dependencies (using poetry) and creates a virtual environment
FROM python:3.12-slim as builder

ENV \
    # Allow statements and log messages to immediately appear in the Knative logs
    PYTHONUNBUFFERED=1 \
    # disable a pip version check to reduce run-time & log-spam
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    # cache is useless in docker image, so disable to reduce image size
    PIP_NO_CACHE_DIR=1 \
    POETRY_NO_INTERACTION=1 \
    POETRY_VIRTUALENVS_IN_PROJECT=1 \
    POETRY_VIRTUALENVS_CREATE=1 \
    POETRY_CACHE_DIR=/tmp/poetry_cache

RUN apt-get update && apt-get install -y g++ && rm -rf /var/lib/apt/lists/*

RUN pip install poetry==2.3.2

WORKDIR /app

RUN touch README.md

COPY pyproject.toml poetry.lock ./

# --compile, and compileall below: Python would otherwise compile some 4,600
# files each time a container starts, while the site is down.
RUN poetry install --without test --no-root --compile && rm -rf $POETRY_CACHE_DIR

FROM python:3.12-slim as runtime

ENV VIRTUAL_ENV=/app/.venv \
    PATH="/app/.venv/bin:$PATH"

COPY --from=builder ${VIRTUAL_ENV} ${VIRTUAL_ENV}

WORKDIR /app

COPY ./ .
RUN python -m compileall -q -x '/\.venv/' .

# Create startup script
#
# What `fastapi run` starts, with the one flag it doesn't pass on: on SIGTERM,
# wait 3 seconds for requests in progress, then cut what is left. Every open
# page holds its event stream for good, so without a limit the server waited
# for those until Docker killed it, and an answer being written was lost
# instead of being kept as far as it had got.
RUN echo \
    '#!/bin/bash\n\
    set -e\n\
    echo "Running Alembic migrations..."\n\
    alembic upgrade head\n\
    echo "Starting FastAPI server..."\n\
    exec uvicorn main:app --proxy-headers --host 0.0.0.0 --port 80 --timeout-graceful-shutdown 3' > /app/start.sh && \
    chmod +x /app/start.sh

CMD ["/app/start.sh"]
#CMD ["uvicorn", "main:app", "--proxy-headers", "--host", "0.0.0.0","--port", "80","--workers", "4"]
