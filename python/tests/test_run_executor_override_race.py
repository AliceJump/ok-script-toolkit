# -*- coding: utf-8 -*-
"""保存临时移除覆盖键期间，取消覆盖必须等待保存完成，再恢复基线。"""
import importlib.util
import json
import sys
import threading
import types
import unittest
from pathlib import Path
from unittest.mock import patch

from _test_tmp import make_tmp_tempdir

ROOT = Path(__file__).resolve().parent.parent


class OverrideSaveRaceTest(unittest.TestCase):
    def test_cancel_during_save_restores_baseline_after_success_or_failure(self):
        for save_fails in (False, True):
            with self.subTest(save_fails=save_fails):
                self._check_cancel_during_save(save_fails)

    def _check_cancel_during_save(self, save_fails):
        spec = importlib.util.spec_from_file_location("override_race_executor", ROOT / "run_executor.py")
        executor = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(executor)
        saving = threading.Event()
        release_save = threading.Event()
        cancel_waiting = threading.Event()
        cancelled = threading.Event()
        errors = []

        class ObservedLock:
            """只观察取消线程何时请求锁；互斥仍由真实 RLock 完成。"""
            def __init__(self):
                self.lock = threading.RLock()

            def __enter__(self):
                if threading.current_thread().name == "cancel-overrides":
                    cancel_waiting.set()
                return self.lock.__enter__()

            def __exit__(self, *args):
                return self.lock.__exit__(*args)

        executor._override_config_lock = ObservedLock()

        with make_tmp_tempdir("ok-override-race") as tmp:
            config_file = Path(tmp) / "task.json"
            config_file.write_text('{"other": 0}', encoding="utf-8")

            class FakeConfig(dict):
                def __init__(self):
                    super().__init__(count=5, other=0)
                    self.default = dict(self)
                    self.config_file = str(config_file)
                    self.first_save = True

                def save_file(self):
                    if self.first_save:
                        self.first_save = False
                        # 保存补丁此时已经临时移除磁盘上不存在的 count 键。
                        if "count" in self:
                            raise AssertionError("override must be removed before writing")
                        saving.set()
                        if not release_save.wait(5):
                            raise AssertionError("save barrier timed out")
                        if save_fails:
                            raise OSError("injected write failure")
                    config_file.write_text(json.dumps(dict(self)), encoding="utf-8")

            class Task:
                pass

            task = Task()
            task.config = FakeConfig()
            task.default_config = dict(task.config)
            file_module = types.ModuleType("ok.util.file")
            file_module.read_json_file = lambda path: json.loads(Path(path).read_text(encoding="utf-8"))
            config_module = types.ModuleType("ok.util.config")
            config_module.Config = FakeConfig
            modules = {
                "ok": types.ModuleType("ok"),
                "ok.util": types.ModuleType("ok.util"),
                "ok.util.file": file_module,
                "ok.util.config": config_module,
            }

            def save():
                try:
                    task.config.save_file()
                except Exception as exc:
                    errors.append(("save", exc))

            def cancel():
                try:
                    executor._overrides = {}
                    executor.apply_overrides_to(task)
                except Exception as exc:
                    errors.append(("cancel", exc))
                finally:
                    cancelled.set()

            with patch.dict(sys.modules, modules):
                executor.install_override_save_patch()
                executor._overrides = {executor.task_key(task): {"count": 99}}
                executor.apply_overrides_to(task)
                save_thread = threading.Thread(target=save, name="save-config")
                cancel_thread = threading.Thread(target=cancel, name="cancel-overrides")
                save_thread.start()
                try:
                    self.assertTrue(saving.wait(3), "save did not reach its temporary-key window")
                    self.assertNotIn("count", task.config)
                    cancel_thread.start()
                    self.assertTrue(cancel_waiting.wait(3), "cancel did not request the shared lock")
                    self.assertFalse(cancelled.is_set(), "cancel must wait until save restores memory")
                    self.assertEqual(getattr(task.config, executor.BASELINE_VALUES_ATTR)["count"], 5)
                    self.assertIn("count", getattr(task.config, executor.OVERRIDDEN_KEYS_ATTR))
                finally:
                    release_save.set()
                    save_thread.join(3)
                    if cancel_thread.ident is not None:
                        cancel_thread.join(3)
                self.assertFalse(save_thread.is_alive(), "save thread remained blocked")
                self.assertFalse(cancel_thread.is_alive(), "cancel thread remained blocked")
                self.assertTrue(cancelled.is_set())
                if save_fails:
                    self.assertEqual([(kind, str(exc)) for kind, exc in errors],
                                     [("save", "injected write failure")])
                else:
                    self.assertEqual(errors, [])
                self.assertEqual(task.config["count"], 5)
                self.assertNotIn("count", getattr(task.config, executor.OVERRIDDEN_KEYS_ATTR))
                self.assertNotIn("count", getattr(task.config, executor.BASELINE_VALUES_ATTR))
                self.assertNotIn("count", json.loads(config_file.read_text(encoding="utf-8")))
                # 随后的普通保存只能写还原后的值，不能把 99 固化到沙箱。
                task.config.save_file()
                self.assertEqual(json.loads(config_file.read_text(encoding="utf-8")),
                                 {"count": 5, "other": 0})


if __name__ == "__main__":
    unittest.main()
