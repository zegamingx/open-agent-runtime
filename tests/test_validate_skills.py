from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from tools.validate_skills import validate_root


class SkillValidatorTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.root = Path(self.temp_dir.name) / "skills"
        self.root.mkdir()

    def tearDown(self) -> None:
        self.temp_dir.cleanup()

    def write_skill(self, name: str, body: str, *, directory_name: str | None = None) -> Path:
        skill_dir = self.root / (directory_name or name)
        skill_dir.mkdir(parents=True)
        skill_file = skill_dir / "SKILL.md"
        skill_file.write_text(body, encoding="utf-8")
        return skill_file

    @staticmethod
    def valid_skill(name: str = "sample-skill", body: str = "# Sample\n\nDo the work safely.\n") -> str:
        return (
            "---\n"
            f"name: {name}\n"
            "description: Use this skill when the user requests a sample task.\n"
            "---\n\n"
            f"{body}"
        )

    def test_accepts_valid_skill(self) -> None:
        self.write_skill("sample-skill", self.valid_skill())
        self.assertEqual([], validate_root(self.root))

    def test_rejects_invalid_name(self) -> None:
        self.write_skill("Bad_Name", self.valid_skill(name="Bad_Name"))
        messages = "\n".join(str(issue) for issue in validate_root(self.root))
        self.assertIn("lowercase letters", messages)

    def test_rejects_directory_name_mismatch(self) -> None:
        self.write_skill("actual-folder", self.valid_skill(name="other-name"), directory_name="actual-folder")
        messages = "\n".join(str(issue) for issue in validate_root(self.root))
        self.assertIn("must match directory", messages)

    def test_rejects_malformed_frontmatter(self) -> None:
        self.write_skill("sample-skill", "---\nname: [broken\ndescription: nope\n---\n")
        messages = "\n".join(str(issue) for issue in validate_root(self.root))
        self.assertIn("invalid YAML frontmatter", messages)

    def test_rejects_duplicate_frontmatter_keys(self) -> None:
        content = (
            "---\n"
            "name: sample-skill\n"
            "name: overwritten-name\n"
            "description: A description.\n"
            "---\n"
        )
        self.write_skill("sample-skill", content)
        messages = "\n".join(str(issue) for issue in validate_root(self.root))
        self.assertIn("duplicate key", messages)

    def test_accepts_existing_relative_and_https_references(self) -> None:
        body = "# Sample\n\nRead [guide](references/guide.md) and [website](https://example.com).\n"
        skill_file = self.write_skill("sample-skill", self.valid_skill(body=body))
        references = skill_file.parent / "references"
        references.mkdir()
        (references / "guide.md").write_text(
            "Guide\n\nSee [asset](../assets/sample.txt).\n", encoding="utf-8"
        )
        assets = skill_file.parent / "assets"
        assets.mkdir()
        (assets / "sample.txt").write_text("Asset", encoding="utf-8")
        self.assertEqual([], validate_root(self.root))

    def test_rejects_unsafe_link_scheme(self) -> None:
        body = "# Sample\n\n[Run](javascript:alert(1)).\n"
        self.write_skill("sample-skill", self.valid_skill(body=body))
        messages = "\n".join(str(issue) for issue in validate_root(self.root))
        self.assertIn("unsafe link scheme", messages)

    def test_rejects_missing_required_description(self) -> None:
        self.write_skill("sample-skill", "---\nname: sample-skill\n---\n")
        messages = "\n".join(str(issue) for issue in validate_root(self.root))
        self.assertIn("description", messages)

    def test_rejects_missing_local_resource(self) -> None:
        body = "# Sample\n\nRead [the guide](references/missing.md).\n"
        self.write_skill("sample-skill", self.valid_skill(body=body))
        messages = "\n".join(str(issue) for issue in validate_root(self.root))
        self.assertIn("local resource does not exist", messages)

    def test_rejects_path_traversal_reference(self) -> None:
        body = "# Sample\n\nRead [outside](../secrets.txt).\n"
        self.write_skill("sample-skill", self.valid_skill(body=body))
        messages = "\n".join(str(issue) for issue in validate_root(self.root))
        self.assertIn("escapes the package", messages)

    def test_checks_references_in_supporting_markdown(self) -> None:
        skill_file = self.write_skill("sample-skill", self.valid_skill())
        references = skill_file.parent / "references"
        references.mkdir()
        (references / "unsafe.md").write_text("[outside](../../private.txt)\n", encoding="utf-8")
        messages = "\n".join(str(issue) for issue in validate_root(self.root))
        self.assertIn("escapes the package", messages)
        self.assertIn("unsafe.md", messages)

    def test_rejects_case_insensitive_reference_collision(self) -> None:
        skill_file = self.write_skill("sample-skill", self.valid_skill())
        references = skill_file.parent / "references"
        references.mkdir()
        (references / "Guide.md").write_text("one", encoding="utf-8")
        (references / "guide.md").write_text("two", encoding="utf-8")
        messages = "\n".join(str(issue) for issue in validate_root(self.root))
        self.assertIn("case-insensitive package path collision", messages)

    def test_accepts_additional_package_directories(self) -> None:
        skill_file = self.write_skill("sample-skill", self.valid_skill())
        extensions = skill_file.parent / "extensions"
        extensions.mkdir()
        (extensions / "manifest.json").write_text("{}", encoding="utf-8")
        self.assertEqual([], validate_root(self.root))

    def test_rejects_case_insensitive_collision_in_assets(self) -> None:
        skill_file = self.write_skill("sample-skill", self.valid_skill())
        assets = skill_file.parent / "assets"
        assets.mkdir()
        (assets / "Logo.svg").write_text("one", encoding="utf-8")
        (assets / "logo.svg").write_text("two", encoding="utf-8")
        messages = "\n".join(str(issue) for issue in validate_root(self.root))
        self.assertIn("case-insensitive package path collision", messages)

    def test_accepts_optional_agent_skills_metadata(self) -> None:
        content = (
            "---\n"
            "name: sample-skill\n"
            "description: A valid sample skill.\n"
            "license: Apache-2.0\n"
            "compatibility: Requires git and network access.\n"
            "metadata:\n"
            "  author: example-org\n"
            "  version: '1.0'\n"
            "allowed-tools: Read Bash(git:*)\n"
            "---\n\n# Sample\n"
        )
        self.write_skill("sample-skill", content)
        self.assertEqual([], validate_root(self.root))

    def test_rejects_invalid_optional_compatibility_length(self) -> None:
        content = (
            "---\n"
            "name: sample-skill\n"
            "description: A valid sample skill.\n"
            f"compatibility: {'x' * 501}\n"
            "---\n"
        )
        self.write_skill("sample-skill", content)
        messages = "\n".join(str(issue) for issue in validate_root(self.root))
        self.assertIn("compatibility' exceeds 500 characters", messages)

    def test_rejects_non_string_metadata_values(self) -> None:
        content = (
            "---\n"
            "name: sample-skill\n"
            "description: A valid sample skill.\n"
            "metadata:\n"
            "  version: 1\n"
            "---\n"
        )
        self.write_skill("sample-skill", content)
        messages = "\n".join(str(issue) for issue in validate_root(self.root))
        self.assertIn("all 'metadata' keys and values must be strings", messages)

    def test_rejects_non_string_allowed_tools(self) -> None:
        content = (
            "---\n"
            "name: sample-skill\n"
            "description: A valid sample skill.\n"
            "allowed-tools: [Read, Write]\n"
            "---\n"
        )
        self.write_skill("sample-skill", content)
        messages = "\n".join(str(issue) for issue in validate_root(self.root))
        self.assertIn("allowed-tools' must be a space-delimited string", messages)

    def test_rejects_long_skill_document(self) -> None:
        long_body = "\n".join(f"Line {index}" for index in range(510))
        self.write_skill("sample-skill", self.valid_skill(body=long_body))
        messages = "\n".join(str(issue) for issue in validate_root(self.root))
        self.assertIn("exceeds the repository limit", messages)


if __name__ == "__main__":
    unittest.main()
