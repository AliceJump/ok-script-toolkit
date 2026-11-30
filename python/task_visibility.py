# -*- coding: utf-8 -*-
"""Expose every registered task in toolkit development sessions.

ok-script's TaskManager normally drops tasks whose supported_languages does
not contain the active UI locale. A development launcher needs to inspect and
run those tasks as well, while still passing the selected locale to the app.

Each task is initialized inside its own try/except block so a single broken
task records its error on ``task_manager.init_task_errors`` instead of
aborting the entire schema probe or executor session.
"""
import sys


def install_all_registered_tasks(locale=None):
    try:
        from ok.core.task_manager import TaskManager
    except ModuleNotFoundError:
        # ok-script 1.x keeps the class in this older, misspelled module.
        from ok.gui.tasks.TaskManger import TaskManager
        if locale:
            from ok.gui.common.config import Language, cfg
            for language in Language:
                if language.value.name() == locale:
                    cfg.language.value = language
                    break
    from ok.util.clazz import init_class_by_name

    if getattr(TaskManager.init_tasks, "_toolkit_all_tasks", False):
        return

    def init_tasks(self, task_classes):
        tasks = []
        errors = getattr(self, "init_task_errors", None)
        if not isinstance(errors, list):
            errors = []
            self.init_task_errors = errors
        for entry in task_classes or ():
            if not isinstance(entry, (list, tuple)) or len(entry) < 2:
                continue
            module_name, class_name = entry[0], entry[1]
            task_key = f"{module_name}::{class_name}"
            try:
                task = init_class_by_name(
                    module_name, class_name, executor=self.task_executor, app=self.app
                )
                task.after_init(executor=self.task_executor, scene=self.scene)
                tasks.append(task)
            except Exception as exc:  # noqa: BLE001 — isolate broken task
                err_msg = f"{type(exc).__name__}: {exc}"
                errors.append((task_key, err_msg))
                sys.stderr.write(f"[toolkit] task init failed ({task_key}): {err_msg}\n")
        return tasks

    init_tasks._toolkit_all_tasks = True
    TaskManager.init_tasks = init_tasks
