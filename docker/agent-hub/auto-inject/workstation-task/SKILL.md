---
name: workstation-task
description: Create, inspect, track, and fetch results for NewIdea Workstation tasks via workstation-cli. Use when the user wants to submit a Workstation writing/analysis/PPT task, check task types or status, or download finished Markdown/DOCX outputs.
---

# NewIdea Workstation Tasks (`workstation-cli`)

Use `workstation-cli` to match user intent to NewIdea Workstation task types, extract and validate parameters from the conversation, create tasks (`POST /api/v1/writing`), track progress, and retrieve finished Markdown / `.docx` results.

## Core Principle: Act When Ready, Ask Only for Gaps

Treat `forms list` and `forms inspect` as internal discovery and validation steps — not mandatory confirmation pauses:

- **Fast path (act in one turn)**: When the user wants to create a task and already gives enough information in the prompt or conversation history, silently identify `task_kind` (`forms list`), read its schema (`forms inspect`), extract and map all provided inputs (including uploading mentioned local files and resolving cascading options), and validate via `forms inspect --input-json`. As soon as `forms inspect` returns `"valid": true`, proceed directly in the **same turn** to `precheck` (skipped for `PPT`) and `task create` — do not pause to confirm an unambiguous task type, ask about unspecified optional fields, or print a form questionnaire.
- **Targeted follow-up (ask only for gaps)**: Stop and ask the user only when a genuine gap blocks submission — the task type is unspecified or genuinely ambiguous, `forms inspect` returns `"valid": false` (missing required fields or validation errors), `precheck` fails, or `precheck` returns `required_precheck_options`. Keep follow-up questions focused strictly on the missing, invalid, or ambiguous items and their constraints, rather than repeating already-valid fields.
- **Exploration / preview**: When the user asks what task types exist, what parameters a form needs, or explicitly asks to review before submitting, inspect and present the information without creating the task.

## Rules

1. Run `workstation-cli` commands directly (instead of hand-crafting HTTP requests) so `X-Client-Type: cli` and precheck invariants are enforced automatically.
2. Rely on automatic authentication and defaults (`https://workstation.newidea.pro`, overridable via `WORKSTATION_BASE_URL`, SN resolved from `AIONUI_SERIAL_NUMBER` or local Agent Hub `GET /api/identity`). Never ask the user for `base_url`, device SN, or tokens, and never echo raw tokens, SNs, or secret environment variables.
3. Read live task types and schemas from `forms list` and `forms inspect` rather than hardcoding fields. Treat `forms inspect` output as the authoritative source of truth for all validation rules (`min_length`, `max_length`, `pattern`, conditional `ifs` / required rules, `mutex_with`, cascading `dependencies`, and upload `support_types`, count, and 15 MB limits).
4. Map only information the user actually provided (plus schema defaults). Leave missing required user content (such as topics, methods, or files) unfilled so `forms inspect` surfaces the gap instead of fabricating content.
5. Gate submission on `"valid": true`: call `precheck` or `task create` only after `forms inspect` returns `"valid": true`, `"missing_required": []`, and `"errors": []`.
6. For all task types **except `PPT`**, run `workstation-cli precheck` before `workstation-cli task create`, and re-run `precheck` whenever any input changes (each `precheck_id` is bound to the SHA-256 hash of the exact input). **For `PPT` (`task_kind: "PPT"`), skip `precheck`** and call `workstation-cli task create --task-kind PPT` directly once `forms inspect` passes.
7. Make every turn actionable: after running `auth login`, `forms list`, or `forms inspect`, either continue straight to the next CLI step or reply with concrete task choices / targeted missing-field guidance — never end a turn merely reporting that auth or metadata succeeded.

## Creating a Task

### 1. Authentication

Protected commands auto-authenticate from the cached token or Agent Hub SN (and auto-refresh expired tokens). Run explicit login when initializing or diagnosing auth:

```bash
workstation-cli auth login
```

If authentication returns `AUTH_REQUIRED`, report plainly that Agent Hub has not exposed a device SN (for example, `AIONUI_SERIAL_NUMBER` is not configured) and stop without asking the user to paste credentials.

### 2. Match `task_kind`, map conversation inputs, and validate

Fetch available task types:

```bash
workstation-cli forms list
```

- **Task type unspecified**: Present the non-disabled task types (`label` and `task_kind`) concisely and invite the user to pick one or describe their goal directly.
- **Genuinely ambiguous across multiple task types**: Present only the top plausible candidates (`label` and `task_kind`) and ask which one to use.
- **Clear intent match**: Inspect the form schema immediately in the same turn:

```bash
workstation-cli forms inspect --task-kind <KIND>
```

Extract all parameters present in the user's message and conversation history and map them to the schema's exact `variable` names and allowed option values:

- **Local files (`type: "upload"`)**: Upload each referenced file first, then pass `[{"upload_file_id": "<id>", "type": "document"}]` (`type`: `document`, `image`, `audio`, `video`, or `custom`; the CLI also normalizes raw `files upload` output):

  ```bash
  workstation-cli files upload --file /absolute/path/to/document.pdf
  ```

- **Cascading fields (`cascading: true`)**: Resolve valid option values via `forms options` using the user's terms (pass comma-separated upstream values in `--path`):

  ```bash
  workstation-cli forms options --task-kind <KIND> --path "" --query "<term>"
  workstation-cli forms options --task-kind <KIND> --path "<parent_value>" --query "<term>"
  ```

- **Conditional fields (`ifs`)**: If mapping a controlling `radio`/`select` value reveals new conditional fields, map any matching inputs already provided by the user and re-run `forms inspect`.
- **Optional fields**: Keep unspecified optional fields at their schema defaults rather than pausing to ask about them.

Validate the mapped payload:

```bash
workstation-cli forms inspect --task-kind <KIND> --input-json '<MAPPED_JSON>'
```

- **When `"valid": true`**: Proceed immediately in the **same turn** to Step 3 (`precheck`) — or directly to Step 4 (`task create`) for `PPT`.
- **When `"valid": false`**: Stop before `precheck`/`task create` and ask a concise, focused follow-up that:
  1. Briefly notes the matched task type and what was already captured.
  2. Lists **only** the missing required fields (`missing_required`) and invalid fields (`errors`), stating each field's `label`, input type / allowed `options`, exact constraint (`min_length`/`max_length`, `pattern`, `mutex_with`, `dependencies`, conditional required rule, or upload `support_types`/count/15 MB limit), and how to fix it.
  3. Includes optional fields only when the user provided no inputs yet or explicitly asked about available options.

### 3. Run project precheck (skip for `PPT`)

> **`PPT` (`task_kind: "PPT"`)**: Skip `precheck` entirely. Once `forms inspect` returns `"valid": true`, go directly to Step 4 without `--precheck-id`.

```bash
workstation-cli precheck --task-kind <KIND> --input-json '<VALID_JSON>'
```

- **On failure** (`PRECHECK_FAILED` or `SCHEMA_VALIDATION_FAILED`): Explain the exact reason from `error.message` / `error.details.summary`, guide the user to adjust the inputs, and stop without calling `task create`.
- **On success** (`"passed": true`):
  - If `data.required_precheck_options` is **empty**, proceed directly to Step 4 in the **same turn**.
  - If `data.required_precheck_options` is **non-empty**, present those options to the user and pass their selection via `--precheck-options-json` in Step 4.

### 4. Create the task

Standard task (using `precheck_id` from Step 3 and the exact same input JSON):

```bash
workstation-cli task create \
  --task-kind GenericReport \
  --precheck-id pchk_example123 \
  --input-json '{"title":"周报任务","language":"zh"}'
```

`PPT` task (omit `--precheck-id`):

```bash
workstation-cli task create \
  --task-kind PPT \
  --input-json '{"File":[{"upload_file_id":"00000000-0000-0000-0000-000000000001","type":"document"}]}'
```

With precheck options (when `required_precheck_options` were returned):

```bash
workstation-cli task create \
  --task-kind AttachmentReview \
  --precheck-id pchk_example456 \
  --input-json '{"summary":"NEEDS_CONFIRM 审查","attachments":[{"upload_file_id":"00000000-0000-0000-0000-000000000001","type":"document"}]}' \
  --precheck-options-json '{"confirm_incomplete":true}'
```

If `task create` returns `PRECHECK_STALE_INPUT_CHANGED`, re-run `workstation-cli precheck` with the final input JSON and retry with the new `precheck_id`.

On success, report `task_id`, `task_kind`, and a brief summary of the submitted fields. Do not block waiting for a long-running task to complete; offer either:

1. Checking/fetching the result on demand later (`workstation-cli task result`), or
2. Setting up automatic periodic polling via the built-in `cron` skill.

## Checking Status & Retrieving Results

### On-demand check and download

List recent tasks and progress (`running_rate`, `running_remaining`):

```bash
workstation-cli task list --limit 10
```

Fetch a finished task's Markdown result (and optionally export `.docx`):

```bash
workstation-cli task result --task-id <TASK_ID> --output ./workstation-result-<TASK_ID>.md
```

```bash
workstation-cli task result \
  --task-id <TASK_ID> \
  --output ./workstation-result-<TASK_ID>.md \
  --export-docx ./workstation-result-<TASK_ID>.docx
```

- **Still running (`TASK_NOT_FINISHED`)**: Report current status and progress (`error.details.task.status`, `running_rate`, `running_remaining` when available) and offer to check again later or enable periodic `cron` polling.
- **Finished (`"status": "finished"`)**: Report the saved `.md` path (and `.docx` path if exported), share any attachment links from `data.files` / `data.delivers`, and offer to read, summarize, or refine the document.
- **Messaging channels (WeChat / Feishu / Lark)**: When `channel-file-send` is enabled, append an un-fenced `[AIONUI_CHANNEL_SEND]` block at the end of the final reply so the saved file(s) are delivered to the chat:

```text
[AIONUI_CHANNEL_SEND]
{"type":"file","path":"./workstation-result-<TASK_ID>.md","fileName":"workstation-result-<TASK_ID>.md","caption":"Workstation task result"}
[/AIONUI_CHANNEL_SEND]
```

### Automatic periodic polling and cleanup with `cron`

Workstation tasks typically take several minutes to tens of minutes. When the user wants automatic delivery after `task create`:

1. Use the built-in `cron` skill (`"$AIONUI_HELPER_BIN" config cron current list` → `create` / `update`, respecting its one-job-per-conversation rule) with a 2–3 minute schedule (`*/2 * * * *`).
2. Make the cron job's `message` self-contained, idempotent, and self-cleaning:
   - Check whether `./workstation-result-<TASK_ID>.md` already exists on disk; if not, run `workstation-cli task result --task-id <TASK_ID> --output ./workstation-result-<TASK_ID>.md`.
   - If `task result` returns `TASK_NOT_FINISHED`, briefly report progress and keep the cron job running.
   - Once the `.md` file is saved (or already exists), delete the polling cron job automatically:
     1. Run `"$AIONUI_HELPER_BIN" config cron current list` to get the current conversation's `job_id` (`id` in the returned `data` array).
     2. Delete it via stdin heredoc:

```bash
"$AIONUI_HELPER_BIN" config cron jobs delete <<'JSON'
{
  "job_id": "<JOB_ID>"
}
JSON
```

   - Report the saved `.md` file path, provide a concise summary, confirm the polling job was cleared, and (if in a channel with `channel-file-send`) append the `[AIONUI_CHANNEL_SEND]` block for the saved file.
