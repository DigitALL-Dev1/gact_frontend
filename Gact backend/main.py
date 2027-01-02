import asyncio
from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from api.auth import router as auth_router
from api.gact_auth import APP_ENV, router as gact_auth_router
from api.gact_db import init_gact_db, keep_ready
from api.gact_intake import router as gact_intake_router
from api import gcom_outside
from api.gcom_mail import init_mail, router as gcom_mail_router, watch_outside
from api.gcom_ping import init_ping, router as gcom_ping_router
from api.approvals import router as approvals_router
from api.express_architecture import router as express_architecture_router
from api.express_brd import router as express_brd_router
from api.express_build import router as express_build_router
from api.express_plan import router as express_plan_router
from api.express_prd import router as express_prd_router
from api.express_release import router as express_release_router
from api.express_screens import router as express_screens_router
from api.express_tests import router as express_tests_router
from api.express_value import router as express_value_router
from api.projects import router as projects_router

from pathlib import Path

@asynccontextmanager
async def lifespan(_app: FastAPI):
    # GACT accounts: create indexes, and seed demo accounts when GACT_SEED_DEMO is on.
    await init_gact_db()
    await init_mail()
    await init_ping()
    # Email from people outside GACT, only when the shared mailbox is set up.
    watcher = asyncio.create_task(watch_outside()) if gcom_outside.ready() else None
    ready = asyncio.create_task(keep_ready())
    yield
    ready.cancel()
    if watcher:
        watcher.cancel()


DEVELOPMENT = APP_ENV == "development"
# The API description pages are for development only.
app = FastAPI(title="GACT API", lifespan=lifespan, **({} if DEVELOPMENT else {"docs_url": None, "redoc_url": None, "openapi_url": None}))

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Create static directory for SVGs if it doesn't exist
STATIC_DIR = Path(__file__).resolve().parent / "static"
SVG_DIR = STATIC_DIR / "svgs"
SVG_DIR.mkdir(parents=True, exist_ok=True)

# Mount static files for serving SVGs
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")

# Include routers
if DEVELOPMENT:
    # The older GINFINIA sign-in. GACT does not use it, and its codes can be read from its own answer: never put it online.
    app.include_router(auth_router, prefix="/api/auth", tags=["Authentication"])
app.include_router(gact_auth_router, prefix="/api/gact/auth", tags=["GACT sign-in"])
app.include_router(gact_intake_router, prefix="/api/gact/intakes", tags=["GACT intake"])
app.include_router(projects_router, prefix="/api/gact/projects", tags=["Applications"])
app.include_router(express_brd_router, prefix="/api/gact/brd", tags=["Express BRD"])
app.include_router(express_screens_router, prefix="/api/gact/screens", tags=["Express screens"])
app.include_router(express_prd_router, prefix="/api/gact/prd", tags=["Express PRD"])
app.include_router(express_architecture_router, prefix="/api/gact/architecture", tags=["Express architecture"])
app.include_router(express_plan_router, prefix="/api/gact/plan", tags=["Express plan"])
app.include_router(approvals_router, prefix="/api/gact/approvals", tags=["Approvals"])
app.include_router(express_build_router, prefix="/api/gact/build", tags=["Express build board"])
app.include_router(express_tests_router, prefix="/api/gact/tests", tags=["Express test centre"])
app.include_router(express_release_router, prefix="/api/gact/release", tags=["Express release"])
app.include_router(express_value_router, prefix="/api/gact/value", tags=["Express operate and value"])
app.include_router(gcom_mail_router, prefix="/api/gact/mail", tags=["GCOM inbox"])
app.include_router(gcom_ping_router, prefix="/api/gact/ping", tags=["GCOM ping"])

@app.get("/")
async def root():
    return {"message": "GACT API"}

if __name__ == "__main__":
    import uvicorn
    uvicorn.run("main:app", port=8001, reload=True)
