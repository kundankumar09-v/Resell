
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel
from typing import Optional
import base64, io, os
import numpy as np
from PIL import Image, UnidentifiedImageError

from .pipeline import DuplicatePipeline
from .preprocess import preprocess_image

_DIR = os.path.dirname(__file__)
_thr = os.path.join(_DIR, "thresholds.json")
if not os.path.exists(_thr): _thr = "thresholds.json"

app = FastAPI(title="ReSell Duplicate Detection", version="2.1")
pipe = DuplicatePipeline(thr_path=_thr)
_STATE_PATH = os.environ.get("DUPDETECT_STATE_PATH", os.path.join(os.path.dirname(_DIR), "models_saved", "dupdetect_state.pkl"))

@app.on_event("startup")
def restore_state():
    try:
        pipe.load_state(_STATE_PATH)
    except Exception as exc:
        # A bad optional cache must not make the detection service unavailable.
        print(f"DupDetect state restore skipped: {exc}")

def _persist():
    try:
        pipe.save_state(_STATE_PATH)
    except Exception as exc:
        raise HTTPException(status_code=500, detail="could not persist duplicate state") from exc

def _jsonable(o):
    if o is None or isinstance(o, (str, int, float, bool)): return o
    if isinstance(o, bytes): return o.hex()
    if isinstance(o, np.ndarray): return o.tolist()
    if isinstance(o, dict): return {str(k): _jsonable(v) for k, v in o.items()}
    if isinstance(o, (list, tuple, set)): return [_jsonable(v) for v in o]
    if hasattr(o, "to_dict"): return _jsonable(o.to_dict())
    if hasattr(o, "__dict__"): return _jsonable(vars(o))
    return str(o)

class ImageReq(BaseModel):
    listing_id: str
    seller_id: str
    image_b64: str
    title: Optional[str] = ""
    description: Optional[str] = ""

class DeleteReq(BaseModel):
    listing_id: str

def _img(b64: str):
    try:
        return preprocess_image(base64.b64decode(b64, validate=True)).image
    except (ValueError, UnidentifiedImageError, OSError) as exc:
        raise HTTPException(status_code=400, detail="image_b64 must be a supported base64 image") from exc

@app.get("/health")
def health():
    return {"ok": True, "model": "sscd", "signals": ["hash", "embedding", "identifier", "text"]}

@app.post("/dup/add")
def dup_add(r: ImageReq):
    rec = pipe.add_listing(r.listing_id, r.seller_id, _img(r.image_b64), title=r.title or "", description=r.description or "")
    _persist()
    return {"listing_id": r.listing_id, "result": _jsonable(rec)}

@app.post("/dup/query")
def dup_query(r: ImageReq):
    res = pipe.query(r.seller_id, _img(r.image_b64), title=r.title or "", description=r.description or "")
    return {"listing_id": r.listing_id, "result": _jsonable(res)}

@app.post("/dup/delete")
def dup_delete(r: DeleteReq):
    result = pipe.delete_listing(r.listing_id)
    _persist()
    return {"listing_id": r.listing_id, "result": _jsonable(result)}
