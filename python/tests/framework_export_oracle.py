"""Load pinned upstream export functions without ok-script's desktop imports.

The source is supplied by CI from ok-oldking/ok-script at FRAMEWORK_COMMIT.
No exporter implementation is copied into this repository: the real upstream
function ASTs execute with real OpenCV, NumPy, and Pillow dependencies.
"""

from __future__ import annotations

import ast
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import tempfile
import warnings


FRAMEWORK_COMMIT = "45fbe35cc169be313bd84295b99f81e1f8fa3475"
FRAMEWORK_SOURCE_SHA256 = "739eea0ee756f7c1ef4af694539ca4d38e687bcaecd52a70a41f1c9625c4f39d"
_FUNCTIONS = {
    "load_json", "un_fk_label_studio_path", "_parse_crop_filename", "_template_files",
    "crop_filename", "generate_templates", "compress_copy_coco", "compress_coco",
    "save_image_with_metadata",
}
_CONSTANTS = {"_CROP_PATTERN", "_INVALID_FILENAME_CHARS", "_RESERVED_FILENAME"}


class _Logger:
    def info(self, *_args, **_kwargs):
        pass

    debug = warning = error = info


def _unexpected_enum(*_args, **_kwargs):
    raise AssertionError("Native staging must not generate an enum")


def load_exports(source_path):
    import cv2
    import numpy as np
    from PIL import Image
    from PIL.PngImagePlugin import PngInfo

    source = Path(source_path).read_bytes()
    # Git on Windows can materialize CRLF; pin the source text, not checkout EOL.
    normalized = source.replace(b"\r\n", b"\n")
    if hashlib.sha256(normalized).hexdigest() != FRAMEWORK_SOURCE_SHA256:
        raise AssertionError(f"Expected FeatureSet.py from ok-script {FRAMEWORK_COMMIT}")
    parsed = ast.parse(source, filename=str(source_path))
    nodes = [node for node in parsed.body if (
        isinstance(node, ast.FunctionDef) and node.name in _FUNCTIONS
        or isinstance(node, ast.ClassDef) and node.name == "TemplateFormatError"
        or isinstance(node, ast.Assign) and any(
            isinstance(target, ast.Name) and target.id in _CONSTANTS for target in node.targets)
    )]
    found = {node.name for node in nodes if isinstance(node, ast.FunctionDef)}
    if found != _FUNCTIONS:
        raise AssertionError(f"Missing native functions: {_FUNCTIONS - found}")
    namespace = {
        "__name__": "framework_export_oracle", "json": json, "math": math, "os": os,
        "re": re, "shutil": shutil, "tempfile": tempfile, "warnings": warnings,
        "cv2": cv2, "np": np, "Image": Image, "PngInfo": PngInfo, "logger": _Logger(),
        "generate_label_enum": _unexpected_enum,
    }
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(source_path), "exec"), namespace)
    return namespace
