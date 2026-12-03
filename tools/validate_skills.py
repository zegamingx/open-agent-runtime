#!/usr/bin/env python3
"""Validate Agent Skills packages against the OAR repository contract."""

from __future__ import annotations

import argparse
import re
import sys
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import unquote, urlsplit

import yaml
from yaml.constructor import ConstructorError


class UniqueKeySafeLoader(yaml.SafeLoader):
    """Safe YAML loader that rejects duplicate mapping keys."""

    def construct_mapping(self, node: yaml.nodes.MappingNode, deep: bool = False) -> dict[object, object]:
        if not isinstance(node, yaml.nodes.MappingNode):
            raise ConstructorError(None, None, "expected a mapping node", node.start_mark)

        mapping: dict[object, object] = {}
        for key_node, value_node in node.value:
            key = self.construct_object(key_node, deep=deep)
            try:
                duplicate = key in mapping
            except TypeError as error:
                raise ConstructorError(
                    "while constructing a mapping",
                    node.start_mark,
                    "mapping keys must be scalar values",
                    key_node.start_mark,
                ) from error
            if duplicate:
                raise ConstructorError(
                    "while constructing a mapping",
                    node.start_mark,
                    f"duplicate key {key!r}",
                    key_node.start_mark,
                )
            mapping[key] = self.construct_object(value_node, deep=deep)
        return mapping


SKILL_NAME_PATTERN = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
MARKDOWN_LINK_PATTERN = re.compile(
    r"!?\[[^\]]*\]\((?:<([^>]+)>|([^\s)]+))(?:\s+[^)]*)?\)"
)
MAX_SKILL_NAME_LENGTH = 64
MAX_DESCRIPTION_LENGTH = 1024
MAX_SKILL_LINES = 500


@dataclass(frozen=True, slots=True)
class ValidationIssue:
    path: Path
    message: str

    def __str__(self) -> str:
        return f"{self.path}: {self.message}"


def _read_frontmatter(skill_file: Path) -> tuple[dict[str, object] | None, str | None]:
    try:
        content = skill_file.read_text(encoding="utf-8")
    except (OSError, UnicodeError) as error:
        return None, f"cannot read as UTF-8: {error}"

    lines = content.splitlines()
    if not lines or lines[0].strip() != "---":
        return None, "SKILL.md must begin with YAML frontmatter opened by '---'"

    closing_index = next(
        (index for index in range(1, len(lines)) if lines[index].strip() == "---"),
        None,
    )
    if closing_index is None:
        return None, "YAML frontmatter is missing its closing '---' delimiter"

    frontmatter_text = "\n".join(lines[1:closing_index])
    try:
        metadata = yaml.load(frontmatter_text, Loader=UniqueKeySafeLoader)
    except yaml.YAMLError as error:
        return None, f"invalid YAML frontmatter: {error}"

    if not isinstance(metadata, dict):
        return None, "YAML frontmatter must be a mapping"
    if any(not isinstance(key, str) for key in metadata):
        return None, "YAML frontmatter keys must be strings"

    if len(lines) > MAX_SKILL_LINES:
        return metadata, (
            f"SKILL.md exceeds the repository limit of {MAX_SKILL_LINES} lines "
            f"({len(lines)} lines)"
        )

    return metadata, None


def _validate_metadata(
    skill_file: Path, metadata: dict[str, object]
) -> list[ValidationIssue]:
    issues: list[ValidationIssue] = []
    parent_name = skill_file.parent.name

    name = metadata.get("name")
    if not isinstance(name, str) or not name:
        issues.append(ValidationIssue(skill_file, "frontmatter field 'name' must be a non-empty string"))
    else:
        if len(name) > MAX_SKILL_NAME_LENGTH:
            issues.append(
                ValidationIssue(
                    skill_file,
                    f"skill name exceeds {MAX_SKILL_NAME_LENGTH} characters",
                )
            )
        if not SKILL_NAME_PATTERN.fullmatch(name):
            issues.append(
                ValidationIssue(
                    skill_file,
                    "skill name must use lowercase letters, digits, and single hyphen separators",
                )
            )
        if name != parent_name:
            issues.append(
                ValidationIssue(
                    skill_file,
                    f"frontmatter name '{name}' must match directory '{parent_name}'",
                )
            )

    description = metadata.get("description")
    if not isinstance(description, str) or not description.strip():
        issues.append(
            ValidationIssue(skill_file, "frontmatter field 'description' must be a non-empty string")
        )
    elif len(description) > MAX_DESCRIPTION_LENGTH:
        issues.append(
            ValidationIssue(
                skill_file,
                f"description exceeds {MAX_DESCRIPTION_LENGTH} characters",
            )
        )

    license_value = metadata.get("license")
    if license_value is not None and (
        not isinstance(license_value, str) or not license_value.strip()
    ):
        issues.append(
            ValidationIssue(skill_file, "optional field 'license' must be a non-empty string")
        )

    compatibility = metadata.get("compatibility")
    if compatibility is not None:
        if not isinstance(compatibility, str) or not compatibility.strip():
            issues.append(
                ValidationIssue(skill_file, "optional field 'compatibility' must be a non-empty string")
            )
        elif len(compatibility) > 500:
            issues.append(
                ValidationIssue(skill_file, "optional field 'compatibility' exceeds 500 characters")
            )

    additional_metadata = metadata.get("metadata")
    if additional_metadata is not None:
        if not isinstance(additional_metadata, dict):
            issues.append(ValidationIssue(skill_file, "optional field 'metadata' must be a mapping"))
        elif any(
            not isinstance(key, str) or not isinstance(value, str)
            for key, value in additional_metadata.items()
        ):
            issues.append(
                ValidationIssue(skill_file, "all 'metadata' keys and values must be strings")
            )

    allowed_tools = metadata.get("allowed-tools")
    if allowed_tools is not None and not isinstance(allowed_tools, str):
        issues.append(
            ValidationIssue(skill_file, "optional field 'allowed-tools' must be a space-delimited string")
        )

    return issues


def _validate_symlinks(skill_dir: Path) -> list[ValidationIssue]:
    return [
        ValidationIssue(entry, "symbolic links are not allowed in skill packages")
        for entry in sorted(skill_dir.rglob("*"), key=lambda item: item.as_posix().casefold())
        if entry.is_symlink()
    ]


def _validate_case_collisions(skill_dir: Path) -> list[ValidationIssue]:
    """Reject package paths that collide on case-insensitive filesystems."""
    issues: list[ValidationIssue] = []
    seen: dict[str, Path] = {}

    for entry in sorted(skill_dir.rglob("*"), key=lambda item: item.as_posix().casefold()):
        if entry.is_symlink():
            continue  # Reported separately by _validate_symlinks.
        relative_name = entry.relative_to(skill_dir).as_posix()
        normalized = relative_name.casefold()
        previous = seen.get(normalized)
        if previous is not None and previous != entry:
            issues.append(
                ValidationIssue(
                    entry,
                    f"case-insensitive package path collision with '{previous.relative_to(skill_dir).as_posix()}'",
                )
            )
        else:
            seen[normalized] = entry

    return issues


def _validate_local_references(markdown_file: Path, skill_root: Path) -> list[ValidationIssue]:
    issues: list[ValidationIssue] = []
    if markdown_file.is_symlink():
        return issues  # The package-level symlink check reports this entry.
    try:
        content = markdown_file.read_text(encoding="utf-8")
    except (OSError, UnicodeError):
        return issues  # SKILL.md read errors are already reported by frontmatter parsing.

    skill_root = skill_root.resolve()
    for match in MARKDOWN_LINK_PATTERN.finditer(content):
        raw_target = match.group(1) or match.group(2)
        if not raw_target:
            continue

        target = unquote(raw_target.strip())
        if not target or target.startswith("#"):
            continue

        parsed = urlsplit(target)
        if parsed.scheme:
            if parsed.scheme.lower() not in {"http", "https", "mailto"}:
                issues.append(
                    ValidationIssue(markdown_file, f"unsupported or unsafe link scheme '{parsed.scheme}'")
                )
            continue
        if parsed.netloc or target.startswith("//"):
            issues.append(ValidationIssue(markdown_file, "protocol-relative links are not allowed"))
            continue

        local_path = parsed.path
        if not local_path:
            continue
        if "\\" in local_path:
            issues.append(ValidationIssue(markdown_file, f"backslash in local resource path '{raw_target}'"))
            continue

        relative_path = Path(local_path)
        if relative_path.is_absolute():
            issues.append(
                ValidationIssue(markdown_file, f"absolute local resource paths are not allowed: '{raw_target}'")
            )
            continue

        resolved = (markdown_file.parent.resolve() / relative_path).resolve()
        try:
            resolved.relative_to(skill_root)
        except ValueError:
            issues.append(
                ValidationIssue(markdown_file, f"local resource path escapes the package: '{raw_target}'")
            )
            continue

        if not resolved.is_file():
            issues.append(
                ValidationIssue(markdown_file, f"local resource does not exist: '{raw_target}'")
            )

    return issues


def validate_skill(skill_file: Path) -> list[ValidationIssue]:
    issues: list[ValidationIssue] = []
    if skill_file.is_symlink():
        return [ValidationIssue(skill_file, "SKILL.md must not be a symbolic link")]
    if not skill_file.is_file() or skill_file.name != "SKILL.md":
        return [ValidationIssue(skill_file, "expected a regular file named SKILL.md")]

    metadata, frontmatter_error = _read_frontmatter(skill_file)
    if frontmatter_error is not None:
        issues.append(ValidationIssue(skill_file, frontmatter_error))
    elif metadata is not None:
        issues.extend(_validate_metadata(skill_file, metadata))

    skill_root = skill_file.parent
    issues.extend(_validate_symlinks(skill_root))
    issues.extend(_validate_case_collisions(skill_root))
    markdown_files = sorted(
        (entry for entry in skill_root.rglob("*.md") if entry.is_file() and not entry.is_symlink()),
        key=lambda item: item.as_posix().casefold(),
    )
    for markdown_file in markdown_files:
        issues.extend(_validate_local_references(markdown_file, skill_root))
    return issues


def validate_root(root: Path) -> list[ValidationIssue]:
    if not root.exists():
        return [ValidationIssue(root, "skill root does not exist")]
    if not root.is_dir():
        return [ValidationIssue(root, "skill root must be a directory")]

    skill_files = sorted(root.rglob("SKILL.md"), key=lambda item: item.as_posix().casefold())
    if not skill_files:
        return [ValidationIssue(root, "no SKILL.md files were found")]

    issues: list[ValidationIssue] = []
    for skill_file in skill_files:
        issues.extend(validate_skill(skill_file))
    return issues


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "root",
        nargs="?",
        type=Path,
        default=Path("examples/skills"),
        help="directory containing skill package directories (default: examples/skills)",
    )
    args = parser.parse_args(argv)

    issues = validate_root(args.root)
    if issues:
        for issue in issues:
            print(f"ERROR: {issue}", file=sys.stderr)
        print(f"Validation failed: {len(issues)} issue(s).", file=sys.stderr)
        return 1

    count = len(list(args.root.rglob("SKILL.md")))
    print(f"Validation passed: {count} skill package(s).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
