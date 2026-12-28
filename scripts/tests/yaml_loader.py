"""YAML loader for CI workflow tests with zero-dependency stdlib fallback."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any


def _strip_comment(line: str) -> str:
    in_single = False
    in_double = False
    for i, ch in enumerate(line):
        if ch == "'" and not in_double:
            in_single = not in_single
        elif ch == '"' and not in_single:
            in_double = not in_double
        elif ch == "#" and not in_single and not in_double and (i == 0 or line[i - 1].isspace()):
            return line[:i].rstrip()
    return line.rstrip()


def _parse_scalar(raw: str) -> Any:
    val = raw.strip()
    if val == "":
        return None
    if (val.startswith("'") and val.endswith("'") and len(val) >= 2):
        return val[1:-1].replace("''", "'")
    if (val.startswith('"') and val.endswith('"') and len(val) >= 2):
        return json.loads(val)
    if val in ("true", "True"):
        return True
    if val in ("false", "False"):
        return False
    if val in ("null", "~"):
        return None
    if re.fullmatch(r"-?\d+", val):
        return int(val)
    if val.startswith("[") and val.endswith("]"):
        inner = val[1:-1].strip()
        if not inner:
            return []
        return [_parse_scalar(part) for part in inner.split(",")]
    if val.startswith("{") and val.endswith("}"):
        inner = val[1:-1].strip()
        if not inner:
            return {}
        out: dict[str, Any] = {}
        for part in inner.split(","):
            k, v = part.split(":", 1)
            out[k.strip().strip("'\"")] = _parse_scalar(v)
        return out
    return val


def _split_key_value(content: str) -> tuple[str, str] | None:
    in_single = False
    in_double = False
    for i, ch in enumerate(content):
        if ch == "'" and not in_double:
            in_single = not in_single
        elif ch == '"' and not in_single:
            in_double = not in_double
        elif ch == ":" and not in_single and not in_double:
            if i + 1 == len(content) or content[i + 1].isspace():
                return content[:i].strip().strip("'\""), content[i + 1 :].strip()
    return None


def parse_yaml_stdlib(text: str) -> Any:
    """Parse the GitHub Actions YAML subset using Python stdlib only."""
    raw_lines = text.splitlines()
    indexed: list[tuple[int, str]] = []
    for raw in raw_lines:
        cleaned = _strip_comment(raw)
        if not cleaned.strip():
            continue
        indent = len(raw) - len(raw.lstrip(" "))
        indexed.append((indent, cleaned.lstrip(" ")))

    def collect_block_scalar(start_idx: int, parent_indent: int, style: str) -> tuple[str, int]:
        # Gather raw lines directly from raw_lines matching lines after the scalar indicator
        # Locate corresponding line in raw_lines by scanning forward from index hint
        chunks: list[str] = []
        i = start_idx
        block_indent: int | None = None
        while i < len(raw_lines):
            raw = raw_lines[i]
            if not raw.strip():
                chunks.append("")
                i += 1
                continue
            ind = len(raw) - len(raw.lstrip(" "))
            if ind <= parent_indent:
                break
            if block_indent is None:
                block_indent = ind
            chunks.append(raw[min(block_indent, len(raw)) :])
            i += 1
        while chunks and chunks[-1] == "":
            chunks.pop()
        text_val = "\n".join(chunks) if style == "|" else " ".join(c.strip() for c in chunks if c.strip())
        return text_val, i

    # Line-indexed parser over raw_lines for exact block-scalar fidelity
    def next_nonempty(i: int) -> int:
        while i < len(raw_lines):
            if _strip_comment(raw_lines[i]).strip():
                return i
            i += 1
        return i

    def parse_block(i: int, base_indent: int) -> tuple[Any, int]:
        i = next_nonempty(i)
        if i >= len(raw_lines):
            return None, i
        first_clean = _strip_comment(raw_lines[i]).lstrip(" ")
        if first_clean.startswith("- ") or first_clean == "-":
            return parse_seq(i, base_indent)
        return parse_map(i, base_indent)

    def parse_seq(i: int, base_indent: int) -> tuple[list[Any], int]:
        items: list[Any] = []
        while True:
            i = next_nonempty(i)
            if i >= len(raw_lines):
                break
            raw = raw_lines[i]
            indent = len(raw) - len(raw.lstrip(" "))
            if indent < base_indent:
                break
            if indent > base_indent:
                break
            content = _strip_comment(raw).lstrip(" ")
            if not (content.startswith("- ") or content == "-"):
                break
            rest = content[2:].strip() if content.startswith("- ") else ""
            if not rest:
                i += 1
                nxt = next_nonempty(i)
                if nxt < len(raw_lines):
                    nxt_indent = len(raw_lines[nxt]) - len(raw_lines[nxt].lstrip(" "))
                    if nxt_indent > indent:
                        val, i = parse_block(nxt, nxt_indent)
                        items.append(val)
                        continue
                items.append(None)
                continue

            kv = _split_key_value(rest)
            if kv is not None:
                item_map: dict[str, Any] = {}
                key, val_str = kv
                item_indent = indent + 2
                if val_str in ("|", ">"):
                    val, i = collect_block_scalar(i + 1, item_indent, val_str)
                    item_map[key] = val
                elif val_str == "":
                    nxt = next_nonempty(i + 1)
                    if nxt < len(raw_lines) and (len(raw_lines[nxt]) - len(raw_lines[nxt].lstrip(" "))) > item_indent:
                        sub_indent = len(raw_lines[nxt]) - len(raw_lines[nxt].lstrip(" "))
                        val, i = parse_block(nxt, sub_indent)
                        item_map[key] = val
                    else:
                        item_map[key] = None
                        i += 1
                else:
                    item_map[key] = _parse_scalar(val_str)
                    i += 1
                # Continue reading sibling keys of this list-item dict
                nxt = next_nonempty(i)
                if nxt < len(raw_lines):
                    nxt_indent = len(raw_lines[nxt]) - len(raw_lines[nxt].lstrip(" "))
                    if nxt_indent >= item_indent:
                        extra_map, i = parse_map(nxt, nxt_indent)
                        item_map.update(extra_map)
                items.append(item_map)
            else:
                items.append(_parse_scalar(rest))
                i += 1
        return items, i

    def parse_map(i: int, base_indent: int) -> tuple[dict[str, Any], int]:
        result: dict[str, Any] = {}
        while True:
            i = next_nonempty(i)
            if i >= len(raw_lines):
                break
            raw = raw_lines[i]
            indent = len(raw) - len(raw.lstrip(" "))
            if indent < base_indent:
                break
            if indent > base_indent:
                break
            content = _strip_comment(raw).lstrip(" ")
            if content.startswith("- ") or content == "-":
                break
            kv = _split_key_value(content)
            if kv is None:
                i += 1
                continue
            key, val_str = kv
            if val_str in ("|", ">"):
                val, i = collect_block_scalar(i + 1, indent, val_str)
                result[key] = val
            elif val_str == "":
                nxt = next_nonempty(i + 1)
                if nxt < len(raw_lines):
                    nxt_indent = len(raw_lines[nxt]) - len(raw_lines[nxt].lstrip(" "))
                    if nxt_indent > indent:
                        val, i = parse_block(nxt, nxt_indent)
                        result[key] = val
                        continue
                result[key] = None
                i += 1
            else:
                result[key] = _parse_scalar(val_str)
                i += 1
        return result, i

    parsed, _ = parse_block(0, 0)
    return parsed


def load_yaml_file(path: Path) -> Any:
    text = path.read_text(encoding="utf-8")
    try:
        import yaml  # type: ignore[import-not-found]
    except ImportError:
        return parse_yaml_stdlib(text)
    return yaml.safe_load(text)
