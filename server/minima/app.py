"""LAP matching endpoint: a MINIMA matcher behind LAP's matching contract (version 1).

Two images in (the map, and reference imagery of its area), point correspondences
out. LAP does everything else on the device: outlier rejection, fitting and export.

  * As a Hugging Face Space (Gradio SDK): LAP calls the Gradio API "/match".
  * On a notebook GPU (colab.ipynb): LAP_SHARE=1 python app.py serves the
    Gradio API at a temporary public *.gradio.live link.
  * Anywhere else (`python app.py`): also serves plain HTTP at /lap/match
    (GET: health check, POST multipart: match).
  Set LAP_TOKEN to require "Authorization: Bearer <LAP_TOKEN>" on matching calls
  (not on a Hugging Face Space, where that header carries the HF token).

Models (https://github.com/LSXI7/MINIMA, Apache-2.0 weights), chosen with LAP_MODEL:
  * roma (default): MINIMA-RoMa, built on RoMa (MIT) and DINOv2 (Apache-2.0). The more
    accurate and robust; needs a GPU with about 3 GB free, or minutes on a CPU.
  * loftr: MINIMA-LoFTR, on kornia's LoFTR (Apache-2.0). About 40x smaller and seconds
    even without a GPU, at roughly twice RoMa's error.
"""

import json
import os
import secrets
import time

import gradio as gr
import torch
from PIL import Image, ImageOps

# ZeroGPU Spaces attach a GPU per call; the model still goes to "cuda" at startup.
ZERO_GPU = bool(os.environ.get("SPACES_ZERO_GPU"))
if ZERO_GPU:
    import spaces

    gpu = spaces.GPU(duration=60)
else:
    gpu = lambda fn: fn  # noqa: E731

CONTRACT_VERSION = 1
MODEL = os.environ.get("LAP_MODEL", "roma")
MINIMA_WEIGHTS = "https://github.com/LSXI7/storage/releases/download/MINIMA/"
MAX_SIDE = 4096  # refuse anything larger than LAP would send
MAX_MATCHES = 10_000
TOKEN = os.environ.get("LAP_TOKEN", "")
# RoMa only. "float16" or "float32". Default: float16 on CUDA, float32 elsewhere. On
# Apple GPUs, float16 halves the DINOv2 backbone's memory (the rest stays float32 there).
PRECISION = os.environ.get("LAP_PRECISION", "")

device = "cuda" if ZERO_GPU or torch.cuda.is_available() else "mps" if torch.backends.mps.is_available() else "cpu"
if device == "cuda":
    # RoMa inverts a kernel matrix per match. cuSOLVER's inverse has hit "illegal memory
    # access" errors on some PyTorch/CUDA builds (seen on Colab T4); MAGMA, also bundled
    # with PyTorch's CUDA builds, avoids that.
    torch.backends.cuda.preferred_linalg_library("magma")


def load_roma():
    from romatch import roma_outdoor

    model = roma_outdoor(
        device=device,
        weights=torch.hub.load_state_dict_from_url(MINIMA_WEIGHTS + "minima_roma.pth", map_location=device, weights_only=True),
        # Mixed precision only works on CUDA in RoMa; elsewhere it runs in float32.
        amp_dtype=torch.float16 if device == "cuda" and PRECISION != "float32" else torch.float32,
    )
    model.eval()
    if device == "mps" and PRECISION == "float16":
        half_precision_backbone(model)

    def match(source: Image.Image, target: Image.Image, max_matches: int):
        warp, certainty = model.match(source, target, device=device)
        matches, certainty = model.sample(warp, certainty, num=max_matches)
        (ws, hs), (wt, ht) = source.size, target.size
        ka, kb = model.to_pixel_coordinates(matches, hs, ws, ht, wt)
        # RoMa's pixel coordinates put pixel edges at integers; the contract puts centers there.
        return ka - 0.5, kb - 0.5, certainty

    return "minima-roma", match


def half_precision_backbone(model):
    """Apple GPUs: RoMa has no autocast there, so run just its DINOv2 backbone (the
    largest part) in float16, and hand its features back to the rest in float32."""
    holder = model.encoder.dinov2_vitl14  # a list, so RoMa can hide it from DDP
    dino = holder[0].to(device).half()
    forward = dino.forward_features

    def forward_features(x):
        out = forward(x.half())
        out["x_norm_patchtokens"] = out["x_norm_patchtokens"].float()
        return out

    dino.forward_features = forward_features
    holder[0] = dino


LOFTR_SIDE = 1024  # long edge LoFTR sees; MINIMA tests at 640, but more is more accurate here


def load_loftr():
    import copy

    import numpy as np
    from kornia.feature import LoFTR
    from kornia.feature.loftr.loftr import default_cfg

    config = copy.deepcopy(default_cfg)
    config["coarse"]["temp_bug_fix"] = True  # as MINIMA sets for its LoFTR weights
    config["match_coarse"]["thr"] = 0.2  # MINIMA's default
    state = torch.hub.load_state_dict_from_url(MINIMA_WEIGHTS + "minima_loftr.ckpt", map_location="cpu", weights_only=True)
    model = LoFTR(pretrained=None, config=config)
    model.load_state_dict({k.removeprefix("matcher."): v for k, v in state["state_dict"].items()}, strict=True)
    model.eval().to(device)

    def gray(im: Image.Image):
        """Grayscale, long edge LOFTR_SIDE, sides multiples of 8; and the scale back."""
        w, h = im.size
        s = LOFTR_SIDE / max(w, h)
        wn, hn = max(8, round(w * s) // 8 * 8), max(8, round(h * s) // 8 * 8)
        pixels = np.asarray(im.convert("L").resize((wn, hn), Image.BILINEAR), dtype=np.float32) / 255
        return torch.from_numpy(pixels)[None, None].to(device), torch.tensor([w / wn, h / hn], device=device)

    def match(source: Image.Image, target: Image.Image, max_matches: int):
        (a, sa), (b, sb) = gray(source), gray(target)
        out = model({"image0": a, "image1": b})
        conf = out["confidence"]
        keep = conf.argsort(descending=True)[:max_matches]
        # LoFTR's coordinates already put pixel centers at integers, like the contract.
        return out["keypoints0"][keep] * sa, out["keypoints1"][keep] * sb, conf[keep]

    return "minima-loftr", match


LOADERS = {"roma": load_roma, "loftr": load_loftr}
if MODEL not in LOADERS:
    raise SystemExit(f"LAP_MODEL must be one of {', '.join(LOADERS)}, not {MODEL!r}.")
PROVIDER, match_fn = LOADERS[MODEL]()


class ContractError(ValueError):
    pass


def read_image(path_or_file) -> Image.Image:
    im = Image.open(path_or_file)
    im = ImageOps.exif_transpose(im).convert("RGB")
    if max(im.size) > MAX_SIDE:
        raise ContractError(f"Images must be at most {MAX_SIDE} px on a side.")
    return im


def parse_options(options: str | None) -> int:
    try:
        o = json.loads(options or "{}")
    except json.JSONDecodeError as e:
        raise ContractError("options must be JSON.") from e
    if o.get("version", CONTRACT_VERSION) != CONTRACT_VERSION:
        raise ContractError(f"This endpoint speaks contract version {CONTRACT_VERSION}.")
    n = o.get("maxMatches", 5000)
    if not isinstance(n, (int, float)) or n != n:
        raise ContractError("options.maxMatches must be a number.")
    return max(1, min(MAX_MATCHES, int(n)))


@gpu
@torch.inference_mode()
def match_images(source: Image.Image, target: Image.Image, max_matches: int) -> dict:
    ka, kb, confidence = match_fn(source, target, max_matches)
    ka, kb, confidence = ka.cpu().tolist(), kb.cpu().tolist(), confidence.cpu().tolist()
    return {
        "version": CONTRACT_VERSION,
        "provider": PROVIDER,
        "sourceSize": list(source.size),
        "targetSize": list(target.size),
        "matches": [
            {"source": a, "target": b, "confidence": round(c, 4)} for a, b, c in zip(ka, kb, confidence)
        ],
    }


def authorized(header: str | None) -> bool:
    return not TOKEN or secrets.compare_digest(header or "", f"Bearer {TOKEN}")


def gradio_match(source_path: str, target_path: str, options: str, request: gr.Request) -> dict:
    if not authorized(request.headers.get("authorization")):
        raise gr.Error("A valid token is required: add it in LAP's matcher settings.")
    if not source_path or not target_path:
        raise gr.Error("Both images are required.")
    try:
        return match_images(read_image(source_path), read_image(target_path), parse_options(options))
    except ContractError as e:
        raise gr.Error(str(e)) from e


with gr.Blocks(title=f"LAP matching endpoint · {PROVIDER}") as demo:
    gr.Markdown(
        f"## LAP matching endpoint ({PROVIDER})\n"
        "Used by [LAP](https://github.com/wiki0831/lap-web)'s auto-align: in LAP, open the auto-align "
        "matcher settings and enter this Space. Images sent here are processed and not kept."
    )
    with gr.Row():
        src = gr.Image(type="filepath", label="Source (map)")
        tgt = gr.Image(type="filepath", label="Target (reference imagery)")
    opts = gr.Textbox(value=json.dumps({"version": CONTRACT_VERSION, "maxMatches": 5000}), label="Options (JSON)")
    out = gr.JSON(label="Correspondences")
    gr.Button("Match", variant="primary").click(gradio_match, [src, tgt, opts], out, api_name="match")


def http_app():
    """FastAPI app with the plain-HTTP contract at /lap/match and the Gradio UI at /."""
    from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
    from fastapi.middleware.cors import CORSMiddleware
    from fastapi.responses import JSONResponse

    app = FastAPI()
    # Bearer tokens, not cookies: any origin may call, as LAP runs from wherever it's hosted.
    app.add_middleware(
        CORSMiddleware,
        allow_origins=os.environ.get("LAP_ALLOWED_ORIGINS", "*").split(","),
        allow_methods=["GET", "POST"],
        allow_headers=["Authorization"],
    )

    def check(request: Request):
        if not authorized(request.headers.get("authorization")):
            raise HTTPException(401, "A valid bearer token is required.")

    @app.exception_handler(HTTPException)
    async def as_json(_, e: HTTPException):
        return JSONResponse({"error": e.detail}, status_code=e.status_code)

    @app.get("/lap/match")
    def health(request: Request):
        check(request)
        return {"version": CONTRACT_VERSION, "provider": PROVIDER}

    @app.post("/lap/match")
    def match(request: Request, source: UploadFile = File(...), target: UploadFile = File(...), options: str = Form("{}")):
        check(request)
        try:
            return match_images(read_image(source.file), read_image(target.file), parse_options(options))
        except ContractError as e:
            raise HTTPException(400, str(e)) from e
        except OSError as e:
            raise HTTPException(400, "Couldn't read an image.") from e

    return gr.mount_gradio_app(app, demo, path="/")


def warm_up():
    """One small match, so a broken GPU setup fails here, before any link is printed."""
    t0 = time.time()
    a = Image.effect_noise((640, 480), 60).convert("RGB")
    b = Image.effect_noise((800, 800), 60).convert("RGB")
    match_images(a, b, 100)
    precision = "" if MODEL != "roma" else ", " + (PRECISION or ("float16" if device == "cuda" else "float32"))
    print(f"Matcher {PROVIDER} ready on {device}{precision} (test match took {time.time() - t0:.1f} s).", flush=True)


if __name__ == "__main__":
    if not ZERO_GPU:
        warm_up()
    if os.environ.get("SPACE_ID"):
        demo.queue(max_size=16).launch()  # Spaces: Gradio API only (ZeroGPU needs its queue)
    elif os.environ.get("LAP_SHARE"):
        # Notebooks: a public *.gradio.live link to this machine, for as long as it runs.
        if not TOKEN:
            print("Warning: LAP_TOKEN is not set, so anyone with the share link can use this GPU.", flush=True)
        demo.queue(max_size=16).launch(share=True, show_api=True)
    else:
        import uvicorn

        host = os.environ.get("HOST", "0.0.0.0")
        if not TOKEN and host not in ("127.0.0.1", "localhost", "::1"):
            print(
                f"Warning: LAP_TOKEN is not set and the server listens on {host}, so anyone who can reach "
                "this machine can use it. Set LAP_TOKEN, or HOST=127.0.0.1 to accept only this computer.",
                flush=True,
            )
        demo.queue(max_size=16)
        uvicorn.run(http_app(), host=host, port=int(os.environ.get("PORT", 7860)))
