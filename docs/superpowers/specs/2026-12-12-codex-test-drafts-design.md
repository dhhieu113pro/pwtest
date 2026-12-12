# Codex-assisted test drafts

`pwtest generate` takes a behavioral requirement and the selected environment's origin. For a new project, the caller supplies the origin with `--base-url`. Codex reads the project from its root and proposes browser or API cases. Pwtest adds them to a standalone draft with the existing project settings and cases intact.

The draft and its browser flows live together in a unique directory under the project root. The existing `plan` and `apply` commands handle review and activation. Generation uses a read-only Codex session, and test execution starts only when the user requests a run.
