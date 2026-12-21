import { describe, expect, it } from 'vitest';
import {
  CliError,
  DEFAULT_BASE_URL,
  normalizeAgentHubUrl,
  normalizeHeaderName,
  resolveConfig,
} from '../../../docker/agent-hub/auto-inject/workstation-task/cli/config.mjs';
import {
  computeInputHash,
  evaluateForm,
  resolveRequiredPrecheckOptions,
  validatePrecheckOptionSelections,
} from '../../../docker/agent-hub/auto-inject/workstation-task/cli/formEngine.mjs';
import { DEFAULT_MOCK_TASK_TYPES } from '../../../docker/agent-hub/auto-inject/workstation-task/cli/mockServer.mjs';

const genericReportSchema = DEFAULT_MOCK_TASK_TYPES[0];
const conditionalBriefSchema = DEFAULT_MOCK_TASK_TYPES[1];
const attachmentReviewSchema = DEFAULT_MOCK_TASK_TYPES[2];

describe('CLI config & source header resolution', () => {
  it('defaults base_url to the test environment and task creation to /api/v1/writing with X-Client-Source header', () => {
    const cfg = resolveConfig({}, {});
    expect(cfg.baseUrl).toBe(DEFAULT_BASE_URL);
    expect(cfg.baseUrl).toBe('https://newidea-workstation-dev.jova.bio');
    expect(cfg.taskCreateEndpoint).toBe('/api/v1/writing');
    expect(cfg.sourceHeaderName).toBe('X-Client-Source');
    expect(cfg.sourceHeaderValue).toBe('aionui-workstation-cli');
  });

  it('normalizes explicit Agent Hub identity URLs and rejects malformed values', () => {
    expect(normalizeAgentHubUrl('http://127.0.0.1:25808/api/identity/')).toBe('http://127.0.0.1:25808');
    expect(() => normalizeAgentHubUrl('ftp://127.0.0.1:25808')).toThrowError(CliError);
    expect(() => normalizeHeaderName('Bad Header!')).toThrowError(CliError);
  });
});

describe('generic form evaluation', () => {
  it('reports missing required fields and max_length violations on a simple form', () => {
    const missing = evaluateForm(genericReportSchema, {});
    expect(missing.valid).toBe(false);
    expect(missing.missingRequired.map((f) => f.variable)).toEqual(['title']);

    const tooLong = evaluateForm(genericReportSchema, { title: 'a'.repeat(81), language: 'zh' });
    expect(tooLong.valid).toBe(false);
    expect(tooLong.errors.some((e) => e.code === 'MAX_LENGTH_EXCEEDED' && e.field === 'title')).toBe(true);
  });

  it('evaluates form.ifs branches, option.set_fields, _entrance, mutex_with, and dependencies', () => {
    const single = evaluateForm(conditionalBriefSchema, {
      mode: 'single',
      primary_topic: 'Topic A',
      category: 'ops',
    });
    expect(single.valid).toBe(true);
    expect(single.visibleFields.map((f) => f.variable)).not.toContain('secondary_topic');
    expect(single.normalizedForm).toMatchObject({
      mode: 'single',
      primary_topic: 'Topic A',
      category: 'ops',
      _preset_tier: 'single',
      _entrance: 'single-entry',
    });

    const mutexConflict = evaluateForm(conditionalBriefSchema, {
      mode: 'compare',
      primary_topic: 'Same Topic',
      secondary_topic: 'Same Topic',
      category: 'eng',
      subcategory: 'eng-rfc',
    });
    expect(mutexConflict.valid).toBe(false);
    expect(mutexConflict.errors.some((e) => e.code === 'MUTEX_CONFLICT' && e.field === 'secondary_topic')).toBe(true);

    const missingDependency = evaluateForm(conditionalBriefSchema, {
      mode: 'compare',
      primary_topic: 'Topic A',
      secondary_topic: 'Topic B',
      subcategory: 'eng-rfc',
    });
    expect(missingDependency.valid).toBe(false);
    expect(missingDependency.errors.some((e) => e.code === 'DEPENDENCY_MISSING' && e.field === 'subcategory')).toBe(
      true
    );
  });

  it('validates upload field support_types and max_length', () => {
    const badExt = evaluateForm(attachmentReviewSchema, {
      summary: 'Review docs',
      attachments: [{ id: 'f1', name: 'script.exe', extension: '.exe' }],
    });
    expect(badExt.valid).toBe(false);
    expect(badExt.errors.some((e) => e.code === 'UNSUPPORTED_FILE_TYPE')).toBe(true);

    const validUpload = evaluateForm(attachmentReviewSchema, {
      summary: 'Review docs',
      attachments: [{ id: 'f1', name: 'brief.pdf', extension: '.pdf' }],
    });
    expect(validUpload.valid).toBe(true);
  });

  it('rejects disabled task kinds', () => {
    const result = evaluateForm({ ...genericReportSchema, disable: true }, { title: 'Test', language: 'zh' });
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.code === 'TASK_TYPE_DISABLED')).toBe(true);
  });

  it('evaluates schema-driven precheck_options by level without hardcoding task kinds', () => {
    const yellowOptions = resolveRequiredPrecheckOptions(attachmentReviewSchema, 'Yellow');
    expect(yellowOptions).toHaveLength(1);
    expect(validatePrecheckOptionSelections(yellowOptions, {}).valid).toBe(false);
    expect(validatePrecheckOptionSelections(yellowOptions, { confirm_incomplete: true }).valid).toBe(true);
    expect(resolveRequiredPrecheckOptions(attachmentReviewSchema, 'Green')).toHaveLength(0);
  });

  it('produces order-independent SHA-256 hashes that change on any input mutation', () => {
    const hashA = computeInputHash('GenericReport', { title: 'Hello', language: 'zh' });
    const hashB = computeInputHash('GenericReport', { language: 'zh', title: 'Hello' });
    const hashC = computeInputHash('GenericReport', { title: 'Hello!', language: 'zh' });
    expect(hashA).toBe(hashB);
    expect(hashA).not.toBe(hashC);
  });
});
