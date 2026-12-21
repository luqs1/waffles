"""Serve a local Laya decision model over /v1/systemone for the context-sharing eval.

Laya (pip install laya) is an open, Jev-style decision model that runs on one
GPU or a CPU. This wraps its own server (laya.serve.create_app) around weights
already on disk, so nothing is downloaded and no text leaves the machine.

    LAYA_WEIGHTS=~/models/laya python laya-systemone.py            # :8765
    CONTEXT_SHARING_SYSTEMONE_URL=http://127.0.0.1:8765 \
    CONTEXT_SHARING_SYSTEMONE_MODEL=english bun run eval:context-sharing
"""
import os

os.environ.setdefault("HF_HUB_OFFLINE", "1")

import uvicorn  # noqa: E402
from laya import Router  # noqa: E402
from laya.serve import create_app  # noqa: E402

root = os.path.expanduser(os.environ.get("LAYA_WEIGHTS", "~/models/laya"))
router = Router(device=os.environ.get("LAYA_DEVICE", "cuda"),
                models={"english": root, "multilingual": os.path.join(root, "multilingual")})
router.preload(["english"])
uvicorn.run(create_app(router), host="127.0.0.1", port=int(os.environ.get("PORT", "8765")), log_level="warning")
