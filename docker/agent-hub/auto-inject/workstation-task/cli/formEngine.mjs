import crypto from 'node:crypto';
import path from 'node:path';

const MAX_IFS_ITERATIONS = 24;

/**
 * Produces a deterministic JSON representation with recursively sorted object
 * keys so semantically identical inputs always produce the same hash.
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalizeJson(value) {
  if (value === null || value === undefined) {
    return 'null';
  }
  if (typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`;
  }
  const obj = /** @type {Record<string, unknown>} */ (value);
  const keys = Object.keys(obj)
    .filter((key) => obj[key] !== undefined)
    .toSorted();
  const entries = keys.map((key) => `${JSON.stringify(key)}:${canonicalizeJson(obj[key])}`);
  return `{${entries.join(',')}}`;
}

/**
 * Computes the SHA-256 fingerprint for a task kind and normalized form payload.
 * @param {string} taskKind
 * @param {Record<string, unknown>} normalizedForm
 * @returns {string}
 */
export function computeInputHash(taskKind, normalizedForm) {
  const canonical = canonicalizeJson({ task_kind: taskKind, form: normalizedForm });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Resolves a human-readable label from a Workstation I18N object or plain string.
 * @param {unknown} label
 * @param {string} fallback
 * @returns {string}
 */
export function resolveLabel(label, fallback = '') {
  if (typeof label === 'string' && label.trim()) {
    return label.trim();
  }
  if (label && typeof label === 'object') {
    const map = /** @type {Record<string, unknown>} */ (label);
    if (typeof map.zh_Hans === 'string' && map.zh_Hans.trim()) return map.zh_Hans.trim();
    if (typeof map.en_US === 'string' && map.en_US.trim()) return map.en_US.trim();
  }
  return fallback;
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isEmptyValue(value) {
  if (value === undefined || value === null) return true;
  if (typeof value === 'string') return value.trim() === '';
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

/**
 * Checks whether an option is visible under the current active `form.ifs` set.
 * Mirrors Workstation's `radio-option-utils.ts`.
 * @param {Record<string, unknown>} option
 * @param {Set<string>} activeConditions
 * @returns {boolean}
 */
export function isOptionVisible(option, activeConditions) {
  const showOn = Array.isArray(option.show_on) ? option.show_on : [];
  const hideOn = Array.isArray(option.hide_on) ? option.hide_on : [];
  const showActive = showOn.length > 0 ? showOn.some((key) => activeConditions.has(String(key))) : true;
  const hideActive = hideOn.length > 0 ? hideOn.some((key) => activeConditions.has(String(key))) : false;
  return !((showOn.length > 0 && !showActive) || (hideOn.length > 0 && hideActive));
}

/**
 * Computes active named conditions from `form.ifs` given current field values.
 * Within each condition map all key/value pairs must match (AND).
 * @param {Record<string, Record<string, unknown>> | null | undefined} formIfs
 * @param {Record<string, unknown>} values
 * @returns {Set<string>}
 */
function computeActiveConditions(formIfs, values) {
  const active = new Set();
  if (!formIfs || typeof formIfs !== 'object') {
    return active;
  }
  for (const [condName, condDef] of Object.entries(formIfs)) {
    if (!condDef || typeof condDef !== 'object') continue;
    const matched = Object.entries(condDef).every(([fieldVar, expected]) => values[fieldVar] === expected);
    if (matched) {
      active.add(condName);
    }
  }
  return active;
}

/**
 * Applies `option.set_fields` from selected options into effective values.
 * Mirrors Workstation `BaseParser._apply_option_set_fields`.
 * @param {Array<Record<string, unknown>>} fields
 * @param {Record<string, unknown>} values
 * @param {Set<string>} activeConditions
 * @returns {{ values: Record<string, unknown>, autoAssigned: Set<string>, changed: boolean }}
 */
function applyOptionSetFields(fields, values, activeConditions) {
  const next = { ...values };
  const autoAssigned = new Set();
  let changed = false;

  for (const field of fields) {
    const variable = String(field.variable || '');
    const options = Array.isArray(field.options) ? field.options : [];
    if (!variable || options.length === 0) continue;
    const selected = next[variable];
    if (selected === undefined || selected === null || selected === '') continue;

    for (const option of options) {
      if (!option || typeof option !== 'object') continue;
      if (!isOptionVisible(option, activeConditions)) continue;
      if (option.value !== selected) continue;
      if (!option.set_fields || typeof option.set_fields !== 'object') continue;
      for (const [targetVar, targetVal] of Object.entries(option.set_fields)) {
        if (next[targetVar] !== targetVal) {
          next[targetVar] = targetVal;
          changed = true;
        }
        autoAssigned.add(targetVar);
      }
    }
  }

  return { values: next, autoAssigned, changed };
}

/**
 * Extracts file extension (lowercase, leading dot) from an upload item if known.
 * @param {unknown} item
 * @returns {string | null}
 */
function extractUploadExtension(item) {
  if (!item) return null;
  if (typeof item === 'object') {
    const record = /** @type {Record<string, unknown>} */ (item);
    if (typeof record.extension === 'string' && record.extension.trim()) {
      const ext = record.extension.trim().toLowerCase();
      return ext.startsWith('.') ? ext : `.${ext}`;
    }
    if (typeof record.name === 'string' && record.name.trim()) {
      const ext = path.extname(record.name.trim()).toLowerCase();
      return ext || null;
    }
  }
  return null;
}

/**
 * Evaluates a generic Workstation task-type form schema against user input.
 * Supports `form.ifs`, `show_on`/`hide_on`, `option.set_fields`, `_entrance`,
 * `required`, `max_length`, `options`, `mutex_with`, `dependencies`, and
 * `upload` `support_types` without hardcoding any task-specific workflow.
 *
 * @param {Record<string, unknown>} taskTypeSchema
 * @param {Record<string, unknown>} [rawInput]
 */
export function evaluateForm(taskTypeSchema, rawInput = {}) {
  const taskKind = String(taskTypeSchema.task_kind || '');
  const formDef = /** @type {Record<string, unknown>} */ (taskTypeSchema.form || {});
  const formFields = Array.isArray(formDef.body) ? /** @type {Array<Record<string, unknown>>} */ (formDef.body) : [];
  const rawIfs =
    formDef.ifs && typeof formDef.ifs === 'object'
      ? /** @type {Record<string, Record<string, unknown>>} */ (formDef.ifs)
      : null;
  const hasIfs = Boolean(rawIfs && Object.keys(rawIfs).length > 0);

  /** @type {Record<string, unknown>} */
  let workingValues = {};
  for (const field of formFields) {
    const variable = String(field.variable || '');
    if (!variable || variable === '_entrance') continue;
    if (field.default !== undefined && field.default !== null && !(variable in workingValues)) {
      workingValues[variable] = field.default;
    }
  }
  if (rawInput && typeof rawInput === 'object') {
    for (const [key, val] of Object.entries(rawInput)) {
      if (val !== undefined) {
        workingValues[key] = val;
      }
    }
  }

  let activeConditions = computeActiveConditions(rawIfs, workingValues);
  const autoAssignedFields = new Set();

  for (let iter = 0; iter < MAX_IFS_ITERATIONS; iter++) {
    const applied = applyOptionSetFields(formFields, workingValues, activeConditions);
    for (const k of applied.autoAssigned) autoAssignedFields.add(k);
    const nextConditions = computeActiveConditions(rawIfs, applied.values);
    const conditionsChanged =
      nextConditions.size !== activeConditions.size || [...nextConditions].some((cond) => !activeConditions.has(cond));
    workingValues = applied.values;
    activeConditions = nextConditions;
    if (!applied.changed && !conditionsChanged) {
      break;
    }
  }

  const matchedFields = formFields.filter((field) => {
    const variable = String(field.variable || '');
    if (!variable || variable === '_entrance' || variable === '_search_formula') return false;
    if (field.hidden === true) return false;
    const ifs = Array.isArray(field.ifs) ? field.ifs : [];
    if (!hasIfs || ifs.length === 0) return true;
    return ifs.some((cond) => activeConditions.has(String(cond)));
  });

  // Keep the last matching definition when the same variable appears in multiple conditional blocks.
  const lastIndexByVar = new Map();
  matchedFields.forEach((field, idx) => {
    lastIndexByVar.set(String(field.variable), idx);
  });
  const visibleRawFields = matchedFields.filter((field, idx) => lastIndexByVar.get(String(field.variable)) === idx);

  let entranceValue = null;
  if (hasIfs) {
    const entranceField = formFields.find(
      (field) =>
        field.variable === '_entrance' &&
        Array.isArray(field.ifs) &&
        field.ifs.some((cond) => activeConditions.has(String(cond)))
    );
    if (entranceField && entranceField.default !== undefined && entranceField.default !== null) {
      entranceValue = entranceField.default;
    }
  }

  /** @type {Array<{ field: string, code: string, message: string }>} */
  const errors = [];
  /** @type {Array<{ variable: string, label: string, type: string, placeholder: string | null }>} */
  const missingRequired = [];

  if (taskTypeSchema.disable === true) {
    errors.push({
      field: '_task_kind',
      code: 'TASK_TYPE_DISABLED',
      message: `Task kind '${taskKind}' is currently disabled and cannot be submitted.`,
    });
  }

  const visibleFields = visibleRawFields.map((field) => {
    const variable = String(field.variable);
    const label = resolveLabel(field.label, variable);
    const type = String(field.type || 'text-input');
    const rawOptions = Array.isArray(field.options) ? field.options : [];
    const visibleOptions = rawOptions
      .filter((opt) => opt && typeof opt === 'object' && isOptionVisible(opt, activeConditions))
      .map((opt) => ({
        value: opt.value,
        label: resolveLabel(opt.label, String(opt.value ?? '')),
        disable: Boolean(opt.disable),
      }));

    return {
      variable,
      label,
      type,
      required: Boolean(field.required),
      disable: Boolean(field.disable),
      default: field.default ?? null,
      max_length: typeof field.max_length === 'number' ? field.max_length : null,
      placeholder: typeof field.placeholder === 'string' ? field.placeholder : null,
      group_name: typeof field.group_name === 'string' ? field.group_name : null,
      dependencies: Array.isArray(field.dependencies) ? field.dependencies.map(String) : [],
      mutex_with: Array.isArray(field.mutex_with)
        ? field.mutex_with.map(String)
        : typeof field.mutex_with === 'string' && field.mutex_with
          ? [field.mutex_with]
          : [],
      support_types: Array.isArray(field.support_types) ? field.support_types.map(String) : [],
      options: visibleOptions,
      cascading: type === 'select' && rawOptions.length === 0,
      current_value: workingValues[variable] ?? null,
    };
  });

  const fieldLabelMap = new Map(visibleFields.map((f) => [f.variable, f.label]));

  /** @type {Record<string, unknown>} */
  const normalizedForm = {};

  for (const field of visibleFields) {
    const val = workingValues[field.variable];
    const normalizedVal = typeof val === 'string' ? val.trim() : val;

    if (field.required && isEmptyValue(normalizedVal)) {
      missingRequired.push({
        variable: field.variable,
        label: field.label,
        type: field.type,
        placeholder: field.placeholder,
      });
      errors.push({
        field: field.variable,
        code: 'REQUIRED_FIELD_MISSING',
        message: `Required field '${field.variable}' (${field.label}) is missing.`,
      });
      continue;
    }

    if (isEmptyValue(normalizedVal)) {
      continue;
    }

    normalizedForm[field.variable] = normalizedVal;

    if (field.dependencies.length > 0) {
      for (const depVar of field.dependencies) {
        if (isEmptyValue(workingValues[depVar])) {
          errors.push({
            field: field.variable,
            code: 'DEPENDENCY_MISSING',
            message: `Field '${field.variable}' (${field.label}) depends on '${depVar}', which is empty.`,
          });
        }
      }
    }

    if (field.max_length !== null) {
      if (typeof normalizedVal === 'string' && normalizedVal.length > field.max_length) {
        errors.push({
          field: field.variable,
          code: 'MAX_LENGTH_EXCEEDED',
          message: `Field '${field.variable}' (${field.label}) exceeds max_length ${field.max_length} (got ${normalizedVal.length}).`,
        });
      } else if (Array.isArray(normalizedVal) && normalizedVal.length > field.max_length) {
        errors.push({
          field: field.variable,
          code: 'MAX_LENGTH_EXCEEDED',
          message: `Field '${field.variable}' (${field.label}) exceeds max items ${field.max_length} (got ${normalizedVal.length}).`,
        });
      }
    }

    if (field.options.length > 0) {
      const selectedValues = Array.isArray(normalizedVal) ? normalizedVal : [normalizedVal];
      for (const chosen of selectedValues) {
        const matchedOpt = field.options.find((opt) => opt.value === chosen);
        if (!matchedOpt) {
          errors.push({
            field: field.variable,
            code: 'INVALID_OPTION',
            message: `Field '${field.variable}' (${field.label}) has unsupported value '${String(chosen)}'. Allowed values: ${field.options
              .filter((o) => !o.disable)
              .map((o) => String(o.value))
              .join(', ')}.`,
          });
        } else if (matchedOpt.disable) {
          errors.push({
            field: field.variable,
            code: 'OPTION_DISABLED',
            message: `Option '${String(chosen)}' on field '${field.variable}' (${field.label}) is disabled.`,
          });
        }
      }
    }

    if (field.mutex_with.length > 0) {
      for (const targetVar of field.mutex_with) {
        const targetVal = workingValues[targetVar];
        const normalizedTarget = typeof targetVal === 'string' ? targetVal.trim() : targetVal;
        if (!isEmptyValue(normalizedTarget) && normalizedVal === normalizedTarget) {
          const targetLabel = fieldLabelMap.get(targetVar) || targetVar;
          errors.push({
            field: field.variable,
            code: 'MUTEX_CONFLICT',
            message: `Field '${field.variable}' (${field.label}) must not have the same value as '${targetVar}' (${targetLabel}).`,
          });
        }
      }
    }

    if (field.type === 'upload') {
      if (!Array.isArray(normalizedVal)) {
        errors.push({
          field: field.variable,
          code: 'INVALID_UPLOAD_VALUE',
          message: `Upload field '${field.variable}' (${field.label}) must be an array of uploaded file IDs or file objects.`,
        });
      } else if (field.support_types.length > 0) {
        const allowed = new Set(
          field.support_types.map((ext) => {
            const lower = ext.trim().toLowerCase();
            return lower.startsWith('.') ? lower : `.${lower}`;
          })
        );
        for (const item of normalizedVal) {
          const ext = extractUploadExtension(item);
          if (ext && !allowed.has(ext)) {
            errors.push({
              field: field.variable,
              code: 'UNSUPPORTED_FILE_TYPE',
              message: `Upload field '${field.variable}' (${field.label}) does not allow file type '${ext}'. Allowed: ${[...allowed].join(', ')}.`,
            });
          }
        }
      }
    }
  }

  // Preserve auto-assigned fields from option.set_fields even if hidden in UI.
  for (const autoVar of autoAssignedFields) {
    if (workingValues[autoVar] !== undefined && !(autoVar in normalizedForm)) {
      normalizedForm[autoVar] = workingValues[autoVar];
    }
  }

  if (entranceValue !== null) {
    normalizedForm._entrance = entranceValue;
  }

  const inputHash = computeInputHash(taskKind, normalizedForm);

  return {
    taskKind,
    label: resolveLabel(taskTypeSchema.label, taskKind),
    disabled: Boolean(taskTypeSchema.disable),
    valid: errors.length === 0,
    missingRequired,
    errors,
    activeConditions: [...activeConditions].toSorted(),
    visibleFields,
    normalizedForm,
    inputHash,
  };
}

/**
 * Evaluates schema-driven `precheck_options` based on the returned precheck level.
 * Purely schema-driven (no hardcoded task kinds).
 * @param {Record<string, unknown>} taskTypeSchema
 * @param {string | null | undefined} precheckLevel
 */
export function resolveRequiredPrecheckOptions(taskTypeSchema, precheckLevel) {
  const options = Array.isArray(taskTypeSchema.precheck_options) ? taskTypeSchema.precheck_options : [];
  if (options.length === 0 || !precheckLevel) {
    return [];
  }
  return options
    .filter((option) => {
      if (!option || typeof option !== 'object') return false;
      const ifs = Array.isArray(option.ifs) ? option.ifs : [];
      if (ifs.length === 0) return true;
      return ifs.some((cond) => cond && typeof cond === 'object' && cond.level === precheckLevel);
    })
    .map((option) => ({
      variable: String(option.variable || ''),
      type: String(option.type || 'select'),
      required: Boolean(option.required),
      labels: Array.isArray(option.labels)
        ? option.labels.map((item) => ({
            label: String(item.label ?? ''),
            value: item.value,
          }))
        : [],
    }));
}

/**
 * Validates user selections for schema-driven `precheck_options`.
 * @param {ReturnType<typeof resolveRequiredPrecheckOptions>} visiblePrecheckOptions
 * @param {Record<string, unknown> | null | undefined} selections
 */
export function validatePrecheckOptionSelections(visiblePrecheckOptions, selections) {
  const provided = selections && typeof selections === 'object' ? selections : {};
  /** @type {Array<{ variable: string, code: string, message: string }>} */
  const errors = [];
  /** @type {Record<string, unknown>} */
  const normalized = {};

  for (const opt of visiblePrecheckOptions) {
    const val = provided[opt.variable];
    if (val === undefined || val === null || val === '') {
      if (opt.required) {
        errors.push({
          variable: opt.variable,
          code: 'PRECHECK_OPTION_REQUIRED',
          message: `Required precheck option '${opt.variable}' was not selected.`,
        });
      }
      continue;
    }
    const allowedValues = opt.labels.map((entry) => entry.value);
    if (allowedValues.length > 0 && !allowedValues.includes(val)) {
      errors.push({
        variable: opt.variable,
        code: 'PRECHECK_OPTION_INVALID',
        message: `Invalid value '${String(val)}' for precheck option '${opt.variable}'.`,
      });
      continue;
    }
    normalized[opt.variable] = val;
  }

  return { valid: errors.length === 0, errors, normalized };
}
