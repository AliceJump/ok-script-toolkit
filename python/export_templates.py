"""Generate private staging assets with the project's native ok-script exporter.

The IDE owns publishing, rollback, and enum updates. This process only snapshots
source images and calls the installed framework; it never imports project config.
"""

from __future__ import annotations

import argparse
import contextlib
import copy
import hashlib
import importlib
import json
import math
import os
from pathlib import Path, PureWindowsPath
import stat
import sys
import tempfile


_PACKED_DECODE_CACHE_BYTES = 128 * 1024 * 1024


class ExportRequestError(ValueError):
    """A request or its source snapshot is no longer safe to export."""


def _absolute_path(value, field):
    if not isinstance(value, str) or not value or not Path(value).is_absolute():
        raise ExportRequestError(f"{field} must be an absolute path")
    return Path(value)


def _inside(path, directory):
    try:
        common = os.path.commonpath((str(path), str(directory)))
        return os.path.normcase(common) == os.path.normcase(str(directory))
    except ValueError:  # Different Windows drives.
        return False


def _signature(value):
    return (value.st_dev, value.st_ino, value.st_mode, value.st_size,
            value.st_mtime_ns, value.st_ctime_ns, getattr(value, "st_birthtime_ns", None))


def _matches_open_file(path_info, descriptor_info):
    """Match the opened file without mixing Windows' two ctime meanings.

    Windows stat(path) and fstat(fd) can report creation time and change time
    respectively as st_ctime_ns. Compare their common fields here, then check
    each API's complete signature independently before and after reading.
    """
    if os.name != "nt":
        return _signature(path_info) == _signature(descriptor_info)
    common = ("st_dev", "st_ino", "st_mode", "st_size", "st_mtime_ns")
    if any(getattr(path_info, key) != getattr(descriptor_info, key) for key in common):
        return False
    path_birth = getattr(path_info, "st_birthtime_ns", None)
    descriptor_birth = getattr(descriptor_info, "st_birthtime_ns", None)
    return (path_birth is None or descriptor_birth is None
            or path_birth == descriptor_birth)


def _require_source_root(path, resolved, identity):
    if path.resolve(strict=True) != resolved:
        raise ExportRequestError("Source directory changed during export")
    current = path.stat()
    if (current.st_dev, current.st_ino) != identity or not stat.S_ISDIR(current.st_mode):
        raise ExportRequestError("Source directory changed during export")


def _snapshot_image(source_path, source_root, resolved_root, identity, destination, expected_hash):
    """Read the verified file descriptor once, retaining the exact source bytes."""
    _require_source_root(source_root, resolved_root, identity)
    resolved = source_path.resolve(strict=True)
    if not _inside(resolved, resolved_root) or resolved == resolved_root:
        raise ExportRequestError(f"Source image is outside sourceDirectory: {source_path.name}")
    before = source_path.stat()
    if not stat.S_ISREG(before.st_mode):
        raise ExportRequestError(f"Source image is not a regular file: {source_path.name}")
    digest = hashlib.sha256()
    with source_path.open("rb") as source, destination.open("xb") as target:
        opened = os.fstat(source.fileno())
        if not _matches_open_file(before, opened):
            raise ExportRequestError(f"Source image changed before reading: {source_path.name}")
        while block := source.read(1024 * 1024):
            digest.update(block)
            target.write(block)
        after = os.fstat(source.fileno())
    if (_signature(opened) != _signature(after)
            or source_path.resolve(strict=True) != resolved
            or _signature(source_path.stat()) != _signature(before)):
        raise ExportRequestError(f"Source image changed during export: {source_path.name}")
    _require_source_root(source_root, resolved_root, identity)
    actual_hash = digest.hexdigest()
    if expected_hash is not None and actual_hash != expected_hash.lower():
        raise ExportRequestError(f"Source image hash changed: {source_path.name}")
    return actual_hash


def _validate_data(data):
    if not isinstance(data, dict):
        raise ExportRequestError("data must be a COCO object")
    for name in ("images", "annotations", "categories"):
        if not isinstance(data.get(name), list) or not all(isinstance(item, dict) for item in data[name]):
            raise ExportRequestError(f"data.{name} must be an array of objects")
    identities = {}
    for name in ("images", "categories"):
        values = [item.get("id") for item in data[name]]
        if any(type(value) is not int for value in values) or len(set(values)) != len(values):
            raise ExportRequestError(f"data.{name} must have unique integer IDs")
        identities[name] = set(values)
    referenced = set()
    for annotation in data["annotations"]:
        image_id, category_id = annotation.get("image_id"), annotation.get("category_id")
        if (type(image_id) is not int or image_id not in identities["images"]
                or type(category_id) is not int or category_id not in identities["categories"]):
            raise ExportRequestError("Annotation references an unknown image or category")
        bbox = annotation.get("bbox")
        if (not isinstance(bbox, list) or len(bbox) != 4
                or any(type(value) not in (int, float) or not math.isfinite(value) for value in bbox)):
            raise ExportRequestError("Annotation bbox must contain four finite numbers")
        referenced.add(image_id)
    return referenced


def _validate_native_geometry(data, export_format):
    for annotation in data["annotations"]:
        x, y, width, height = annotation["bbox"]
        if export_format == "packed":
            output_width, output_height = round(width), round(height)
        else:
            output_width = round(x + width) - round(x)
            output_height = round(y + height) - round(y)
        if output_width <= 0 or output_height <= 0:
            raise ExportRequestError(
                f"Annotation {annotation.get('id', '<unknown>')} has non-positive area after native "
                f"{export_format} rounding; correct the source annotation before exporting")


def _native_exporter(export_format):
    # Match a normal project invocation, including editable/local ok-script.
    cwd = os.getcwd()
    if cwd not in sys.path:
        sys.path.insert(0, cwd)
    name = "generate_templates" if export_format == "split" else "compress_copy_coco"
    try:
        module = importlib.import_module("ok.feature.FeatureSet")
    except ImportError as exc:
        raise RuntimeError(f"Cannot load the project's ok-script exporter: {exc}") from exc
    exporter = getattr(module, name, None)
    if not callable(exporter):
        raise RuntimeError(f"The project's ok-script does not provide {name}")
    return exporter


def _encoded_image_fingerprint(path):
    """Hash a stable regular file; uncertainty is a cache miss, never a hit."""
    # A same-size rewrite can land after the last block was read without
    # advancing either stat clock (observed on Windows). Reopen and confirm
    # both bytes and identity before retaining or reusing decoded pixels.
    first = _read_image_fingerprint(path)
    if first is None or _read_image_fingerprint(path) != first:
        return None
    return first


def _read_image_fingerprint(path):
    try:
        before = path.stat()
        if not stat.S_ISREG(before.st_mode):
            return None
        digest = hashlib.sha256()
        with path.open("rb") as stream:
            opened = os.fstat(stream.fileno())
            if not _matches_open_file(before, opened):
                return None
            while block := stream.read(1024 * 1024):
                digest.update(block)
            after = os.fstat(stream.fileno())
        if (_signature(opened) != _signature(after)
                or _signature(path.stat()) != _signature(before)):
            return None
        return digest.hexdigest(), _signature(before)
    except OSError:
        return None


class _PackedDecodeCache:
    """Reuse bounded preflight pixels once, only for their verified native copy."""

    def __init__(self, sources, byte_limit):
        self.sources = {self._key(source): (self._key(alias), digest)
                        for source, (alias, digest) in sources.items()}
        self.remaining = max(0, byte_limit)
        self.entries = {}

    @staticmethod
    def _key(filename):
        return os.path.normcase(os.path.abspath(os.fsdecode(filename)))

    def read(self, filename, flags, decoder):
        key = self._key(filename)
        # The existing Unicode path adapter and the filename decoder are kept
        # distinct: reuse only when the same decoder route and flags apply.
        ascii_path = os.fsdecode(filename).isascii()
        entry = self.entries.pop(key, None)
        if entry is not None:
            digest, prior_flags, prior_ascii, image = entry
            self.remaining += image.nbytes
            if type(flags) is int and flags == prior_flags and ascii_path == prior_ascii:
                current = _encoded_image_fingerprint(Path(os.fsdecode(filename)))
                if current is not None and current[0] == digest:
                    # Ownership transfers to this caller. No cache entry or
                    # previously returned array can be changed through it.
                    return image

        source = self.sources.pop(key, None)
        before = None
        if (source is not None and source[0] not in self.entries
                and self.remaining > 0 and type(flags) is int):
            try:
                before = _signature(Path(os.fsdecode(filename)).stat())
            except OSError:
                pass
        image = decoder(filename, flags)
        if (before is not None and image is not None and image.size > 0
                and image.nbytes <= self.remaining):
            current = _encoded_image_fingerprint(Path(os.fsdecode(filename)))
            if current is not None and current == (source[1], before):
                # The snapshot digest comes from the guarded copy. Never reuse
                # an array that the preflight caller can subsequently mutate.
                retained = image.copy()
                self.entries[source[0]] = (source[1], flags, ascii_path, retained)
                self.remaining -= retained.nbytes
        return image

    def clear(self):
        self.entries.clear()
        self.sources.clear()


@contextlib.contextmanager
def _native_image_reader(packed_sources=None, cache_bytes=None):
    """Preserve OpenCV decoding flags while supporting Windows Unicode paths."""
    cv2 = importlib.import_module("cv2")
    numpy = importlib.import_module("numpy")
    original = cv2.imread
    cache = _PackedDecodeCache(
        packed_sources, _PACKED_DECODE_CACHE_BYTES if cache_bytes is None else cache_bytes
    ) if packed_sources else None

    def decode_image(filename, flags):
        value = os.fspath(filename)
        if os.fsdecode(value).isascii():
            return original(filename, flags)
        try:
            encoded = numpy.fromfile(value, dtype=numpy.uint8)
            return cv2.imdecode(encoded, flags) if encoded.size else None
        except (OSError, cv2.error):
            return None

    def read_image(filename, flags=cv2.IMREAD_COLOR):
        if cache is not None:
            return cache.read(filename, flags, decode_image)
        return decode_image(filename, flags)

    # This helper runs in its own process. Restore even on native failures so
    # direct callers and tests never retain a modified global OpenCV function.
    cv2.imread = read_image
    try:
        yield read_image
    finally:
        cv2.imread = original
        if cache is not None:
            cache.clear()


def _require_decodable_source(snapshot, filename, read_image):
    # Packed's native loop can skip unreadable images and still write a white
    # page. Use its exact default decoder before any output is generated.
    try:
        image = read_image(str(snapshot))
    except Exception as exc:
        raise ExportRequestError(f"Could not decode template source image: {filename}") from exc
    if image is None or image.size == 0:
        raise ExportRequestError(f"Could not decode template source image: {filename}")
    height, width = image.shape[:2]
    return width, height


def _previous_coco(value):
    """Keep usable page hints byte-for-byte; damaged old output is not source data."""
    if value is None:
        return None
    if not isinstance(value, str):
        raise ExportRequestError("previousCoco must be JSON text")
    try:
        data = json.loads(value)
    except ValueError:
        return None
    if not isinstance(data, dict) or not isinstance(data.get("images"), list):
        return None
    identities = set()
    for info in data["images"]:
        if (not isinstance(info, dict) or type(info.get("id")) is not int
                or info["id"] in identities or not isinstance(info.get("file_name"), str)
                or not info["file_name"]):
            return None
        identities.add(info["id"])
    return value


def export_templates(request):
    """Render one immutable request into an empty private output directory."""
    if not isinstance(request, dict) or request.get("format") not in ("split", "packed"):
        raise ExportRequestError("format must be split or packed")
    export_format = request["format"]
    source_root = _absolute_path(request.get("sourceDirectory"), "sourceDirectory")
    output = _absolute_path(request.get("outputDirectory"), "outputDirectory")
    resolved_root = source_root.resolve(strict=True)
    resolved_output = output.resolve()
    source_stat = source_root.stat()
    if not stat.S_ISDIR(source_stat.st_mode):
        raise ExportRequestError("sourceDirectory must be a directory")
    if _inside(resolved_root, resolved_output) or _inside(resolved_output, resolved_root):
        raise ExportRequestError("sourceDirectory and outputDirectory must not overlap")
    if output.is_symlink() or (output.exists() and (not output.is_dir() or any(output.iterdir()))):
        raise ExportRequestError("outputDirectory must be an empty private directory")
    data = copy.deepcopy(request.get("data"))
    referenced = _validate_data(data)
    _validate_native_geometry(data, export_format)
    # Publishing has always excluded unannotated screenshots. In particular,
    # native packed export returns early for zero annotations before filtering
    # its image records, so pass only the IDE's intended publication subset.
    data["images"] = [info for info in data["images"] if info["id"] in referenced]
    hashes = request.get("sourceHashes")
    if hashes is not None:
        if (not isinstance(hashes, dict)
                or any(not isinstance(value, str) or len(value) != 64
                       or any(char not in "0123456789abcdefABCDEF" for char in value)
                       for value in hashes.values())
                or any(str(image_id) not in hashes for image_id in referenced)):
            raise ExportRequestError("sourceHashes must include a SHA-256 for every referenced image")
    previous = _previous_coco(request.get("previousCoco"))

    exporter = _native_exporter(export_format)
    identity = source_stat.st_dev, source_stat.st_ino
    # The host owns this private parent and removes it after process termination.
    # A system-temp snapshot could leak full screenshots after a forced cancel.
    output.parent.mkdir(parents=True, exist_ok=True)
    # Flatten only this input copy: the native API resolves source images by
    # basename. Unique numbered names preserve nested, colliding source names.
    with tempfile.TemporaryDirectory(prefix="ok-toolkit-export-source-", dir=output.parent) as temporary:
        snapshot = Path(temporary)
        sources = []
        packed_sources = {}
        for index, info in enumerate(data["images"]):
            filename = info.get("file_name")
            if not isinstance(filename, str) or not filename:
                raise ExportRequestError("Every image must have a file_name")
            relative = Path(filename.replace("\\", "/"))
            if relative.is_absolute() or PureWindowsPath(filename).drive:
                raise ExportRequestError("Source image file_name must be relative to sourceDirectory")
            snapshot_name = f"image_{index:08d}{relative.suffix}"
            if info["id"] in referenced:
                expected = hashes.get(str(info["id"])) if hashes is not None else None
                digest = _snapshot_image(source_root / relative, source_root, resolved_root, identity,
                                         snapshot / snapshot_name, expected)
                sources.append((info, snapshot / snapshot_name, filename))
                if export_format == "packed":
                    packed_sources[snapshot / snapshot_name] = (output / "images" / snapshot_name, digest)
            info["file_name"] = snapshot_name
        with _native_image_reader(packed_sources) as read_image:
            if export_format == "packed":
                for info, image_path, filename in sources:
                    # Correct only objectively stale dimensions in this input
                    # copy; native packing trusts width/height from its COCO.
                    info["width"], info["height"] = _require_decodable_source(image_path, filename, read_image)
            coco_path = snapshot / "coco_annotations.json"
            coco_path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
            # Recheck just before native code can remove staging files.
            if output.resolve() != resolved_output or output.is_symlink():
                raise ExportRequestError("Output directory changed during export")
            if output.exists() and (not output.is_dir() or any(output.iterdir())):
                raise ExportRequestError("outputDirectory must be an empty private directory")
            output.mkdir(parents=True, exist_ok=True)
            if export_format == "packed" and previous is not None:
                (output / "coco_annotations.json").write_text(previous, encoding="utf-8")
            exporter(str(coco_path), str(output), str(snapshot), generate_label_enmu=None)
            if export_format == "packed":
                (output / "images").mkdir(exist_ok=True)

    files = []
    for path in output.rglob("*"):
        if path.is_symlink() or not _inside(path.resolve(), resolved_output):
            raise RuntimeError("Framework generated a file outside the private output directory")
        if path.is_file():
            relative = path.relative_to(output).as_posix()
            valid = (path.parent == output and path.suffix == ".png") if export_format == "split" else (
                relative == "coco_annotations.json" or (path.parent == output / "images" and path.suffix == ".png"))
            if not valid:
                raise RuntimeError(f"Framework generated an unexpected file: {relative}")
            files.append(relative)
    if export_format == "packed" and "coco_annotations.json" not in files:
        raise RuntimeError("Framework did not generate coco_annotations.json")
    return {"success": True, "format": export_format, "files": sorted(files)}


class _ArgumentParser(argparse.ArgumentParser):
    def error(self, message):
        raise ExportRequestError(message)


def main(argv=None):
    protocol_stdout = sys.stdout
    try:
        parser = _ArgumentParser(description=__doc__)
        parser.add_argument("--request", required=True)
        args = parser.parse_args(argv)
        request_path = _absolute_path(args.request, "request")
        with request_path.open(encoding="utf-8-sig") as stream:
            request = json.load(stream)
        with contextlib.redirect_stdout(sys.stderr):
            result = export_templates(request)
        exit_code = 0
    except Exception as exc:
        result = {"success": False, "error": str(exc)}
        exit_code = 1
    print(json.dumps(result, ensure_ascii=True, separators=(",", ":")), file=protocol_stdout, flush=True)
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
