---
name: workstation-task
description: Create NewIdea Workstation tasks through conversation with workstation-cli. Use when the user asks to create, configure, precheck, or submit a NewIdea Workstation task.
---

# NewIdea Workstation Task Creation

Use `workstation-cli` to authenticate with the device serial number (SN), discover Workstation task types and form fields, guide the user through collecting required inputs, run project precheck, and create the task via `POST /api/v1/writing`.

## Rules

1. Run `workstation-cli` commands directly (`workstation-cli ...`). Do not hand-craft HTTP requests; the CLI attaches the required CLI source header (`X-Client-Source`) and enforces precheck invariants.
2. Never ask the user for `base_url`, device SN, or an auth token. `workstation-cli` defaults `base_url` to `https://newidea-workstation-dev.jova.bio` (overridable via `WORKSTATION_BASE_URL`), reads the device SN automatically from Agent Hub (`AIONUI_SERIAL_NUMBER` or `GET /api/identity`), and exchanges it for a Bearer token via `POST /api/v1/auth/login/sso`.
3. Follow the exact five-step flow: (1) authenticate via `workstation-cli auth login` to obtain and cache a Bearer token, (2) fetch the task type list and confirm the task kind with the user, (3) inspect the task kind's form schema and guide the user to fill all required fields, (4) run project precheck, and (5) create the task only after precheck succeeds.
4. Never hardcode form fields or assume a task type's schema. Always read `forms list` and `forms inspect` from the Workstation API so the guidance adapts to every form definition.
5. Whenever `forms inspect` returns non-empty `missing_required` or `errors`, ask the user focused follow-up questions stating the field label, constraints (`max_length`, allowed `options`, `mutex_with`, `dependencies`, `support_types`), and what is missing.
6. Re-run `forms inspect` with the accumulated JSON whenever the user picks or changes a controlling option (such as a `radio` or `select` field) because conditional `ifs` rules can reveal new required fields or hide earlier ones.
7. For cascading `select` fields (`cascading: true`), query valid choices with `workstation-cli forms options` instead of guessing option values.
8. For `upload` fields, upload each local file first with `workstation-cli files upload --file <path>` and place the returned file metadata array into the form JSON.
9. Run `workstation-cli precheck` before `workstation-cli task create`. If `precheck` fails (`SCHEMA_VALIDATION_FAILED` or `PRECHECK_FAILED`), explain the exact failure reason to the user, guide them to adjust their inputs, and do not call `task create`.
10. Every `precheck_id` is bound to the SHA-256 hash of the exact input it validated. If the user edits any field after precheck, run `workstation-cli precheck` again to obtain a new `precheck_id` before calling `task create`.
11. If `precheck` returns non-empty `required_precheck_options`, present those options to the user and pass their selection with `--precheck-options-json` when calling `task create`.
12. Never print or repeat raw tokens, SN codes, or secret environment variables in replies.

## Step-by-Step Workflow

### Step 1: Authenticate automatically via Agent Hub SN

Obtain and cache a Workstation Bearer token directly:

```bash
workstation-cli auth login
```

`auth login` automatically resolves the device SN from Agent Hub (`AIONUI_SERIAL_NUMBER` or local `GET /api/identity`), posts `st=base64(sn|timestamp)` to `POST /api/v1/auth/login/sso` against the configured Workstation URL (default `https://newidea-workstation-dev.jova.bio`), and caches the Bearer token locally. Do not run `doctor` first just to ask the user for URLs, SNs, or tokens. If `auth login` returns `AUTH_REQUIRED`, report plainly that Agent Hub has not exposed a device SN (for example, local Agent Hub needs `AIONUI_SERIAL_NUMBER` configured on startup) and stop without asking the user to paste credentials.

### Step 2: Fetch task list and confirm task type

```bash
workstation-cli forms list
```

Present the available non-disabled task types (`label` and `task_kind`) to the user and confirm which task type they want to create. If the user already described their goal clearly, recommend the best matching task type from `forms list` and confirm before collecting fields.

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

Keep asking concise follow-up questions until `forms inspect` reports `"valid": true` and `"missing_required": []`.

### Step 4: Run project precheck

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

When `required_precheck_options` were returned by `precheck`, include `--precheck-options-json`:

```bash
workstation-cli task create \
  --task-kind AttachmentReview \
  --precheck-id pchk_example456 \
  --input-json '{"summary":"NEEDS_CONFIRM 审查","attachments":[{"id":"file_1","name":"a.pdf","extension":".pdf"}]}' \
  --precheck-options-json '{"confirm_incomplete":true}'
```

If `task create` returns `PRECHECK_STALE_INPUT_CHANGED`, an input changed after precheck; run `workstation-cli precheck` again with the final input JSON and retry `task create` with the new `precheck_id`.

On success, tell the user the task was created and report the `task_id`, `task_kind`, and a brief summary of the submitted fields.
