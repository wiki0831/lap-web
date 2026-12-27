---
title: LAP matching endpoint (MINIMA)
emoji: 🗺️
colorFrom: green
colorTo: gray
sdk: gradio
sdk_version: 5.47.2
python_version: "3.11"
app_file: app.py
pinned: false
license: mit
short_description: Matches maps to aerial imagery for LAP's auto-align
---

# LAP matching endpoint: MINIMA

A matching server for [LAP](https://github.com/wiki0831/lap-web)'s auto-align. You run it on
compute you choose and pay for. LAP sends it two images and gets back matching points:

1. the part of the map you chose to match (cut to it, with excluded areas blended away), and
2. reference imagery of the area around where you placed the map.

LAP does the rest on your device: rejecting bad matches, fitting the placement and
exporting. The server keeps nothing: images are matched and discarded.

The models are [MINIMA](https://github.com/LSXI7/MINIMA)'s. They were trained to match across
image types (photos, sketches, paintings, infrared and more), which makes them a good fit for
drawn trail maps against aerial imagery. Choose one with `LAP_MODEL`:

| `LAP_MODEL` | Model | Download | Memory | Speed | Error on a test warp |
|---|---|---|---|---|---|
| `roma` (default) | MINIMA-RoMa | 1.6 GB | about 3 GB | about 20 s on an M1 Pro, faster on a GPU | 0.2 px median |
| `loftr` | MINIMA-LoFTR | 46 MB | under 1 GB | about 3 s on an M1 Pro | 0.5 px median |

RoMa is the more robust on hard maps. LoFTR suits a computer without a GPU or with little
free memory, and is worth trying first on a laptop.

## Option A: free, on your own computer

Any computer with Python 3.11, ideally with a GPU (NVIDIA or Apple silicon); a GPU server you
rent works the same way:

```sh
git clone https://github.com/wiki0831/lap-web.git && cd lap-web/server/minima
python3.11 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
python app.py                         # MINIMA-RoMa, on port 7860
LAP_MODEL=loftr python app.py         # or the small MINIMA-LoFTR: try this first on a laptop
```

Add `LAP_TOKEN=choose-a-secret` in front when others can reach the machine, or `HOST=127.0.0.1` to
accept only this computer. Without either, the server prints a warning at startup.

On a Mac with Apple silicon, set `PYTORCH_ENABLE_MPS_FALLBACK=1`, and for RoMa also
`LAP_PRECISION=float16`. RoMa then needs about 2–3 GB of free memory; with less, macOS swaps it
out and matches slow to minutes. `LAP_MODEL=loftr` avoids that.

In LAP, open the gear next to **Auto-align**, choose **Your own matching endpoint**, type
**HTTP endpoint**, and enter `http://localhost:7860/lap/match` (or `https://your-host/lap/match`
on another machine, with its token). Browsers
treat a public site calling `localhost` specially: Chrome may ask you to allow access to
local devices, and Safari only allows HTTPS endpoints. Running LAP itself locally
(`npm run dev`) avoids both. `LAP_SHARE=1 python app.py` instead prints a public
`*.gradio.live` link, as in Option B.

Settings (environment variables):

| Variable | Meaning |
|---|---|
| `LAP_MODEL` | `roma` (default) or `loftr`; see above. |
| `LAP_TOKEN` | Require `Authorization: Bearer <token>` on matching calls. Unset: open to anyone who can reach it. Don't set it on a Hugging Face Space (that header carries the Hugging Face token there); make the Space private instead. |
| `LAP_PRECISION` | RoMa only. `float16` or `float32`. Default: `float16` on NVIDIA GPUs, `float32` elsewhere. On a Mac, `float16` halves the largest part of the model's memory and is about twice as fast (about 20 s per match on an M1 Pro, with accuracy unchanged in testing). Use `float32` on an NVIDIA GPU if `float16` fails. |
| `LAP_SHARE` | Serve through a temporary public `*.gradio.live` link instead of plain HTTP. |
| `LAP_ALLOWED_ORIGINS` | Comma-separated origins allowed to call `/lap/match` from a browser (CORS). Default `*`. |
| `HOST`, `PORT` | Where to listen. Default `0.0.0.0:7860`. |

The weights are downloaded on first start: for RoMa, MINIMA-RoMa (445 MB) and DINOv2 ViT-L
(1.2 GB); for LoFTR, MINIMA-LoFTR (46 MB).

## Option B: a Colab GPU (paid compute units)

[**Open the notebook in Colab**](https://colab.research.google.com/github/wiki0831/lap-web/blob/main/server/minima/colab.ipynb)
([colab.ipynb](colab.ipynb)).

1. Choose **Runtime → Change runtime type → T4 GPU**, then **Runtime → Run all**.
2. The notebook prints a link (`https://….gradio.live`) and a token. It takes a few minutes the
   first time, while it installs and downloads the model.
3. In LAP, open the gear next to **Auto-align** and choose **Your own matching endpoint**. Pick type
   **Gradio app**, then paste the link and the token.

This needs Colab compute units (Pay As You Go or a subscription), billed to your Google account.
Colab's free tier doesn't allow serving a web app from a notebook, which this does, and may end
such sessions. The link works while the notebook runs; Colab stops idle sessions after a while,
so run it again when LAP can't connect.

## Option C: a Hugging Face Space (needs PRO)

Hugging Face requires a PRO subscription to create Gradio Spaces. Whoever creates the Space
pays, so this suits someone who wants an always-on endpoint for themselves.

1. [Create a Space](https://huggingface.co/new-space) with the **Gradio** SDK, and upload
   `README.md`, `app.py` and `requirements.txt`. This README's header configures it.
2. Pick hardware:
   - **Paid GPU** (for example a T4): billed by the minute while the Space runs, whoever uses it.
     Set a sleep time so it stops when idle; LAP wakes it on the next auto-align.
   - **ZeroGPU** (shared GPUs, included with PRO): each call uses the daily GPU quota of the
     *caller*, when they send their Hugging Face token. Not yet tested with this app.
3. In LAP, choose type **Gradio app** and enter `your-name/your-space`. If the Space is private,
   add a Hugging Face token that can read it ([create one](https://huggingface.co/settings/tokens)).

## The contract (version 1)

Any server that follows this works with LAP, whatever model it runs.

**Request:** two image files, `source` (the map) and `target` (the reference imagery), and
`options`, a JSON string: `{"version": 1, "maxMatches": 5000}`.

- HTTP: `POST` multipart/form-data with fields `source`, `target`, `options`. `GET` on the same
  URL returns `{"version": 1, "provider": "..."}` as a health check.
- Gradio (a Space, a share link or any Gradio server): the endpoint `/match`, with inputs
  (source image, target image, options).

**Response:**

```json
{
  "version": 1,
  "provider": "minima-roma",
  "sourceSize": [1600, 1200],
  "targetSize": [2048, 2048],
  "matches": [{ "source": [120.5, 340.2], "target": [512.8, 230.1], "confidence": 0.95 }]
}
```

- Coordinates are pixels of the images as the server read them. The center of the top-left
  pixel is `(0, 0)`, and y points down. If the server resizes an image, it reports the size it
  used, and LAP scales the coordinates back.
- `confidence` (0 to 1) is optional.
- Return every match you have, including doubtful ones. LAP rejects the outliers itself.
- **Errors:** an HTTP status with `{"error": "message"}`. In Gradio, raise `gr.Error("message")`.
  LAP shows the message to the user.

## Licenses

This server's code is MIT, like LAP. The model weights are MINIMA's (Apache-2.0); RoMa is MIT,
DINOv2 is Apache-2.0, and LoFTR runs on kornia's implementation (Apache-2.0). The weights are
downloaded from their authors at startup, not redistributed here. MINIMA was trained on
MegaDepth-Syn, generated from the [MegaDepth](https://www.cs.cornell.edu/projects/megadepth/)
photos; check those terms if you redistribute the weights or use them commercially.

The reference imagery LAP sends you is USGS imagery (public domain), which covers the US.
