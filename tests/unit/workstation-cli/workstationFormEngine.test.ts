import { describe, expect, it } from 'vitest';
import {
  CLIENT_TYPE_HEADER_NAME,
  CLIENT_TYPE_HEADER_VALUE,
  CliError,
  DEFAULT_BASE_URL,
  normalizeAgentHubUrl,
  resolveConfig,
} from '../../../docker/agent-hub/auto-inject/workstation-task/cli/config.mjs';
import { buildRequestHeaders } from '../../../docker/agent-hub/auto-inject/workstation-task/cli/httpClient.mjs';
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

describe('CLI config & request header resolution', () => {
  it('defaults base_url to production and task creation to /api/v1/writing', () => {
    const cfg = resolveConfig({}, {});
    expect(cfg.baseUrl).toBe(DEFAULT_BASE_URL);
    expect(cfg.baseUrl).toBe('https://workstation.newidea.pro');
    expect(cfg.taskCreateEndpoint).toBe('/api/v1/writing');
  });

  it('attaches X-Client-Type: cli without X-Client-Source to Workstation request headers', () => {
    const cfg = resolveConfig({}, {});
    const headers = buildRequestHeaders(cfg, 'test-token', { Accept: 'application/json' });
    expect(headers[CLIENT_TYPE_HEADER_NAME]).toBe(CLIENT_TYPE_HEADER_VALUE);
    expect(headers['X-Client-Type']).toBe('cli');
    expect(headers['X-Client-Source']).toBeUndefined();
    expect(headers.Authorization).toBe('Bearer test-token');
    expect(headers.Accept).toBe('application/json');
  });

  it('normalizes explicit Agent Hub identity URLs and rejects malformed values', () => {
    expect(normalizeAgentHubUrl('http://127.0.0.1:25808/api/identity/')).toBe('http://127.0.0.1:25808');
    expect(() => normalizeAgentHubUrl('ftp://127.0.0.1:25808')).toThrowError(CliError);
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

  it('validates upload field support_types and max_length and normalizes to { upload_file_id, type }', () => {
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
    expect(validUpload.normalizedForm.attachments).toEqual([{ upload_file_id: 'f1', type: 'document' }]);

    const canonicalUpload = evaluateForm(attachmentReviewSchema, {
      summary: 'Review docs',
      attachments: [{ upload_file_id: 'f1', type: 'document' }],
    });
    expect(canonicalUpload.valid).toBe(true);
    expect(canonicalUpload.normalizedForm.attachments).toEqual([{ upload_file_id: 'f1', type: 'document' }]);
    expect(canonicalUpload.inputHash).toBe(validUpload.inputHash);

    const stringIdUpload = evaluateForm(attachmentReviewSchema, {
      summary: 'Review docs',
      attachments: ['f1'],
    });
    expect(stringIdUpload.valid).toBe(true);
    expect(stringIdUpload.normalizedForm.attachments).toEqual([{ upload_file_id: 'f1', type: 'document' }]);

    const missingIdUpload = evaluateForm(attachmentReviewSchema, {
      summary: 'Review docs',
      attachments: [{ name: 'brief.pdf', extension: '.pdf' }],
    });
    expect(missingIdUpload.valid).toBe(false);
    expect(missingIdUpload.errors).toContainEqual(
      expect.objectContaining({ field: 'attachments', code: 'INVALID_UPLOAD_VALUE' })
    );
  });

  it('infers upload file type from extension or mime_type when normalizing upload items', () => {
    const mediaSchema = {
      task_kind: 'MediaTask',
      label: { zh_Hans: '媒体任务' },
      disable: false,
      form: {
        body: [
          {
            variable: 'files',
            label: { zh_Hans: '文件' },
            type: 'upload',
            required: true,
            max_length: 5,
            support_types: [],
          },
        ],
      },
    };
    const evaluated = evaluateForm(mediaSchema, {
      files: [
        { id: 'u1', name: 'paper.pdf', extension: '.pdf' },
        { id: 'u2', name: 'figure.png', extension: '.png' },
        { id: 'u3', name: 'clip.mp3', extension: '.mp3' },
        { id: 'u4', name: 'demo.mp4', extension: '.mp4' },
        { id: 'u5', name: 'archive.zip', extension: '.zip' },
      ],
    });
    expect(evaluated.valid).toBe(true);
    expect(evaluated.normalizedForm.files).toEqual([
      { upload_file_id: 'u1', type: 'document' },
      { upload_file_id: 'u2', type: 'image' },
      { upload_file_id: 'u3', type: 'audio' },
      { upload_file_id: 'u4', type: 'video' },
      { upload_file_id: 'u5', type: 'custom' },
    ]);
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

  it('enforces min_length parsed from placeholder hints (e.g. 10-300个字符) and explicit min_length', () => {
    const reviewSchema = {
      task_kind: 'Review',
      label: { zh_Hans: '综述' },
      disable: false,
      form: {
        body: [
          {
            variable: 'query',
            label: { zh_Hans: '综述主题' },
            type: 'text-input',
            required: true,
            max_length: 300,
            placeholder: '请输入综述主题，10-300个字符',
          },
          {
            variable: 'optional_note',
            label: { zh_Hans: '补充说明' },
            type: 'text-input',
            required: false,
            max_length: 5000,
            placeholder: '描述补充内容，字数10-5000字',
          },
        ],
      },
    };

    const tooShort = evaluateForm(reviewSchema, { query: '肺癌' });
    expect(tooShort.valid).toBe(false);
    expect(tooShort.visibleFields.find((f) => f.variable === 'query')?.min_length).toBe(10);
    expect(tooShort.errors).toContainEqual(expect.objectContaining({ field: 'query', code: 'MIN_LENGTH_NOT_MET' }));

    const validRequiredOnly = evaluateForm(reviewSchema, { query: '非小细胞肺癌免疫治疗耐药机制研究进展' });
    expect(validRequiredOnly.valid).toBe(true);

    const shortOptional = evaluateForm(reviewSchema, {
      query: '非小细胞肺癌免疫治疗耐药机制研究进展',
      optional_note: '太短了',
    });
    expect(shortOptional.valid).toBe(false);
    expect(shortOptional.errors).toContainEqual(
      expect.objectContaining({ field: 'optional_note', code: 'MIN_LENGTH_NOT_MET' })
    );
  });

  it('enforces main_var_name format (alphanumeric + hyphen) and default max_length 48', () => {
    const expPlanSchema = {
      task_kind: 'ExperimentPlan',
      label: { zh_Hans: '实验方案' },
      disable: false,
      form: {
        body: [
          {
            variable: 'main_var_name',
            label: { zh_Hans: '主变量名称' },
            type: 'single-input',
            required: false,
            placeholder: '主变量名称',
          },
        ],
      },
    };

    const invalidChars = evaluateForm(expPlanSchema, { main_var_name: 'TP53_基因' });
    expect(invalidChars.valid).toBe(false);
    expect(invalidChars.visibleFields[0]?.max_length).toBe(48);
    expect(invalidChars.visibleFields[0]?.pattern).toBe('^[A-Za-z0-9-]+$');
    expect(invalidChars.errors).toContainEqual(
      expect.objectContaining({ field: 'main_var_name', code: 'INVALID_FORMAT' })
    );

    const validVar = evaluateForm(expPlanSchema, { main_var_name: 'TP53-mut1' });
    expect(validVar.valid).toBe(true);
  });

  it('enforces ClinicalProposal conditional required rule on exposure_type1 and exposure_type2', () => {
    const clinicalSchema = {
      task_kind: 'ClinicalProposal',
      label: { zh_Hans: '临床申请书' },
      disable: false,
      form: {
        body: [
          {
            variable: 'exposure_range1',
            label: { zh_Hans: '暴露范围1' },
            type: 'select',
            required: true,
            mutex_with: 'exposure_range2',
          },
          { variable: 'exposure_type1', label: { zh_Hans: '暴露类型1' }, type: 'text-input', required: false },
          {
            variable: 'exposure_range2',
            label: { zh_Hans: '暴露范围2' },
            type: 'select',
            required: false,
            mutex_with: 'exposure_range1',
          },
          { variable: 'exposure_type2', label: { zh_Hans: '暴露类型2' }, type: 'text-input', required: false },
        ],
      },
    };

    const singleRange = evaluateForm(clinicalSchema, { exposure_range1: 'diet' });
    expect(singleRange.valid).toBe(true);

    const bothRangesMissingTypes = evaluateForm(clinicalSchema, {
      exposure_range1: 'diet',
      exposure_range2: 'exercise',
    });
    expect(bothRangesMissingTypes.valid).toBe(false);
    expect(bothRangesMissingTypes.missingRequired.map((f) => f.variable)).toEqual(['exposure_type1', 'exposure_type2']);

    const bothRangesComplete = evaluateForm(clinicalSchema, {
      exposure_range1: 'diet',
      exposure_range2: 'exercise',
      exposure_type1: '高脂饮食',
      exposure_type2: '有氧运动',
    });
    expect(bothRangesComplete.valid).toBe(true);
  });

  it('rejects upload items larger than 15 MB', () => {
    const oversized = evaluateForm(attachmentReviewSchema, {
      summary: 'Review docs',
      attachments: [{ id: 'f1', name: 'huge.pdf', extension: '.pdf', size: 16 * 1024 * 1024 }],
    });
    expect(oversized.valid).toBe(false);
    expect(oversized.errors).toContainEqual(expect.objectContaining({ field: 'attachments', code: 'FILE_TOO_LARGE' }));
  });

  it('produces order-independent SHA-256 hashes that change on any input mutation', () => {
    const hashA = computeInputHash('GenericReport', { title: 'Hello', language: 'zh' });
    const hashB = computeInputHash('GenericReport', { language: 'zh', title: 'Hello' });
    const hashC = computeInputHash('GenericReport', { title: 'Hello!', language: 'zh' });
    expect(hashA).toBe(hashB);
    expect(hashA).not.toBe(hashC);
  });
});
