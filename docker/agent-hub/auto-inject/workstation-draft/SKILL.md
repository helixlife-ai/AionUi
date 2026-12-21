---
name: workstation-draft
description: Create non-executable Workstation task drafts and check task status or deliverable files (PDF, Word, etc.) directly inside Studio using workstation-cli.
---

# Workstation Draft Skill

Create non-executable task drafts (`DRAFT`) in Workstation and inspect their completion status and deliverable files directly inside this Studio session via `workstation-cli`.

## Rules

1. **Draft only**: `workstation-cli create-draft` only creates a non-executable `DRAFT` record for human review. Never attempt to call Workstation execution or scheduling endpoints directly.
2. **Never expose secrets**: Never print, echo, export, inline, or inspect `AIONUI_SERIAL_NUMBER` or any returned JWT token. `workstation-cli` reads the device identity from the runtime environment automatically.
3. **Attachment upload boundaries**:
   - Only pass explicit file paths inside the current workspace (or `AIONUI_FS_ROOT`). Never pass directories, glob expansions of system paths, or sensitive files (`.env`, `.key`, `.pem`, `.sqlite`, `config.toml`, credentials).
   - Before uploading attachments, list the exact file paths you intend to attach. If the user has not explicitly named the files, confirm the list first.
   - Respect file type allowlists and size/count limits (default: 10 files, 20 MB per file, 50 MB total).
4. **Stay inside Studio**: Do not instruct the user to jump to or open Workstation. Studio renders the `workstation-cli` JSON output as an in-session status card with built-in preview for summaries and downloaded deliverable files (PDF, Word `.docx`, Excel, PPT, Markdown, images).
5. **Report exact CLI results**: Never claim a draft was created or completed if `workstation-cli` exited non-zero or returned `"status": "failed"`. Summarize the error message and `log_id` if present.

## Creating a Draft

For short arguments:

```bash
workstation-cli create-draft \
  --title "Q4 Report Draft" \
  --summary "Draft prepared from workspace notes" \
  --file ./notes.md
```

For multi-line text or multiple files, pass JSON via stdin:

```bash
workstation-cli create-draft --stdin <<'JSON'
{
  "title": "Quarterly Summary Draft",
  "summary": "Prepared for human review in Workstation.",
  "description": "Detailed context...",
  "files": ["./input-table.xlsx", "./reference.pdf"]
}
JSON
```

## Checking Status and Previewing Deliverables

To check whether a task has completed and download its deliverable files (such as `.pdf` or `.docx`) into the workspace so Studio can preview them in-session:

```bash
workstation-cli status <draft_id>
```

Deliverable files are saved under `./workstation-outputs/<draft_id>/` by default (or pass `--download-dir <workspace-subdir>`). Once `workstation-cli status` finishes, the session card automatically displays the status badge and clickable Preview / Download actions for each deliverable file.

To check status without downloading files:

```bash
workstation-cli status <draft_id> --no-download
```
