from __future__ import annotations

import sys
from pathlib import Path

# Ensure the repository root is importable when pytest discovers services/api/pyproject.toml.
_REPO_ROOT = Path(__file__).resolve().parents[3]
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))
