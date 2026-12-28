"""Main FastAPI application for Margins AI service."""
import asyncio
from contextlib import asynccontextmanager
import logging

from fastapi import Depends, FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.api.internal_auth import require_internal_token
from app.api.routes import health
from app.config import settings
from app.errors import describe_exception, error_body
from app.logging_utils import configure_logging
from app.services.budget import DailyBudgetExceeded
from app.services.job_runner import retry_after
from app.services.llm.base import LLMError

configure_logging()
logger = logging.getLogger(__name__)

async def _run_startup_checks() -> None:
    """Initialize services on startup."""
    logger.info("Margins AI service starting in %s mode", settings.ENVIRONMENT)
    # A model with no price would be billed from a guess: refuse to start (raises, naming the setting).
    from app.services.llm.models import check_model_prices

    check_model_prices()
    logger.info("LLM Provider: %s", settings.LLM_PROVIDER)
    # Voice needs the same setting in the web app, which logs its own list at start (prompt audit R9).
    from app.prompt_revision import PROMPT_AREAS, prompts_v2, retired_areas_listed

    logger.info("Prompts v2 areas: %s", ", ".join(area for area in PROMPT_AREAS if prompts_v2(area)) or "none")
    if retired := retired_areas_listed():
        logger.warning("PROMPTS_V2 names areas that no longer switch anything, ignored: %s", ", ".join(retired))
    if not settings.llm_configured:
        logger.warning("ANTHROPIC_API_KEY is not set: generation, grading and validation calls will fail")
    db_info = settings.DATABASE_URL.split('@')[1] if '@' in settings.DATABASE_URL else 'configured'
    logger.info("Database: %s", db_info)

    # Validate database connection (non-blocking for Cloud Run health checks)
    # Log warnings but don't crash if DB is temporarily unavailable
    try:
        from app.db.connection import get_db_pool

        pool = await get_db_pool()
        await pool.fetchval("SELECT 1")
        logger.info("Database connection validated")

        # Check if pgvector extension exists
        extension_exists = await pool.fetchval(
            "SELECT EXISTS(SELECT 1 FROM pg_extension WHERE extname = 'vector')"
        )
        if not extension_exists:
            logger.warning("pgvector extension not found. Vector searches will not work.")
        else:
            logger.info("pgvector extension confirmed")
    except Exception as e:
        # Log error but don't raise - allow service to start for health checks
        # Database connections can be retried on first request
        logger.warning("Database connection failed: %s", e)
        logger.warning(
            "Service will start, but database operations may fail until connection is established."
        )


async def _run_shutdown() -> None:
    """Cleanup on shutdown."""
    from app.db.connection import close_db_pool

    await close_db_pool()
    logger.info("Margins AI service shutting down")


async def _warm_embedders() -> None:
    """Load the search model and the exam guard's model in the background, so that the first question after a start
    does not wait for them. The search model goes first: every question asked of the files needs it."""
    from app.services.embeddings.generator import get_embedder
    from app.services.exam_guard import get_guard_embedder

    for name, embedder in (("search", get_embedder), ("exam guard", get_guard_embedder)):
        try:
            await embedder().warm()
        except Exception as exc:
            logger.warning("Could not warm the %s model: %s", name, exc)


@asynccontextmanager
async def lifespan(_: FastAPI):
    await _run_startup_checks()
    from app.services.watchdog import install_error_counter

    install_error_counter()
    from app.services.job_runner import drain_jobs, start_accepting

    start_accepting()
    warm = asyncio.create_task(_warm_embedders())
    reaper = None
    if settings.JOB_REAPER_INTERVAL_SECONDS > 0:
        from app.services.job_reaper import reaper_loop

        reaper = asyncio.create_task(reaper_loop())
    retention = None
    if settings.VOICE_RETENTION_INTERVAL_SECONDS > 0 and settings.VOICE_RETENTION_DAYS > 0:
        from app.services.voice_retention import voice_retention_loop

        retention = asyncio.create_task(voice_retention_loop())
    try:
        yield
    finally:
        warm.cancel()
        if reaper is not None:
            reaper.cancel()
        if retention is not None:
            retention.cancel()
        # Jobs first: no new claims, a grace window for running handlers, then cancel the rest and release their
        # leases, all while the database pool is still open.
        try:
            await drain_jobs()
        except Exception:
            logger.exception("Draining jobs on shutdown failed")
        await _run_shutdown()


# Create FastAPI app
app = FastAPI(
    title="Margins AI service",
    description="AI microservice for document processing, content generation, and exam grading",
    version="0.1.0",
    docs_url="/docs" if settings.is_development else None,
    redoc_url="/redoc" if settings.is_development else None,
    lifespan=lifespan,
)

# CORS middleware
# In production, allow requests from frontend URL
# In development, allow all origins for ease of testing
frontend_url = settings.FRONTEND_URL
if settings.is_development:
    dev_origins = ["http://localhost:3000", "http://127.0.0.1:3000"]
    if frontend_url:
        dev_origins.append(frontend_url)
    # Deduplicate while preserving order
    allowed_origins = list(dict.fromkeys(dev_origins))
else:
    allowed_origins = [frontend_url] if frontend_url else [settings.AI_SERVICE_URL]

app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

@app.exception_handler(RequestValidationError)
async def validation_error_handler(_: Request, exc: RequestValidationError) -> JSONResponse:
    """FastAPI's own 422 body repeats each rejected value (`input`, `ctx`), which can be a student's text or a secret.
    This one names where and why, never what."""
    problems = [
        {"loc": list(error.get("loc", ())), "type": error.get("type", ""), "msg": error.get("msg", "")}
        for error in exc.errors()
    ]
    return JSONResponse(status_code=422, content={"detail": problems, "error_code": "VALIDATION_ERROR", "retryable": False})


@app.exception_handler(LLMError)
async def llm_error_handler(_: Request, exc: LLMError) -> JSONResponse:
    """Model failures outside job handlers (voice drills) get a typed error, not a bare 500."""
    logger.warning("LLM error: %s", describe_exception(exc))
    wait = retry_after(exc)
    return JSONResponse(
        status_code=503 if exc.retryable else 502,
        content=error_body(exc.code, exc.retryable),
        headers={"Retry-After": str(wait)} if wait else None,
    )


@app.exception_handler(DailyBudgetExceeded)
async def daily_budget_handler(_: Request, exc: DailyBudgetExceeded) -> JSONResponse:
    """A model call refused because the allowance is spent (billing scope): the same 429 body every route returns."""
    return JSONResponse(
        status_code=429,
        content=error_body(exc.code, False, budget_reason=exc.reason),
    )


# Include routers. Health checks are public; every other route needs the internal token.
internal_only = [Depends(require_internal_token)]
app.include_router(health.router, tags=["Health"])

# Import jobs router
from app.api.routes import jobs
app.include_router(jobs.router, tags=["Jobs"], dependencies=internal_only)

# Voice coach routes
from app.api.routes import voice
app.include_router(voice.router, tags=["Voice"], dependencies=internal_only)

# Quiz and voice-answer grading (called by the Next.js server, never the browser)
from app.api.routes import grading
app.include_router(grading.router, tags=["Grading"], dependencies=internal_only)

# "Ask your materials" chat answers (streamed to the Next.js server)
from app.api.routes import chat
app.include_router(chat.router, tags=["Chat"], dependencies=internal_only)

# Practice tutor replies (the Next.js server picks the move and rung)
from app.api.routes import tutor
app.include_router(tutor.router, tags=["Tutor"], dependencies=internal_only)

# Whether AI features can be used now, and a user's allowance (read by the Next.js server)
from app.api.routes import status
app.include_router(status.router, tags=["Status"], dependencies=internal_only)

if __name__ == "__main__":
    import uvicorn

    uvicorn.run(
        "app.main:app",
        host="0.0.0.0",
        port=8000,
        reload=settings.is_development,
    )
