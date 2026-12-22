"""Unit tests for Matrix Agent Python infra utilities and configuration.

Uses Python stdlib unittest so tests run cleanly in CI and local environments
without requiring Apple Silicon MLX model weights to be downloaded.
"""

from __future__ import annotations

import sys
import tomllib
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from infra.common import security  # noqa: E402


class InfraPythonTests(unittest.TestCase):
    def test_pyproject_toml_is_valid_and_defines_imagegen_extra(self) -> None:
        pyproject_path = ROOT / "infra" / "pyproject.toml"
        self.assertTrue(pyproject_path.is_file(), "infra/pyproject.toml must exist")
        data = tomllib.loads(pyproject_path.read_text(encoding="utf-8"))
        project = data.get("project", {})
        self.assertEqual(project.get("name"), "matrix-agent-infra")
        self.assertIn(">=3.15", project.get("requires-python", ""))
        extras = project.get("optional-dependencies", {})
        self.assertIn("imagegen", extras)
        self.assertIn("all", extras)
        self.assertNotIn("lm", extras)
        self.assertNotIn("embeddings", extras)

    def test_imagegen_pip_fallback_matches_pyproject(self) -> None:
        infra = ROOT / "infra"
        project = tomllib.loads((infra / "pyproject.toml").read_text(encoding="utf-8"))["project"]
        lines = (infra / "mlx-imagegen/requirements.txt").read_text(encoding="utf-8").splitlines()
        self.assertCountEqual(
            [line for line in lines if line and not line.startswith("#")],
            project["dependencies"] + project["optional-dependencies"]["imagegen"],
            "Regenerate with python3 infra/scripts/export-imagegen-requirements.py",
        )

    def test_security_header_lookup_is_case_insensitive(self) -> None:
        scope = {
            "type": "http",
            "headers": [
                (b"Host", b"127.0.0.1:8083"),
                (b"Content-Length", b"128"),
            ],
        }
        self.assertEqual(security._header(scope, b"host"), "127.0.0.1:8083")
        self.assertEqual(security._header(scope, b"content-length"), "128")
        self.assertIsNone(security._header(scope, b"authorization"))


if __name__ == "__main__":
    unittest.main()
