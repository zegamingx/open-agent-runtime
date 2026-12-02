[SKILL.md](https://github.com/user-attachments/files/35771484/SKILL.md)
---
name: code-review
description: Review a proposed code change for correctness, regressions, security issues, maintainability, and test coverage. Use when a user requests a pull request or diff review.
---

# Code Review

## Workflow

1. Read the change and the surrounding implementation needed to understand its behavior.
2. Trace relevant callers, state transitions, error paths, and platform constraints.
3. Check correctness, concurrency, resource lifecycle, security boundaries, and compatibility.
4. Verify that tests cover the changed behavior and important failure cases.
5. Report only actionable findings supported by the code.

## Finding format

For each finding, provide:

- Severity and affected location.
- Concrete failure scenario.
- Why the current implementation permits the failure.
- A minimal, technically sound correction.

Do not report style preferences as correctness defects. Do not claim tests passed unless they were run.
