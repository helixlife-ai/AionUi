---
name: workstation-task
description: Create and track NewIdea Workstation tasks and fetch finished Markdown results via workstation-cli. Use when creating, checking, or downloading Workstation tasks.
---

# NewIdea Workstation Task Creation & Result Retrieval

Use `workstation-cli` to authenticate with the device serial number (SN), discover Workstation task types and form fields, guide the user through collecting required inputs, run project precheck (skipped for `PPT` tasks), create the task via `POST /api/v1/writing`, check task status, and retrieve finished Markdown results (and optional `.docx` exports).

## Rules

1. Run `workstation-cli` commands directly (`workstation-cli ...`). Do not hand-craft HTTP requests; the CLI attaches the required client type header (`X-Client-Type: cli`) and enforces precheck invariants.
2. Never ask the user for `base_url`, device SN, or an auth token. `workstation-cli` defaults `base_url` to `https://workstation.newidea.pro` (overridable via `WORKSTATION_BASE_URL`), reads the device SN automatically from Agent Hub (`AIONUI_SERIAL_NUMBER` or `GET /api/identity`), and exchanges it for a Bearer token via `POST /api/v1/auth/login/sso`.
3. Follow the exact five-step flow: (1) authenticate via `workstation-cli auth login` to obtain and cache a Bearer token, (2) fetch the task type list and confirm the task kind with the user, (3) inspect the task kind's form schema and guide the user to fill all required fields, (4) run project precheck (**skip this step for `PPT` tasks**, i.e. `task_kind: "PPT"`), and (5) create the task (after precheck succeeds, or directly after Step 3 for `PPT` tasks).
4. Never hardcode form fields or assume a task type's schema. Always read `forms list` and `forms inspect` from the Workstation API so the guidance adapts to every form definition.
5. **Always reply with the concrete input parameters and format requirements when the user intends to create a task.** Never end a turn by only reporting that authentication succeeded or that task/form metadata was read. Whenever a target `task_kind` is identified or confirmed (and `"valid": false` or inputs are still needed), run `forms inspect --task-kind <KIND>` in the same turn and present the user with the fields to provide (required vs. optional) together with every format/validation requirement from `visible_fields` (field label, input type, allowed options, length limits, pattern, file types/count/15 MB limit, dependencies/mutex rules, and defaults/placeholders).
6. **Always validate form inputs before running `precheck` (or `task create` for `PPT`)**. Whenever `forms inspect` returns `"valid": false` (non-empty `missing_required` or `errors`), do **not** call `precheck` or `task create`. Ask the user focused follow-up questions stating the field label, exact constraint (`min_length`, `max_length`, `pattern`, allowed `options`, `mutex_with`, `dependencies`, `support_types`, 15 MB file size limit, or conditional required rule), and how to fix it. Never treat an under-length or invalid input (such as a 2-character topic when a field requires 10–300 characters) as valid.
7. Re-run `forms inspect` with the accumulated JSON whenever the user picks or changes a controlling option (such as a `radio` or `select` field) because conditional `ifs` rules can reveal new required fields or hide earlier ones.
8. For cascading `select` fields (`cascading: true`), query valid choices with `workstation-cli forms options` instead of guessing option values.
9. For `upload` fields, upload each local file first with `workstation-cli files upload --file <path>` and pass `[{"upload_file_id": "<returned id>", "type": "document"}]` in the form JSON (`type` is one of `document`, `image`, `audio`, `video`, `custom`; the CLI also normalizes raw `files upload` metadata objects into `{ upload_file_id, type }` before submission).
10. For all task types **except `PPT`**, run `workstation-cli precheck` before `workstation-cli task create`. If `precheck` fails (`SCHEMA_VALIDATION_FAILED` or `PRECHECK_FAILED`), explain the exact failure reason to the user, guide them to adjust their inputs, and do not call `task create`. **For `PPT` tasks (`task_kind: "PPT"`), do not call `workstation-cli precheck` — once `forms inspect` reports `"valid": true`, call `workstation-cli task create --task-kind PPT` directly without `--precheck-id`.**
11. Every `precheck_id` is bound to the SHA-256 hash of the exact input it validated. If the user edits any field after precheck, run `workstation-cli precheck` again to obtain a new `precheck_id` before calling `task create`.
12. If `precheck` returns non-empty `required_precheck_options`, present those options to the user and pass their selection with `--precheck-options-json` when calling `task create`.
13. Never print or repeat raw tokens, SN codes, or secret environment variables in replies.

## Step-by-Step Workflow

### Step 1: Authenticate automatically via Agent Hub SN

Obtain and cache a Workstation Bearer token directly:

```bash
workstation-cli auth login
```

`auth login` automatically resolves the device SN from Agent Hub (`AIONUI_SERIAL_NUMBER` or local `GET /api/identity`), posts `st=base64(sn|timestamp)` to `POST /api/v1/auth/login/sso` against the configured Workstation URL (default `https://workstation.newidea.pro`), and caches the Bearer token locally. Do not run `doctor` first just to ask the user for URLs, SNs, or tokens. If `auth login` returns `AUTH_REQUIRED`, report plainly that Agent Hub has not exposed a device SN (for example, local Agent Hub needs `AIONUI_SERIAL_NUMBER` configured on startup) and stop without asking the user to paste credentials.

### Step 2: Fetch task list and confirm task type

```bash
workstation-cli forms list
```

- **If the user has not specified which task type to create**: present the available non-disabled task types (`label` and `task_kind`) and ask them to pick one, noting that you will show the exact input fields and format requirements once they choose.
- **If the user already described a specific task or goal that clearly matches a task type**: proceed immediately to Step 3 (`workstation-cli forms inspect --task-kind <KIND>`) in the **same turn**, passing any fields already provided by the user via `--input-json`, and reply with both the matched task type (for confirmation) **and** the full list of required/optional input parameters and format requirements. Do not stop after merely reporting that the task list or form schema was fetched.

### Step 3: Inspect fields and guide user input

Fetch the fields for the chosen `task_kind`:

```bash
workstation-cli forms inspect --task-kind GenericReport
```

As the user answers, pass the accumulated JSON back to `forms inspect` to re-evaluate conditional `ifs` branches, defaults, and validation errors:

```bash
workstation-cli forms inspect --task-kind ConditionalBrief --input-json '{"mode":"compare","primary_topic":"方案 A"}'
```

When a field has `cascading: true`, look up options (pass comma-separated upstream dependency values in `--path`):

```bash
workstation-cli forms options --task-kind ConditionalBrief --path "" --query ""
workstation-cli forms options --task-kind ConditionalBrief --path "eng" --query ""
```

When a field has `type: "upload"`, upload each local file first:

```bash
workstation-cli files upload --file /absolute/path/to/document.pdf
```

**Required reply content after `forms inspect`**: Whenever `forms inspect` returns `"valid": false` (or when first guiding the user to fill a task form), your reply **must** explicitly present the input parameters and format requirements from `visible_fields`, `missing_required`, and `errors` — never reply with only a status message such as "logged in" or "form metadata loaded". Include:

- **Required vs. optional fields**: list each field by its human-readable `label`, clearly marking required fields and optional fields.
- **Input type & allowed choices**: indicate whether each field expects text, a choice from non-disabled `options` (list the available choices; for `cascading: true`, state the upstream dependency or queried options), or a file upload.
- **Format & validation constraints**: state exact limits from the schema — character length (`min_length` / `max_length`), character `pattern`, `mutex_with` / `dependencies` rules, conditional required rules, and upload limits (`support_types`, max file count `max_length`, and 15 MB per-file cap).
- **Defaults, hints, and current progress**: include `default` values or `placeholder` examples when helpful; if the user already supplied some inputs, briefly note what was captured and highlight only what is still missing or invalid (with how to fix each error).

Keep asking concise follow-up questions until `forms inspect` reports `"valid": true`, `"missing_required": []`, and `"errors": []`.

#### Form Validation Rules Enforced Before Precheck

`workstation-cli forms inspect` and `workstation-cli precheck` enforce the same rules as the Workstation web form before calling remote precheck:

- **Minimum & maximum character length (`min_length` / `max_length`)**:
  - `Review` (`query`), `DeepResearch` (`query`), `Bibliometrics` (`keywords`), `PhDThesis` (`title`): **10–300 characters**.
  - `ClinicalProposal` (`P`, `I` required; `C` optional): **10–300 characters** (for optional `C`, validated when non-empty).
  - `MasterThesis` (`methods`, `results`) & `PhDThesis` (`methods`, `results`): **10–10,000 characters**.
  - `PatentDisclosure`: `synopsis` **10–5,000 characters**, `plan` **10–10,000 characters**.
  - `TemplatedWrite`: `example` **10–5,000 characters**, `topic` **10–5,000 characters**.
  - Max-only fields: `SCI-Paper` (`methods`/`results` ≤ 30,000), `CaseReport` (`articles` ≤ 10,000), `ThesisProposal` (`title` ≤ 300, `supplementary` ≤ 20,000), `ResearchPlan` (`title` ≤ 300, `plan` ≤ 5,000), `MidTermReport` (`title` ≤ 300, `supplementary`/`plan` ≤ 5,000), `TCMReview` (`theme` ≤ 50), `ResearchHotspots_Recommendation` (`disease` ≤ 30), `NsfcProposal` (`Disease` ≤ 20).
- **Character format (`pattern`)**:
  - `ExperimentPlan` (`main_var_name`): optional, max **48 characters**, only English letters, digits, and hyphens (`^[A-Za-z0-9-]+$`).
- **Conditional required fields**:
  - `ClinicalProposal` (`with_cause` branch): when both `exposure_range1` and `exposure_range2` are filled, `exposure_type1` and `exposure_type2` both become **required**.
- **Mutually exclusive fields (`mutex_with`)**:
  - `ClinicalProposal`: `exposure_range1` ≠ `exposure_range2`.
  - `TwoSampleMR`: `exposure_data_id` ≠ `outcome_data_id`.
  - `MediationMR`: `exposure_data_id`, `outcome_data_id`, and `mediator_data_id` must all be distinct.
- **Cascading dependencies (`dependencies`)**:
  - `SinglegeneSinglecancer`: `gene_name` depends on `cancer_name` (query via `forms options --path "<cancer_name>"`).
- **File uploads (`upload`)**:
  - Max file size: **15 MB** per file.
  - `NsfcProposal` (`File`): max **5** files, `.docx` / `.pdf`.
  - `PPT` (`File`): max **1** file, `.pdf` / `.docx`.

### Step 4: Run project precheck (skip for `PPT`)

> **`PPT` tasks (`task_kind: "PPT"`)**: Skip Step 4. Do **not** call `workstation-cli precheck` for `PPT` tasks; once `forms inspect` reports `"valid": true`, proceed directly to Step 5 and call `workstation-cli task create` without `--precheck-id`.

```bash
workstation-cli precheck --task-kind GenericReport --input-json '{"title":"周报任务","language":"zh"}'
```

- **If precheck fails** (`PRECHECK_FAILED` or `SCHEMA_VALIDATION_FAILED`): tell the user the exact issues reported in `error.message` / `error.details.summary`, guide them to adjust the inputs, then repeat `forms inspect` and `precheck`. Do not create the task.
- **If precheck succeeds** (`"passed": true`): save `data.precheck_id` and inspect `data.required_precheck_options`. If any option is required, ask the user to choose one before Step 5.

### Step 5: Create the task and report result

Once precheck passes and all required precheck options (if any) are confirmed, call `task create` with the exact same input JSON and `precheck_id`:

```bash
workstation-cli task create \
  --task-kind GenericReport \
  --precheck-id pchk_example123 \
  --input-json '{"title":"周报任务","language":"zh"}'
```

For `PPT` tasks (`task_kind: "PPT"`), omit `--precheck-id` and create the task directly after `forms inspect` passes:

```bash
workstation-cli task create \
  --task-kind PPT \
  --input-json '{"File":[{"upload_file_id":"00000000-0000-0000-0000-000000000001","type":"document"}]}'
```

When `required_precheck_options` were returned by `precheck`, include `--precheck-options-json`:

```bash
workstation-cli task create \
  --task-kind AttachmentReview \
  --precheck-id pchk_example456 \
  --input-json '{"summary":"NEEDS_CONFIRM 审查","attachments":[{"upload_file_id":"00000000-0000-0000-0000-000000000001","type":"document"}]}' \
  --precheck-options-json '{"confirm_incomplete":true}'
```

If `task create` returns `PRECHECK_STALE_INPUT_CHANGED`, an input changed after precheck; run `workstation-cli precheck` again with the final input JSON and retry `task create` with the new `precheck_id`.

On success, tell the user the task was created and report the `task_id`, `task_kind`, and a brief summary of the submitted fields. Do not block the turn waiting for a long-running task to finish. Instead, offer either:

1. Checking/fetching the result on demand later (`workstation-cli task result`), or
2. Setting up an automatic periodic check via the built-in `cron` skill (Step 6B).

### Step 6A: Check task status and retrieve Markdown results on demand

List recent tasks and their status/progress (`running_rate`, `running_remaining`):

```bash
workstation-cli task list --limit 10
```

Fetch a finished task's Markdown result (and save directly to the workspace):

```bash
workstation-cli task result --task-id <TASK_ID> --output ./workstation-result-<TASK_ID>.md
```

Optional: also export the Word document alongside Markdown:

```bash
workstation-cli task result \
  --task-id <TASK_ID> \
  --output ./workstation-result-<TASK_ID>.md \
  --export-docx ./workstation-result-<TASK_ID>.docx
```

- **If the task is still running** (`TASK_NOT_FINISHED`): report the current status and progress (`error.details.task.status`, `running_rate`, `running_remaining` when available) and let the user know they can check again later or enable periodic `cron` polling.
- **If the task is finished** (`"status": "finished"`): report the saved `.md` path (and `.docx` path if exported), share any attachment links from `data.files` / `data.delivers`, and offer to read, summarize, or refine the Markdown document.
- **Messaging channels (WeChat / Feishu / Lark)**: when the user is chatting through an external channel and `channel-file-send` is enabled, do not stop at printing a local path — append a `[AIONUI_CHANNEL_SEND]` protocol block at the end of the final reply (not wrapped in code fences) so the saved `.md` (and `.docx`, if exported) is actually delivered to the chat:

```text
[AIONUI_CHANNEL_SEND]
{"type":"file","path":"./workstation-result-<TASK_ID>.md","fileName":"workstation-result-<TASK_ID>.md","caption":"Workstation task result"}
[/AIONUI_CHANNEL_SEND]
```

### Step 6B: Automatic periodic polling and cleanup with the built-in `cron` skill

Workstation tasks typically take several minutes to tens of minutes. When the user wants automatic result delivery after `task create`:

1. Use the built-in `cron` skill (`"$AIONUI_HELPER_BIN" config cron current list` → `create` / `update`, respecting its one-job-per-conversation rule) with a periodic schedule such as every 2–3 minutes (`*/2 * * * *`).
2. Make the cron job's `message` self-contained, idempotent, and **self-cleaning**:
   - First check whether the target Markdown file (e.g. `./workstation-result-<TASK_ID>.md`) already exists on disk. If it does not exist yet, run `workstation-cli task result --task-id <TASK_ID> --output ./workstation-result-<TASK_ID>.md`.
   - If `task result` returns `TASK_NOT_FINISHED`, briefly report the current status/progress and keep the cron job running.
   - Once the `.md` file is saved (or already exists), **automatically delete the polling cron job** so it stops firing:
     1. Run `"$AIONUI_HELPER_BIN" config cron current list` to get the current conversation's `job_id` (the `id` field in the returned `data` array).
     2. Delete it via stdin heredoc:

```bash
"$AIONUI_HELPER_BIN" config cron jobs delete <<'JSON'
{
  "job_id": "<JOB_ID>"
}
JSON
```

- Then report the saved `.md` file path, provide a concise summary of the result, confirm that the scheduled polling task has been automatically cleared, and (if in a channel with `channel-file-send`) append the `[AIONUI_CHANNEL_SEND]` block for the saved file.
