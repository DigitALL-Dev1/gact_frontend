from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from api.auth import router as auth_router
from api.gact_auth import router as gact_auth_router
from api.gact_db import init_gact_db
from api.gact_intake import router as gact_intake_router
from api.express_brd import router as express_brd_router

from pathlib import Path

@asynccontextmanager
async def lifespan(_app: FastAPI):
    # GACT accounts: create indexes, and seed demo accounts when GACT_SEED_DEMO is on.
    await init_gact_db()
    yield


app = FastAPI(title="GACT API", lifespan=lifespan)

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
app.include_router(auth_router, prefix="/api/auth", tags=["Authentication"])
app.include_router(gact_auth_router, prefix="/api/gact/auth", tags=["GACT sign-in"])
app.include_router(gact_intake_router, prefix="/api/gact/intakes", tags=["GACT intake"])
app.include_router(express_brd_router, prefix="/api/gact/brd", tags=["Express BRD"])

@app.get("/")
async def root():
    return {"message": "Welcome to GINFINIA API - MongoDB Edition"}

if __name__ == "__main__":
    import uvicorn
    uvicorn.run("main:app", port=8001, reload=True)
