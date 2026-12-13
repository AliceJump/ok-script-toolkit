"""Native export protocol, source protection, and byte-for-byte framework tests.

Set OK_SCRIPT_FRAMEWORK_SOURCE to the pinned framework FeatureSet.py to require
real native-oracle coverage (with opencv-python-headless, NumPy, and Pillow).
"""

from __future__ import annotations

import base64
import contextlib
import copy
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from _test_tmp import make_tmp_dir

PYTHON_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PYTHON_DIR))
import export_templates as bridge


def snapshot(directory):
    return {path.relative_to(directory).as_posix(): path.read_bytes()
            for path in directory.rglob("*") if path.is_file()}


def stat_info(actual, **changes):
    fields = ("st_dev", "st_ino", "st_mode", "st_size", "st_mtime_ns", "st_ctime_ns")
    values = {key: getattr(actual, key) for key in fields}
    if hasattr(actual, "st_birthtime_ns"):
        values["st_birthtime_ns"] = actual.st_birthtime_ns
    return SimpleNamespace(**(values | changes))


class SnapshotSource:
    """An actual file with controlled path metadata and an optional read hook."""
    def __init__(self, path, stat_function, read_hook):
        self.path, self.stat, self.read_hook = path, stat_function, read_hook
        self.name = path.name

    def resolve(self, **kwargs):
        return self.path.resolve(**kwargs)

    @contextlib.contextmanager
    def open(self, *args, **kwargs):
        with self.path.open(*args, **kwargs) as stream:
            def read(size):
                block = stream.read(size)
                if block and self.read_hook is not None:
                    hook, self.read_hook = self.read_hook, None
                    hook()
                return block
            yield SimpleNamespace(fileno=stream.fileno, read=read)


class SnapshotStatTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(make_tmp_dir("native-export-stat"))
        self.source = self.root / "source.bin"
        self.data = b"original bytes for export snapshot"
        self.source.write_bytes(self.data)
        root_stat = self.root.stat()
        self.identity = root_stat.st_dev, root_stat.st_ino
        self.expected_hash = hashlib.sha256(self.data).hexdigest()

    @contextlib.contextmanager
    def windows(self, *, fd_change=None, path_change=None, read_hook=None, name="nt"):
        fd_calls = 0
        path_calls = 0

        def fd_stat(fd):
            nonlocal fd_calls
            fd_calls += 1
            value = stat_info(os.fstat(fd), st_ctime_ns=222, st_birthtime_ns=111)
            return fd_change(value, fd_calls) if fd_change else value

        def path_stat():
            nonlocal path_calls
            path_calls += 1
            value = stat_info(self.source.stat(), st_ctime_ns=111, st_birthtime_ns=111)
            return path_change(value, path_calls) if path_change else value

        # Do not change the process-wide os.name: pathlib must keep using the
        # real filesystem while only the bridge sees Windows stat semantics.
        class OSProxy:
            def __getattr__(self, key):
                return getattr(os, key)
        proxy = OSProxy()
        proxy.name, proxy.fstat = name, fd_stat
        with patch.object(bridge, "os", proxy):
            yield SnapshotSource(self.source, path_stat, read_hook)

    def copy_snapshot(self, source=None, expected_hash=None, destination="snapshot.bin"):
        target = self.root / destination
        bridge._snapshot_image(source if source is not None else self.source,
                               self.root, self.root.resolve(), self.identity, target,
                               self.expected_hash if expected_hash is None else expected_hash)
        return target.read_bytes()

    def test_windows_path_and_descriptor_ctimes_can_differ_for_unchanged_file(self):
        with self.windows() as source:
            self.assertEqual(self.copy_snapshot(source), self.data)
        self.assertEqual(self.source.read_bytes(), self.data)

    def test_real_platform_unchanged_file_copies_exact_bytes(self):
        self.assertEqual(self.copy_snapshot(), self.data)

    def test_opened_file_identity_size_and_mtime_must_match(self):
        for field in ("st_dev", "st_ino", "st_mode", "st_size", "st_mtime_ns"):
            with self.subTest(field=field):
                def change(value, _count):
                    return stat_info(value, **{field: getattr(value, field) + 1})
                with self.windows(fd_change=change) as source:
                    with self.assertRaisesRegex(bridge.ExportRequestError, "before reading"):
                        self.copy_snapshot(source, destination=field)

    def test_windows_birthtime_mismatch_rejects_opened_file(self):
        def change(value, _count):
            return stat_info(value, st_ctime_ns=111, st_birthtime_ns=333)
        with self.windows(fd_change=change) as source:
            with self.assertRaisesRegex(bridge.ExportRequestError, "before reading"):
                self.copy_snapshot(source)

    def test_windows_without_birthtime_still_accepts_unchanged_file(self):
        def without_birthtime(value, _count):
            del value.st_birthtime_ns
            return value
        with self.windows(fd_change=without_birthtime, path_change=without_birthtime) as source:
            self.assertEqual(self.copy_snapshot(source), self.data)

    def test_each_api_keeps_checking_ctime_and_birthtime_after_read(self):
        for api in ("fd", "path"):
            for field in ("st_ctime_ns", "st_birthtime_ns"):
                with self.subTest(api=api, field=field):
                    def change(value, count):
                        return stat_info(value, **{field: getattr(value, field) + (count > 1)})
                    with self.windows(**{api + "_change": change}) as source:
                        with self.assertRaisesRegex(bridge.ExportRequestError, "during export"):
                            self.copy_snapshot(source, destination=api + field)

    def test_real_same_size_edit_during_read_is_rejected(self):
        prior = self.source.stat()

        def edit():
            with self.source.open("r+b") as writer:
                writer.write(b"X" * len(self.data))
                writer.flush()
                os.fsync(writer.fileno())
            os.utime(self.source, ns=(prior.st_atime_ns, prior.st_mtime_ns + 1_000_000_000))

        with self.windows(read_hook=edit) as source:
            with self.assertRaisesRegex(bridge.ExportRequestError, "during export"):
                self.copy_snapshot(source)
        self.assertEqual(self.source.read_bytes(), b"X" * len(self.data))

    def test_expected_source_hash_is_still_enforced(self):
        with self.windows() as source:
            with self.assertRaisesRegex(bridge.ExportRequestError, "hash changed"):
                self.copy_snapshot(source, expected_hash="0" * 64)

    def test_other_platforms_still_compare_cross_api_ctime(self):
        with self.windows(name="posix") as source:
            with self.assertRaisesRegex(bridge.ExportRequestError, "before reading"):
                self.copy_snapshot(source)


class ExportContractTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(make_tmp_dir("native-export-contract"))
        self.source = self.root / "source"
        self.source.mkdir()
        self.output = self.root / "stage"
        self.source_image = self.source / "source.png"
        self.source_image.write_bytes(base64.b64decode(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII="))
        self.data = {"images": [{"id": 7, "file_name": "source.png", "width": 1, "height": 1}],
                     "categories": [{"id": 19, "name": "button"}],
                     "annotations": [{"id": 23, "image_id": 7, "category_id": 19, "bbox": [0, 0, 1, 1]}]}
        self.request = {"format": "split", "sourceDirectory": str(self.source),
                        "outputDirectory": str(self.output), "data": self.data}

    def reject(self, expected):
        before = snapshot(self.source)
        with self.assertRaisesRegex((bridge.ExportRequestError, ValueError, RuntimeError), expected):
            bridge.export_templates(self.request)
        self.assertEqual(snapshot(self.source), before)

    def test_source_and_output_overlap_rejected_before_native_import(self):
        for output in (self.source, self.source / "templates", self.root):
            with self.subTest(output=output):
                self.request["outputDirectory"] = str(output)
                with patch.object(bridge, "_native_exporter") as native:
                    self.reject("must not overlap")
                native.assert_not_called()

    def test_nonempty_output_is_never_cleared(self):
        self.output.mkdir()
        sentinel = self.output / "coco_annotations.json"
        sentinel.write_text("DO NOT DELETE", encoding="utf-8")
        self.reject("empty private directory")
        self.assertEqual(sentinel.read_text(), "DO NOT DELETE")

    def test_escape_from_source_is_rejected(self):
        other = self.root / "outside.png"
        other.write_bytes(self.source_image.read_bytes())
        for filename in ("../outside.png", str(other), "C:\\outside.png"):
            with self.subTest(filename=filename):
                self.data["images"][0]["file_name"] = filename
                with patch.object(bridge, "_native_exporter", return_value=lambda *_a, **_k: None):
                    self.reject("outside sourceDirectory|must be relative")

    def test_changed_source_hash_fails_without_invoking_native(self):
        self.request["sourceHashes"] = {"7": "0" * 64}
        with patch.object(bridge, "_native_exporter") as native:
            self.reject("hash changed")
        native.return_value.assert_not_called()
        self.assertFalse(self.output.exists())

    def test_incomplete_hash_set_fails(self):
        self.request["sourceHashes"] = {}
        self.reject("every referenced image")

    def test_path_replacement_during_copy_fails(self):
        original_stat = Path.stat
        original_fstat = os.fstat
        descriptor_reads = 0

        def descriptor_stat(fd):
            nonlocal descriptor_reads
            descriptor_reads += 1
            return original_fstat(fd)

        def swapped(path, *args, **kwargs):
            value = original_stat(path, *args, **kwargs)
            # resolve() uses a different number of stat calls on each platform;
            # replace path metadata only after the descriptor's final check.
            if path == self.source_image and descriptor_reads >= 2:
                return stat_info(value, st_mtime_ns=value.st_mtime_ns + 1)
            return value

        with patch.object(bridge, "_native_exporter"), patch.object(Path, "stat", swapped), \
                patch.object(os, "fstat", descriptor_stat):
            self.reject("changed during export")

    def test_source_symlink_outside_root_is_rejected(self):
        target = self.root / "outside.png"
        target.write_bytes(self.source_image.read_bytes())
        linked = self.source / "link.png"
        try:
            linked.symlink_to(target)
        except (OSError, NotImplementedError):
            self.skipTest("Symlink creation is unavailable")
        self.data["images"][0]["file_name"] = "link.png"
        with patch.object(bridge, "_native_exporter"):
            self.reject("outside sourceDirectory")

    def test_request_and_native_logs_do_not_pollute_stdout(self):
        request_file = self.root / "request.json"
        request_file.write_text(json.dumps(self.request), encoding="utf-8")

        def noisy_import(_format):
            print("framework import diagnostic")

            def render(_coco, output, _source, **kwargs):
                self.assertIsNone(kwargs["generate_label_enmu"])
                print("framework export diagnostic")
                (Path(output) / "button_1x1_0_0.png").write_bytes(b"PNG")
            return render

        stdout, stderr = io.StringIO(), io.StringIO()
        with patch.object(bridge, "_native_exporter", side_effect=noisy_import), \
                patch.object(bridge, "_native_image_reader", return_value=contextlib.nullcontext(None)), \
                patch.object(sys, "stdout", stdout), patch.object(sys, "stderr", stderr):
            exit_code = bridge.main(["--request", str(request_file)])
        self.assertEqual(exit_code, 0)
        self.assertEqual(json.loads(stdout.getvalue()), {
            "success": True, "format": "split", "files": ["button_1x1_0_0.png"]})
        self.assertIn("framework import diagnostic", stderr.getvalue())
        self.assertIn("framework export diagnostic", stderr.getvalue())

    def test_missing_api_is_an_explicit_error(self):
        with patch.object(bridge.importlib, "import_module", return_value=object()):
            self.reject("does not provide generate_templates")
        self.assertFalse(self.output.exists())

    def test_cli_error_is_json_and_nonzero(self):
        stdout = io.StringIO()
        with patch.object(sys, "stdout", stdout):
            result = bridge.main(["--request", "relative.json"])
        self.assertEqual(result, 1)
        payload = json.loads(stdout.getvalue())
        self.assertFalse(payload["success"])
        self.assertIn("absolute", payload["error"])

    def test_invalid_previous_paging_is_ignored_but_valid_text_is_retained(self):
        for value in ("{", "[]", "null", '{}', '{"images":null}', '{"images":[null]}',
                      '{"images":[{"id":1}]}', '{"images":[{"id":1,"file_name":3}]}'):
            with self.subTest(value=value):
                self.assertIsNone(bridge._previous_coco(value))
        previous = ' {"images": [{"id":17, "file_name":"images/8.png", "width":24, "height":18}]}\n'
        self.assertEqual(bridge._previous_coco(previous), previous)
        self.assertIsNone(bridge._previous_coco(None))

    def test_native_rounding_rejects_collapsed_geometry_without_changing_raw_bbox(self):
        self.data["annotations"][0]["bbox"] = [0.5, 0, 0.5, 1]
        original = copy.deepcopy(self.data)
        with self.assertRaisesRegex(bridge.ExportRequestError, "Annotation 23.*native packed.*source annotation"):
            bridge._validate_native_geometry(self.data, "packed")
        bridge._validate_native_geometry(self.data, "split")  # round(1) - round(.5) == 1.
        self.data["annotations"][0]["bbox"] = [0, 0, 0.5, 1]
        with self.assertRaisesRegex(bridge.ExportRequestError, "Annotation 23.*native split.*source annotation"):
            bridge._validate_native_geometry(self.data, "split")
        self.assertEqual(original["annotations"][0]["bbox"], [0.5, 0, 0.5, 1])
        self.assertEqual(self.data["annotations"][0]["bbox"], [0, 0, 0.5, 1])

    def test_forced_cancel_leaves_snapshots_only_in_the_host_owned_stage(self):
        private = self.root / "private-stage"
        private.mkdir()
        self.request["outputDirectory"] = str(private / "new")
        request_file = private / "request.json"
        request_file.write_text(json.dumps(self.request), encoding="utf-8")
        project = self.root / "cancel-project"
        package = project / "ok" / "feature"
        package.mkdir(parents=True)
        (package.parent / "__init__.py").write_text("", encoding="utf-8")
        (package / "__init__.py").write_text("", encoding="utf-8")
        (package / "FeatureSet.py").write_text(
            "from pathlib import Path\nimport time\n"
            "def generate_templates(_source, output, *_args, **_kwargs):\n"
            "    (Path(output) / 'started').write_text('ready')\n"
            "    time.sleep(60)\n", encoding="utf-8")
        # This test exercises process lifetime, not pixels; no image dependencies
        # are required for the ordinary protocol suite.
        (project / "cv2.py").write_text(
            "IMREAD_COLOR = 1\nerror = RuntimeError\ndef imread(*_args): return None\n", encoding="utf-8")
        (project / "numpy.py").write_text("", encoding="utf-8")
        source_before = snapshot(self.source)
        process = subprocess.Popen([sys.executable, str(PYTHON_DIR / "export_templates.py"),
                                    "--request", str(request_file)], cwd=project,
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8")
        try:
            started = private / "new" / "started"
            deadline = time.monotonic() + 5
            while not started.exists() and process.poll() is None and time.monotonic() < deadline:
                time.sleep(0.02)
            if not started.exists():
                process.kill()
                stdout, stderr = process.communicate(timeout=5)
                self.fail(f"Native cancellation fixture did not start: {stdout} {stderr}")
            sources = list(private.glob("ok-toolkit-export-source-*"))
            self.assertEqual(len(sources), 1)
            self.assertEqual((sources[0] / "image_00000000.png").read_bytes(), self.source_image.read_bytes())
            process.kill()
            process.communicate(timeout=5)
            self.assertNotEqual(process.returncode, 0)
            self.assertTrue(sources[0].exists(), "SIGKILL bypasses Python's normal TemporaryDirectory cleanup")
            shutil.rmtree(private)  # The host's existing finally owns this directory.
            self.assertFalse(sources[0].exists())
            self.assertEqual(snapshot(self.source), source_before)
        finally:
            if process.poll() is None:
                process.kill()
            process.communicate(timeout=5)


class PackedDecodeCacheTest(unittest.TestCase):
    class Pixels:
        """Mutable decoder result for cache contracts without image dependencies."""
        def __init__(self, data):
            self.data = bytearray(data)
            self.size = self.nbytes = len(data)

        def copy(self):
            return PackedDecodeCacheTest.Pixels(self.data)

    def setUp(self):
        self.root = Path(make_tmp_dir("packed-decode-cache"))
        self.calls = []

    def pair(self, name="one", data=b"1234"):
        source, alias = self.root / f"source-{name}.png", self.root / f"native-{name}.png"
        source.write_bytes(data)
        alias.write_bytes(data)
        return source, alias, hashlib.sha256(data).hexdigest()

    def decode(self, filename, flags):
        self.calls.append((filename, flags))
        data = Path(filename).read_bytes()
        return None if data == b"bad!" else self.Pixels(data)

    def test_pixels_are_isolated_and_alias_is_consumed_only_once(self):
        source, alias, digest = self.pair()
        cache = bridge._PackedDecodeCache({source: (alias, digest)}, 4)
        preflight = cache.read(source, 1, self.decode)
        preflight.data[0] = 0
        reused = cache.read(alias, 1, self.decode)
        self.assertEqual(reused.data, b"1234")
        self.assertEqual(len(self.calls), 1)
        reused.data[0] = 0
        self.assertEqual(cache.read(alias, 1, self.decode).data, b"1234")
        self.assertEqual(len(self.calls), 2)
        # A later source read cannot arm the same alias for another reuse.
        cache.read(source, 1, self.decode)
        cache.read(alias, 1, self.decode)
        self.assertEqual(len(self.calls), 4)

    def test_same_size_and_mtime_cannot_hide_changed_encoded_bytes(self):
        source, alias, digest = self.pair()
        cache = bridge._PackedDecodeCache({source: (alias, digest)}, 4)
        cache.read(source, 1, self.decode)
        before = alias.stat()
        alias.write_bytes(b"5678")
        os.utime(alias, ns=(before.st_atime_ns, before.st_mtime_ns))
        self.assertEqual(alias.stat().st_size, before.st_size)
        self.assertEqual(alias.stat().st_mtime_ns, before.st_mtime_ns)
        self.assertEqual(cache.read(alias, 1, self.decode).data, b"5678")
        self.assertEqual(len(self.calls), 2)

    def test_unknown_path_and_changed_flags_use_original_decoder(self):
        for flags in (0, True):
            with self.subTest(flags=flags):
                self.calls.clear()
                source, alias, digest = self.pair()
                cache = bridge._PackedDecodeCache({source: (alias, digest)}, 4)
                cache.read(source, 1, self.decode)
                unknown = self.root / "unknown.png"
                unknown.write_bytes(b"1234")
                cache.read(unknown, 1, self.decode)
                cache.read(alias, flags, self.decode)
                cache.read(alias, 1, self.decode)
                self.assertEqual(len(self.calls), 4)
                self.assertIs(self.calls[2][1], flags)

    def test_fixed_budget_retains_first_images_without_lru_thrashing(self):
        pairs = [self.pair(str(index)) for index in range(3)]
        for budget, saved in ((0, 0), (3, 0), (4, 1), (8, 2), (12, 3)):
            with self.subTest(budget=budget):
                self.calls.clear()
                cache = bridge._PackedDecodeCache(
                    {source: (alias, digest) for source, alias, digest in pairs}, budget)
                for source, _alias, _digest in pairs:
                    cache.read(source, 1, self.decode)
                # Read the uncached tail first: it must not evict saved entries.
                for _source, alias, _digest in reversed(pairs):
                    self.assertEqual(cache.read(alias, 1, self.decode).data, b"1234")
                self.assertEqual(len(self.calls), 6 - saved)

    def test_snapshot_change_before_or_during_decode_is_not_cached(self):
        for during in (False, True):
            with self.subTest(during=during):
                self.calls.clear()
                source, alias, digest = self.pair()
                cache = bridge._PackedDecodeCache({source: (alias, digest)}, 4)
                if not during:
                    source.write_bytes(b"5678")

                def decoder(filename, flags):
                    value = self.decode(filename, flags)
                    if during:
                        source.write_bytes(b"5678")
                    return value

                cache.read(source, 1, decoder)
                alias.write_bytes(b"5678")
                self.assertEqual(cache.read(alias, 1, self.decode).data, b"5678")
                self.assertEqual(len(self.calls), 2)

    def test_decode_failure_and_clear_never_serve_retained_pixels(self):
        source, alias, digest = self.pair()
        cache = bridge._PackedDecodeCache({source: (alias, digest)}, 4)
        cache.read(source, 1, self.decode)
        alias.write_bytes(b"bad!")
        self.assertIsNone(cache.read(alias, 1, self.decode))
        self.assertEqual(len(self.calls), 2)
        source, alias, digest = self.pair("clear")
        cache = bridge._PackedDecodeCache({source: (alias, digest)}, 4)
        cache.read(source, 1, self.decode)
        cache.clear()
        cache.read(alias, 1, self.decode)
        self.assertEqual(len(self.calls), 4)
        source, alias, digest = self.pair("corrupt", b"bad!")
        cache = bridge._PackedDecodeCache({source: (alias, digest)}, 4)
        self.assertIsNone(cache.read(source, 1, self.decode))
        self.assertIsNone(cache.read(alias, 1, self.decode))
        self.assertEqual(len(self.calls), 6)

    def test_same_tick_rewrite_during_alias_hash_cannot_serve_stale_pixels(self):
        source, alias, digest = self.pair()
        cache = bridge._PackedDecodeCache({source: (alias, digest)}, 4)
        cache.read(source, 1, self.decode)
        # Simulate a filesystem where both stat APIs report the same metadata
        # throughout a same-size rewrite. The read and the write are real.
        frozen = alias.stat()
        changing = SnapshotSource(alias, lambda: frozen, lambda: alias.write_bytes(b"5678"))
        with patch.object(bridge, "Path", return_value=changing), patch.object(bridge.os, "fstat", return_value=frozen):
            pixels = cache.read(alias, 1, self.decode)
        self.assertEqual(alias.read_bytes(), b"5678")
        self.assertEqual(pixels.data, b"5678")
        self.assertEqual(self.calls, [(source, 1), (alias, 1)])

    def test_unstable_or_nonregular_fingerprint_is_a_cache_miss(self):
        source, _alias, _digest = self.pair()
        self.assertIsNone(bridge._encoded_image_fingerprint(self.root))
        changing = SnapshotSource(source, source.stat, lambda: source.write_bytes(b"5678"))
        self.assertIsNone(bridge._encoded_image_fingerprint(changing))


@unittest.skipUnless(os.environ.get("OK_SCRIPT_FRAMEWORK_SOURCE"), "Native oracle source not configured")
class NativeExportTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from framework_export_oracle import load_exports
        cls.oracle = load_exports(os.environ["OK_SCRIPT_FRAMEWORK_SOURCE"])
        cls.cv2, cls.np, cls.Image = cls.oracle["cv2"], cls.oracle["np"], cls.oracle["Image"]

    def setUp(self):
        self.root = Path(make_tmp_dir("native-export-oracle"))
        self.source = self.root / "source"
        self.source.mkdir()
        self.project = self.root / "project"
        module_dir = self.project / "ok" / "feature"
        module_dir.mkdir(parents=True)
        (module_dir.parent / "__init__.py").write_text("", encoding="utf-8")
        (module_dir / "__init__.py").write_text("", encoding="utf-8")
        (module_dir / "FeatureSet.py").write_text(
            "import os, sys\n"
            f"sys.path.insert(0, {str(Path(__file__).parent)!r})\n"
            "from framework_export_oracle import load_exports\n"
            "globals().update(load_exports(os.environ['OK_SCRIPT_FRAMEWORK_SOURCE']))\n"
            "print('native framework import diagnostic')\n", encoding="utf-8")
        # An accidental config import in the production helper must fail.
        (self.project / "src").mkdir()
        (self.project / "src" / "__init__.py").write_text("", encoding="utf-8")
        (self.project / "src" / "config.py").write_text("raise AssertionError('project config imported')\n", encoding="utf-8")
        self.data = {"images": [], "categories": [], "annotations": [],
                     "info": {"description": "保留原始元数据", "version": "fixture"}}
        self.sequence = 0

    def add_image(self, image_id, filename=None, size=(24, 18), color=None, boxes=None):
        width, height = size
        filename = filename or f"source-{image_id}.png"
        path = self.source / filename
        path.parent.mkdir(parents=True, exist_ok=True)
        if color is None:
            pixels = self.np.arange(width * height * 3, dtype=self.np.uint8).reshape(height, width, 3)
            pixels = (pixels.astype(self.np.uint16) + image_id * 17).astype(self.np.uint8)
        else:
            pixels = self.np.full((height, width, 3), color, dtype=self.np.uint8)
        self.assertTrue(self.cv2.imwrite(str(path), pixels))
        self.data["images"].append({"id": image_id, "file_name": filename,
                                    "width": width, "height": height, "license": 2})
        if boxes is None:
            boxes = [(f"button_{image_id}", [1, 2, 4, 5])]
        for name, bbox in boxes:
            category_id = 100 + len(self.data["categories"]) * 7
            self.data["categories"].append({"id": category_id, "name": name, "supercategory": "ui"})
            self.data["annotations"].append({"id": 500 + len(self.data["annotations"]) * 3,
                                              "image_id": image_id, "category_id": category_id,
                                              "bbox": bbox, "area": bbox[2] * bbox[3],
                                              "iscrowd": 0, "custom": "preserved"})
        return pixels

    def run_bridge(self, export_format, previous=None, expected_error=None, hashes=None):
        self.sequence += 1
        output = self.root / f"stage-{self.sequence}"
        request = {"format": export_format, "sourceDirectory": str(self.source),
                   "outputDirectory": str(output), "data": self.data, "previousCoco": previous}
        if hashes is not None:
            request["sourceHashes"] = hashes
        path = self.root / f"request-{self.sequence}.json"
        path.write_text(json.dumps(request, ensure_ascii=False), encoding="utf-8")
        before = snapshot(self.source)
        result = subprocess.run([sys.executable, str(PYTHON_DIR / "export_templates.py"), "--request", str(path)],
                                cwd=self.project, capture_output=True, text=True, encoding="utf-8", timeout=30)
        self.assertEqual(snapshot(self.source), before)
        payload = json.loads(result.stdout)
        if expected_error:
            self.assertNotEqual(result.returncode, 0, result.stderr)
            self.assertFalse(payload["success"])
            self.assertIn(expected_error, payload["error"])
        else:
            self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
            self.assertTrue(payload["success"])
            self.assertEqual(payload["files"], sorted(snapshot(output)))
            self.assertIn("native framework import diagnostic", result.stderr)
        return output

    def native_reference(self, export_format, previous=None):
        self.sequence += 1
        source = self.root / f"reference-source-{self.sequence}"
        output = self.root / f"reference-output-{self.sequence}"
        source.mkdir()
        output.mkdir()
        data = copy.deepcopy(self.data)
        used = {annotation["image_id"] for annotation in data["annotations"]}
        data["images"] = [info for info in data["images"] if info["id"] in used]
        for info in data["images"]:
            original = self.source / info["file_name"]
            filename = f"oracle_{info['id']}{original.suffix}"
            if info["id"] in used:
                (source / filename).write_bytes(original.read_bytes())
            info["file_name"] = filename
        coco = source / "coco_annotations.json"
        coco.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        if export_format == "packed" and previous is not None:
            (output / "coco_annotations.json").write_text(previous, encoding="utf-8")
        name = "generate_templates" if export_format == "split" else "compress_copy_coco"
        self.oracle[name](str(coco), str(output), str(source), generate_label_enmu=None)
        return output

    def assert_native_bytes(self, export_format, previous=None):
        result = self.run_bridge(export_format, previous)
        expected = self.native_reference(export_format, previous)
        self.assertEqual(snapshot(result), snapshot(expected))
        return result

    def read_coco(self, output):
        return json.loads((output / "coco_annotations.json").read_text(encoding="utf-8"))

    def test_split_native_bytes_metadata_nested_names_box_and_repeat(self):
        self.add_image(17, "nested/same.png", boxes=[("保存_a", [3, 4, 5, 6])])
        self.add_image(29, "other/same.png", boxes=[("box_area", [9, 8, 4, 3])])
        original_data = copy.deepcopy(self.data)
        first = self.assert_native_bytes("split")
        self.assertEqual(self.data, original_data)
        self.assertEqual(snapshot(first), snapshot(self.assert_native_bytes("split")))
        for path in first.glob("*.png"):
            with self.Image.open(path) as image:
                self.assertEqual(image.mode, "RGB")
                self.assertEqual(image.info, {"ok_compressed": "1", "Author": "ok_compress",
                                              "Description": "This is a sample image"})
                if path.name.startswith("box_"):
                    self.assertTrue(self.np.all(self.np.array(image) == 255))

    def test_split_hash_verified_rgba_and_16bit_sources_match_native(self):
        self.add_image(17, "alpha.png", boxes=[("alpha_feature", [3, 4, 5, 6])])
        self.add_image(29, "gray.png", boxes=[("gray_feature", [2, 3, 5, 6])])
        rgba = self.np.arange(24 * 18 * 4, dtype=self.np.uint8).reshape(18, 24, 4)
        rgba[:, :, 3] = 0
        self.Image.fromarray(rgba).save(self.source / "alpha.png")
        gray = self.np.arange(24 * 18, dtype=self.np.uint16).reshape(18, 24) * 151
        self.Image.fromarray(gray).save(self.source / "gray.png")
        hashes = {str(info["id"]): hashlib.sha256((self.source / info["file_name"]).read_bytes()).hexdigest()
                  for info in self.data["images"]}
        result = self.run_bridge("split", hashes=hashes)
        self.assertEqual(snapshot(result), snapshot(self.native_reference("split")))

    def test_packed_native_bytes_ids_nested_collisions_and_original_coordinates(self):
        first_pixels = self.add_image(17, "nested/same.png", boxes=[("one", [1, 2, 4, 5])])
        self.add_image(29, "other/same.png", boxes=[("two", [10, 3, 4, 5])])
        result = self.assert_native_bytes("packed")
        data = self.read_coco(result)
        self.assertEqual([image["id"] for image in data["images"]], [17, 29])
        self.assertEqual(data["annotations"], self.data["annotations"])
        self.assertEqual(data["info"], self.data["info"])
        self.assertEqual(data["images"][0]["file_name"], data["images"][1]["file_name"])
        self.assertEqual(data["images"][0]["file_name"], "images/0.png")
        output_pixels = self.cv2.imread(str(result / data["images"][0]["file_name"]))
        self.np.testing.assert_array_equal(output_pixels[2:7, 1:5], first_pixels[2:7, 1:5])

    def test_packed_cache_budgets_reduce_real_decodes_with_identical_native_bytes(self):
        for image_id in (17, 29, 41):
            self.add_image(image_id)
        expected = snapshot(self.native_reference("packed"))
        source_before = snapshot(self.source)
        original_data = copy.deepcopy(self.data)
        image_bytes = 24 * 18 * 3
        for budget, decodes in ((0, 6), (image_bytes, 5), (3 * image_bytes, 3)):
            with self.subTest(budget=budget):
                output = self.root / f"cache-budget-{budget}"
                with patch.object(bridge, "_PACKED_DECODE_CACHE_BYTES", budget), \
                        patch.object(bridge, "_native_exporter", return_value=self.oracle["compress_copy_coco"]), \
                        patch.object(self.cv2, "imread", wraps=self.cv2.imread) as imread, \
                        patch.object(self.cv2, "imdecode", wraps=self.cv2.imdecode) as imdecode:
                    bridge.export_templates({"format": "packed", "sourceDirectory": str(self.source),
                                             "outputDirectory": str(output), "data": self.data})
                    self.assertEqual(imread.call_count + imdecode.call_count, decodes)
                self.assertEqual(snapshot(output), expected)
                self.assertEqual(snapshot(self.source), source_before)
                self.assertEqual(self.data, original_data)

    def test_packed_cache_redecodes_changed_real_png_with_same_size_and_mtime(self):
        source, alias = self.root / "snapshot.png", self.root / "native-copy.png"
        original = self.np.full((8, 8, 3), 23, dtype=self.np.uint8)
        replacement = self.np.full((8, 8, 3), 197, dtype=self.np.uint8)

        def encoded(pixels):
            buffer = io.BytesIO()
            self.Image.fromarray(pixels).save(buffer, format="PNG", compress_level=0)
            return buffer.getvalue()

        before_bytes, after_bytes = encoded(original), encoded(replacement)
        self.assertEqual(len(before_bytes), len(after_bytes))
        source.write_bytes(before_bytes)
        alias.write_bytes(before_bytes)
        before_stat = alias.stat()
        sources = {source: (alias, hashlib.sha256(before_bytes).hexdigest())}
        with bridge._native_image_reader(sources, cache_bytes=original.nbytes) as reader:
            self.np.testing.assert_array_equal(reader(str(source)), original)
            alias.write_bytes(after_bytes)
            os.utime(alias, ns=(before_stat.st_atime_ns, before_stat.st_mtime_ns))
            self.assertEqual(alias.stat().st_mtime_ns, before_stat.st_mtime_ns)
            self.np.testing.assert_array_equal(reader(str(alias)), replacement)

    def test_packed_overlap_different_sources_separates_pages_but_same_source_stays(self):
        self.add_image(5, boxes=[("one", [1, 2, 5, 5]), ("overlap_same", [3, 3, 5, 5])])
        self.add_image(9, boxes=[("overlap_other", [2, 2, 5, 5])])
        result = self.assert_native_bytes("packed")
        data = self.read_coco(result)
        self.assertEqual(len({image["file_name"] for image in data["images"]}), 2)
        self.assertEqual([ann["image_id"] for ann in data["annotations"]], [5, 5, 9])

    def test_packed_multiple_nonoverlapping_sources_share_page_and_resolutions_separate(self):
        for image_id, x in ((33, 1), (2, 7), (18, 13)):
            self.add_image(image_id, boxes=[(f"feature_{image_id}", [x, 2, 4, 4])])
        self.add_image(45, size=(30, 24))
        self.add_image(99, boxes=[])
        result = self.assert_native_bytes("packed")
        data = self.read_coco(result)
        paths = {image["id"]: image["file_name"] for image in data["images"]}
        self.assertEqual(paths[33], paths[2])
        self.assertEqual(paths[2], paths[18])
        self.assertNotEqual(paths[45], paths[18])
        self.assertNotIn(99, paths)
        self.assertEqual(len(list((result / "images").glob("*.png"))), 2)

    def test_packed_fractional_python_round_and_box_white(self):
        self.add_image(11, color=25, boxes=[("decimal", [2.5, 3.5, 4.5, 5.5]),
                                          ("box_region", [12, 10, 4, 4])])
        result = self.assert_native_bytes("packed")
        data = self.read_coco(result)
        self.assertEqual(data["annotations"][0]["bbox"], [2, 4, 4, 6])
        self.assertEqual(data["annotations"][0]["area"], 24)
        pixels = self.cv2.imread(str(result / data["images"][0]["file_name"]))
        self.assertTrue(self.np.all(pixels[10:14, 12:16] == 255))

    def test_packed_previous_page_assignments_insertion_repeat_and_delete(self):
        self.add_image(10)
        self.add_image(20, size=(30, 24))
        initial = self.assert_native_bytes("packed")
        old_coco = (initial / "coco_annotations.json").read_text(encoding="utf-8")
        old_paths = {image["id"]: image["file_name"] for image in self.read_coco(initial)["images"]}
        self.add_image(30)
        added = self.assert_native_bytes("packed", old_coco)
        added_coco = (added / "coco_annotations.json").read_text(encoding="utf-8")
        paths = {image["id"]: image["file_name"] for image in self.read_coco(added)["images"]}
        self.assertEqual({key: paths[key] for key in old_paths}, old_paths)
        self.assertEqual(paths[30], "images/2.png")
        for path in old_paths.values():
            self.assertEqual((initial / path).read_bytes(), (added / path).read_bytes())
        self.assertEqual(snapshot(added), snapshot(self.assert_native_bytes("packed", added_coco)))
        self.data["images"] = [image for image in self.data["images"] if image["id"] != 30]
        self.data["annotations"] = [ann for ann in self.data["annotations"] if ann["image_id"] != 30]
        removed = self.assert_native_bytes("packed", added_coco)
        self.assertFalse((removed / paths[30]).exists())

    def test_empty_packed_dataset_generates_json_and_empty_images(self):
        result = self.assert_native_bytes("packed")
        self.assertTrue((result / "images").is_dir())
        self.assertEqual(self.read_coco(result), self.data)

    def test_unannotated_source_is_not_published_for_an_empty_selection(self):
        self.add_image(7, boxes=[])
        original = copy.deepcopy(self.data)
        result = self.assert_native_bytes("packed")
        self.assertEqual(self.read_coco(result)["images"], [])
        self.assertEqual(list((result / "images").iterdir()), [])
        self.assertEqual(self.data, original)

    def test_real_hash_failure_and_native_failure_leave_published_data_intact(self):
        self.add_image(7)
        published = self.assert_native_bytes("split")
        before = snapshot(published)
        failed = self.run_bridge("split", expected_error="hash changed", hashes={"7": "f" * 64})
        self.assertFalse(failed.exists())
        self.data["annotations"][0]["bbox"] = [23, 17, 5, 5]
        self.run_bridge("split", expected_error="Invalid feature geometry")
        self.assertEqual(snapshot(published), before)

    def test_corrupt_packed_source_fails_instead_of_publishing_native_white_page(self):
        self.add_image(7)
        published = self.assert_native_bytes("packed")
        before = snapshot(published)
        image = self.source / "source-7.png"
        image.write_bytes(image.read_bytes()[:33])  # Valid dimensions, missing PNG image data.
        hashes = {"7": hashlib.sha256(image.read_bytes()).hexdigest()}
        # This is the upstream failure mode: known dimensions let it silently
        # retain annotations and write a completely white packed canvas.
        native = self.native_reference("packed")
        native_data = self.read_coco(native)
        self.assertEqual(len(native_data["annotations"]), 1)
        white = self.cv2.imread(str(native / native_data["images"][0]["file_name"]))
        self.assertTrue(self.np.all(white == 255))
        failed = self.run_bridge("packed", expected_error="Could not decode template source image", hashes=hashes)
        self.assertFalse(failed.exists())
        self.assertEqual(snapshot(published), before)

    def test_invalid_previous_packed_output_can_be_regenerated(self):
        self.add_image(7, boxes=[("box_area", [1, 2, 4, 5])])
        fresh = self.native_reference("packed")
        for previous in ("{", '{"images":[null]}'):
            with self.subTest(previous=previous):
                result = self.run_bridge("packed", previous=previous)
                self.assertEqual(snapshot(result), snapshot(fresh))
                pixels = self.cv2.imread(str(result / self.read_coco(result)["images"][0]["file_name"]))
                self.assertTrue(self.np.all(pixels == 255), "A valid box_ source still exports white pixels")

    def test_packed_uses_actual_dimensions_without_rewriting_source_metadata(self):
        self.add_image(7, size=(10, 10))
        self.data["images"][0].update(width=20, height=20)
        source_json = self.source / "coco_annotations.json"
        source_json.write_text(json.dumps(self.data), encoding="utf-8")
        original = copy.deepcopy(self.data)
        result = self.run_bridge("packed")
        self.assertEqual(self.data, original)
        output_info = self.read_coco(result)["images"][0]
        self.assertEqual((output_info["width"], output_info["height"]), (10, 10))
        pixels = self.cv2.imread(str(result / output_info["file_name"]))
        self.assertEqual(pixels.shape[:2], (10, 10))
        self.data["images"][0].update(width=10, height=10)
        self.assertEqual(snapshot(result), snapshot(self.native_reference("packed")))
        self.assertEqual(json.loads(source_json.read_text()), original)

    def test_half_pixel_packed_bbox_is_rejected_instead_of_silently_becoming_one_pixel(self):
        self.add_image(7, boxes=[("half_pixel", [0, 0, 0.5, 2])])
        native = self.native_reference("packed")
        self.assertEqual(self.read_coco(native)["annotations"][0]["bbox"], [0, 0, 0, 2])
        failed = self.run_bridge("packed", expected_error="Annotation 500 has non-positive area after native packed rounding")
        self.assertFalse(failed.exists())
        self.assertEqual(self.data["annotations"][0]["bbox"], [0, 0, 0.5, 2])

    def test_unicode_path_adapter_uses_same_decoder_and_restores_global_binding(self):
        expected = self.add_image(7)
        unicode_path = self.source / "原图.png"
        unicode_path.write_bytes((self.source / "source-7.png").read_bytes())
        original = self.cv2.imread

        def ascii_only(filename, flags=self.cv2.IMREAD_COLOR):
            return original(filename, flags) if os.fsdecode(filename).isascii() else None

        with patch.object(self.cv2, "imread", ascii_only):
            with bridge._native_image_reader() as reader:
                self.np.testing.assert_array_equal(reader(str(unicode_path)), expected)
                self.assertIs(self.cv2.imread, reader)
            self.assertIs(self.cv2.imread, ascii_only)
            with self.assertRaisesRegex(RuntimeError, "fixture native error"):
                with bridge._native_image_reader():
                    raise RuntimeError("fixture native error")
            self.assertIs(self.cv2.imread, ascii_only)

    def test_unicode_staging_matches_native_with_simulated_windows_imread_failure(self):
        # Windows TEMP can itself contain a non-ASCII username. The unmodified
        # native oracle needs an explicitly ASCII input/output root.
        for parent in (self.root, Path(tempfile.gettempdir()), Path.cwd()):
            if not str(parent.resolve()).isascii():
                continue
            try:
                temporary = tempfile.TemporaryDirectory(prefix="ok-toolkit-ascii-oracle-", dir=parent)
            except OSError:
                continue
            break
        else:
            self.skipTest("Independent native oracle requires a writable ASCII temp or working directory")
        self.addCleanup(temporary.cleanup)
        ascii_root = Path(temporary.name).resolve()
        self.assertTrue(str(ascii_root).isascii())
        self.source = Path(shutil.move(str(self.source), str(ascii_root / "source")))
        self.project = Path(shutil.move(str(self.project), str(ascii_root / "project")))
        self.root = ascii_root
        self.add_image(7)
        # Run the independent native oracle before moving inputs and outputs
        # under the Unicode path that needs the production adapter.
        expected = {export_format: snapshot(self.native_reference(export_format))
                    for export_format in ("split", "packed")}
        unicode_root = self.root / "项目"
        unicode_root.mkdir()
        self.source = self.source.rename(unicode_root / "source")
        self.project = self.project.rename(unicode_root / "project")
        self.root = unicode_root
        module_file = self.project / "ok" / "feature" / "FeatureSet.py"
        with module_file.open("a", encoding="utf-8") as stream:
            stream.write(
                "import cv2 as _cv2\n_original_imread = _cv2.imread\n"
                "def _windows_imread(filename, flags=_cv2.IMREAD_COLOR):\n"
                "    return _original_imread(filename, flags) if str(filename).isascii() else None\n"
                "_cv2.imread = _windows_imread\n")
        for export_format in ("split", "packed"):
            with self.subTest(format=export_format):
                self.assertEqual(snapshot(self.run_bridge(export_format)), expected[export_format])
        self.assertEqual(list(self.root.glob("ok-toolkit-export-source-*")), [])


if __name__ == "__main__":
    unittest.main()
