# -*- coding: utf-8 -*-
"""The schema probe and account gateway share one project/store resolver."""

import os
import json
import subprocess
import sys
from contextlib import redirect_stdout
from io import StringIO
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from _test_tmp import make_tmp_tempdir  # noqa: E402
from project_runtime import (  # noqa: E402
    RUN_DIR_ENV,
    account_store_modules,
    detect_config_folder,
    load_account_store_module,
)
import account_store  # noqa: E402
from probe_window_config import ConfigResolutionError  # noqa: E402


def write(path, contents):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as stream:
        stream.write(contents)


with make_tmp_tempdir("ok-project-runtime") as root:
    write(os.path.join(root, "src", "config.py"), "config = {'config_folder': 'settings-data'}\n")
    write(os.path.join(root, "config.py"), "from missing.settings import config\n")
    assert detect_config_folder(root) == "settings-data"

    custom = os.path.join(root, "src", "tasks", "custom", "account_scope_store.py")
    write(custom, "def load_overrides():\n    return {}\n\ndef set_account_task_overrides(*args):\n    pass\n")
    candidates = account_store_modules(root)
    assert candidates[:2] == [
        "src.tasks.account.account_scope_store", "src.tasks.account_scope_store",
    ]
    assert "src.tasks.custom.account_scope_store" in candidates
    loaded = load_account_store_module(root)
    assert os.path.samefile(loaded.__file__, custom)

with make_tmp_tempdir("ok-project-runtime") as root:
    write(os.path.join(root, "config.py"), "config = {'config_folder': 'root-data'}\n")
    assert detect_config_folder(root) == "root-data"

for module in ("src.config", "config"):
    with make_tmp_tempdir("ok-account-config-reexport") as root:
        package = os.path.join(root, *module.split("."))
        write(os.path.join(package, "__init__.py"), "from .settings import config\n")
        write(os.path.join(package, "settings.py"), "config = {'config_folder': 'game-data'}\n")
        contents = '{"account_registry": {"main": {"enabled": true}}}'
        write(os.path.join(root, "game-data", account_store.ACCOUNT_FILE), contents)
        assert detect_config_folder(root) == "game-data"
        assert detect_config_folder(root, module) == "game-data"
        sandbox = os.path.join(root, "sandbox")
        account_store.initialize_sandbox_account_file(root, sandbox)
        with open(os.path.join(sandbox, "configs", account_store.ACCOUNT_FILE), encoding="utf-8") as stream:
            assert stream.read() == contents

for mutation in ("c['config_folder'] = 'other-data'", "c['blur_area'] = lambda w, h: [(0, 0, 1, 1)]"):
    with make_tmp_tempdir("ok-account-runtime-wrapper") as root:
        write(os.path.join(root, "settings.py"), "config = {'config_folder': 'game-data'}\n")
        write(os.path.join(root, "config.py"), "from settings import config\n"
              "def install(c):\n    " + mutation + "\ninstall(config)\n"
              "raise AssertionError('account discovery must not execute the wrapper')\n")
        source = os.path.join(root, "game-data", account_store.ACCOUNT_FILE)
        contents = '{"account_registry": {"unconfirmed": {}}}'
        write(source, contents)
        sandbox = os.path.join(root, "sandbox")
        try:
            account_store.initialize_sandbox_account_file(root, sandbox)
            raise AssertionError("nontransparent wrapper must be rejected before copying")
        except ConfigResolutionError as error:
            assert "wrapper_config_folder_requires_runtime_confirmation" in str(error)
        command = subprocess.run([sys.executable, account_store.__file__, root, "get", "--run-dir", sandbox],
                                 capture_output=True, text=True, encoding="utf-8", check=False)
        payload = json.loads(command.stdout.splitlines()[-1])
        assert command.returncode == 1 and payload.get("error_code") == "CONFIG_RESOLUTION_FAILED", payload
        assert not os.path.exists(sandbox), "rejected source must not create or seed a sandbox"
        with open(source, encoding="utf-8") as stream:
            assert stream.read() == contents

with make_tmp_tempdir("ok-account-selected-config") as root:
    write(os.path.join(root, "src", "config", "__init__.py"), "from .settings import config\n")
    write(os.path.join(root, "src", "config", "settings.py"), "config = {'config_folder': 'src-data'}\n")
    write(os.path.join(root, "config.py"), (
        "config = {'config_folder': 'root-data'}\n"
        "raise RuntimeError('account discovery must not execute the project')\n"
    ))
    selected_accounts = '{"account_registry": {"selected": {}}}'
    write(os.path.join(root, "root-data", account_store.ACCOUNT_FILE), selected_accounts)
    write(os.path.join(root, "src-data", account_store.ACCOUNT_FILE), '{"account_registry": {"wrong": {}}}')
    assert detect_config_folder(root) == "root-data"
    assert detect_config_folder(root, "src.config") == "src-data"
    sandbox = os.path.join(root, "sandbox")
    account_store.initialize_sandbox_account_file(root, sandbox)
    with open(os.path.join(sandbox, "configs", account_store.ACCOUNT_FILE), encoding="utf-8") as stream:
        assert stream.read() == selected_accounts

with make_tmp_tempdir("ok-project-runtime") as root:
    write(os.path.join(root, "src", "config.py"), "config = {'config_folder': 'wrong-folder'}\n")
    write(os.path.join(root, "custom", "settings.py"), (
        "import os\n"
        "base = 'settings'\n"
        "config = {'config_folder': os.path.join(base, 'runtime')}\n"
        "raise RuntimeError('config discovery must not import the project')\n"
    ))
    assert detect_config_folder(root, "custom.settings") == os.path.join("settings", "runtime")
    assert detect_config_folder(root, "missing.settings") == "configs"
    write(os.path.join(root, "package_config", "__init__.py"), "config = {'config_folder': 'package-data'}\n")
    assert detect_config_folder(root, "package_config") == "package-data"

with make_tmp_tempdir("ok-project-runtime") as root:
    write(os.path.join(root, "app", "__init__.py"), "")
    write(os.path.join(root, "app", "config.py"), "config = {'config_folder': 'module-data'}\n")
    write(os.path.join(root, "app", "config", "__init__.py"), "config = {'config_folder': 'package-data'}\n")
    assert detect_config_folder(root, "app.config") == "package-data"
    assert detect_config_folder(root, config_path=os.path.join(root, "app", "config.py")) == "module-data"

with make_tmp_tempdir("ok-project-runtime") as root:
    write(os.path.join(root, "config.py"), (
        "CONFIG_DIR = 'settings-data'\n"
        "config = {'config_folder': CONFIG_DIR}\n"
        "CONFIG_DIR = 'later-settings'\n"
    ))
    assert detect_config_folder(root, "config") == "settings-data"

with make_tmp_tempdir("ok-project-runtime") as root:
    write(os.path.join(root, "src", "config.py"), "config = {'config_folder': missing_name}\n")
    assert detect_config_folder(root) == "configs"

with make_tmp_tempdir("ok-project-runtime") as root:
    sandbox = os.path.join(root, ".idea", "ok-script-toolkit")
    output = StringIO()
    fake_store = SimpleNamespace(load_overrides=lambda: {})
    with (
        patch.dict(os.environ, {RUN_DIR_ENV: sandbox}),
        patch.object(account_store.sys, "argv", ["account_store.py", root, "get"]),
        patch.object(account_store.os, "chdir"),
        patch.object(account_store, "initialize_sandbox_account_file") as initialize,
        patch.object(account_store, "apply_sandbox_redirect") as redirect,
        patch.object(account_store, "load_account_store_module", return_value=fake_store),
        redirect_stdout(output),
    ):
        account_store.main()
    assert initialize.call_args.args == (os.path.abspath(root), sandbox)
    assert redirect.call_args.args == (sandbox,)
    assert '"ok": true' in output.getvalue()

print("Shared project paths and account store discovery: OK")
