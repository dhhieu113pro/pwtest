# Diagnose saved failures

`pwtest diagnose [run-id] [case-id]` asks Codex to classify failed cases using the saved report, available screenshot and trace, and current project source. Each finding explains its evidence and includes a proposed unified diff when the evidence supports a repair. Codex runs read-only, and the command prints the proposal and a rerun command for the same environment. The user reviews and applies any repair before rerunning.
