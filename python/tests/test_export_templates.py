"""Native export protocol, source protection, and byte-for-byte framework tests.

Set OK_SCRIPT_FRAMEWORK_SOURCE to the pinned framework FeatureSet.py to require
real native-oracle coverage (with opencv-python-headless, NumPy, and Pillow).
"""

from __future__ import annotations

import base64
import copy
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch

from _test_tmp import make_tmp_dir

PYTHON_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PYTHON_DIR))
import export_templates as bridge


def snapshot(directory):
    return {path.relative_to(directory).as_posix(): path.read_bytes()
            for path in directory.rglob("*") if path.is_file()}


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
        reads = 0

        def swapped(path, *args, **kwargs):
            nonlocal reads
            value = original_stat(path, *args, **kwargs)
            if path == self.source_image:
                reads += 1
                if reads >= 3:
                    class Changed:
                        st_dev, st_ino, st_mode = value.st_dev, value.st_ino, value.st_mode
                        st_size, st_ctime_ns = value.st_size, value.st_ctime_ns
                        st_mtime_ns = value.st_mtime_ns + 1
                    return Changed()
            return value

        with patch.object(bridge, "_native_exporter"), patch.object(Path, "stat", swapped):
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


if __name__ == "__main__":
    unittest.main()
