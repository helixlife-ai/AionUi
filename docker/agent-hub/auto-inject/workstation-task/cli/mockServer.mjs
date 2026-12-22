import crypto from 'node:crypto';
import http from 'node:http';
import { pathToFileURL } from 'node:url';

/**
 * Generic multi-form fixtures covering simple inputs, conditional `form.ifs` +
 * `option.set_fields` + `_entrance` + `mutex_with` + cascading `dependencies`,
 * and file `upload` + schema-driven `precheck_options`.
 */
export const DEFAULT_MOCK_TASK_TYPES = [
  {
    task_kind: 'GenericReport',
    label: { zh_Hans: '通用报告任务', en_US: 'Generic Report Task' },
    order: 1,
    disable: false,
    cooldown_seconds: 0,
    enable_batch_download: false,
    form: {
      body: [
        {
          variable: 'title',
          label: { zh_Hans: '报告标题', en_US: 'Report Title' },
          type: 'text-input',
          required: true,
          max_length: 80,
          placeholder: '请输入报告标题',
          ifs: [],
          hidden: false,
          disable: false,
        },
        {
          variable: 'language',
          label: { zh_Hans: '输出语言', en_US: 'Output Language' },
          type: 'radio',
          required: true,
          default: 'zh',
          options: [
            { label: { zh_Hans: '中文', en_US: 'Chinese' }, value: 'zh', disable: false },
            { label: { zh_Hans: '英文', en_US: 'English' }, value: 'en', disable: false },
          ],
          ifs: [],
          hidden: false,
          disable: false,
        },
        {
          variable: 'notes',
          label: { zh_Hans: '补充说明', en_US: 'Additional Notes' },
          type: 'text-input',
          required: false,
          max_length: 500,
          placeholder: '可选补充要求',
          ifs: [],
          hidden: false,
          disable: false,
        },
      ],
      ifs: {},
    },
    precheck_options: null,
  },
  {
    task_kind: 'ConditionalBrief',
    label: { zh_Hans: '条件分支任务单', en_US: 'Conditional Brief' },
    order: 2,
    disable: false,
    cooldown_seconds: 0,
    enable_batch_download: false,
    form: {
      body: [
        {
          variable: 'mode',
          label: { zh_Hans: '模式', en_US: 'Mode' },
          type: 'radio',
          required: true,
          default: 'compare',
          options: [
            {
              label: { zh_Hans: '对比分析', en_US: 'Comparison' },
              value: 'compare',
              disable: false,
              set_fields: { _preset_tier: 'dual' },
            },
            {
              label: { zh_Hans: '单主题整理', en_US: 'Single Topic' },
              value: 'single',
              disable: false,
              set_fields: { _preset_tier: 'single' },
            },
          ],
          ifs: [],
          hidden: false,
          disable: false,
        },
        {
          variable: '_entrance',
          label: { zh_Hans: '入口', en_US: 'Entrance' },
          type: 'text-input',
          required: false,
          default: 'compare-entry',
          ifs: ['is_compare'],
          hidden: true,
          disable: false,
        },
        {
          variable: '_entrance',
          label: { zh_Hans: '入口', en_US: 'Entrance' },
          type: 'text-input',
          required: false,
          default: 'single-entry',
          ifs: ['is_single'],
          hidden: true,
          disable: false,
        },
        {
          variable: 'primary_topic',
          label: { zh_Hans: '主主题', en_US: 'Primary Topic' },
          type: 'text-input',
          required: true,
          max_length: 100,
          ifs: [],
          hidden: false,
          disable: false,
        },
        {
          variable: 'secondary_topic',
          label: { zh_Hans: '对比主题', en_US: 'Secondary Topic' },
          type: 'text-input',
          required: true,
          max_length: 100,
          mutex_with: 'primary_topic',
          ifs: ['is_compare'],
          hidden: false,
          disable: false,
        },
        {
          variable: 'category',
          label: { zh_Hans: '分类', en_US: 'Category' },
          type: 'select',
          required: true,
          options: [],
          ifs: [],
          hidden: false,
          disable: false,
        },
        {
          variable: 'subcategory',
          label: { zh_Hans: '子分类', en_US: 'Subcategory' },
          type: 'select',
          required: true,
          options: [],
          dependencies: ['category'],
          ifs: ['is_compare'],
          hidden: false,
          disable: false,
        },
      ],
      ifs: {
        is_compare: { mode: 'compare' },
        is_single: { mode: 'single' },
      },
    },
    precheck_options: null,
  },
  {
    task_kind: 'AttachmentReview',
    label: { zh_Hans: '附件审查任务', en_US: 'Attachment Review Task' },
    order: 3,
    disable: false,
    cooldown_seconds: 0,
    enable_batch_download: false,
    form: {
      body: [
        {
          variable: 'summary',
          label: { zh_Hans: '审查说明', en_US: 'Review Summary' },
          type: 'text-input',
          required: true,
          max_length: 200,
          ifs: [],
          hidden: false,
          disable: false,
        },
        {
          variable: 'attachments',
          label: { zh_Hans: '附件文件', en_US: 'Attachments' },
          type: 'upload',
          required: true,
          max_length: 3,
          support_types: ['.pdf', '.docx', '.txt'],
          ifs: [],
          hidden: false,
          disable: false,
        },
      ],
      ifs: {},
    },
    precheck_options: [
      {
        variable: 'confirm_incomplete',
        type: 'bool_options',
        required: true,
        ifs: [{ level: 'Yellow' }],
        labels: [
          { label: '按默认策略补全缺失项', value: true },
          { label: '保持原文不补全', value: false },
        ],
      },
    ],
  },
];

const CASCADING_OPTIONS = {
  '': [
    { value: 'ops', label: { zh_Hans: '运营', en_US: 'Operations' } },
    { value: 'eng', label: { zh_Hans: '工程', en_US: 'Engineering' } },
  ],
  ops: [
    { value: 'ops-weekly', label: { zh_Hans: '周报汇总', en_US: 'Weekly Rollup' } },
    { value: 'ops-audit', label: { zh_Hans: '流程巡检', en_US: 'Process Audit' } },
  ],
  eng: [
    { value: 'eng-rfc', label: { zh_Hans: '设计评审', en_US: 'Design Review' } },
    { value: 'eng-postmortem', label: { zh_Hans: '故障复盘', en_US: 'Postmortem' } },
  ],
};

/** @param {http.IncomingMessage} req */
async function readBodyBuffer(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * Starts a local mock NewIdea Workstation HTTP server mirroring the real
 * authentication (`POST /api/v1/auth/login/sso`), form discovery, cascading
 * options, file upload, SSE precheck, and task creation (`POST /api/v1/writing`).
 *
 * @param {{
 *   port?: number,
 *   host?: string,
 *   requireAuth?: boolean,
 *   taskTypes?: Array<Record<string, unknown>>,
 * }} [options]
 */
export async function startMockWorkstationServer(options = {}) {
  const host = options.host || '127.0.0.1';
  const port = options.port ?? 0;
  const requireAuth = options.requireAuth !== false;
  const taskTypes = options.taskTypes || DEFAULT_MOCK_TASK_TYPES;

  /** @type {Array<{ method: string, path: string, headers: Record<string, string | string[] | undefined>, body: unknown }>} */
  const requests = [];
  /** @type {Array<Record<string, unknown>>} */
  const tasks = [];
  /** @type {Set<string>} */
  const issuedTokens = new Set();
  /** @type {Map<string, Record<string, unknown>>} */
  const uploadedFiles = new Map();

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const VALID_UPLOAD_TYPES = new Set(['document', 'image', 'audio', 'video', 'custom']);

  /**
   * Validates upload fields against Workstation's `SkillOpsFileList` / `DifyFileList` contract.
   * @param {string} taskKind
   * @param {Record<string, unknown>} form
   * @returns {string | null}
   */
  function validateUploadFields(taskKind, form) {
    const schema = taskTypes.find((item) => item && item.task_kind === taskKind);
    const body = Array.isArray(schema?.form?.body) ? schema.form.body : [];
    for (const field of body) {
      if (!field || field.type !== 'upload') continue;
      const variable = String(field.variable || '');
      if (!(variable in form) || form[variable] === undefined || form[variable] === null) continue;
      const val = form[variable];
      if (!Array.isArray(val)) {
        return `Invalid value for variable '${variable}': expected type SkillOpsFileList.`;
      }
      for (const entry of val) {
        if (
          !entry ||
          typeof entry !== 'object' ||
          Array.isArray(entry) ||
          typeof entry.upload_file_id !== 'string' ||
          !UUID_RE.test(entry.upload_file_id) ||
          typeof entry.type !== 'string' ||
          !VALID_UPLOAD_TYPES.has(entry.type)
        ) {
          return `Invalid value for variable '${variable}': ${JSON.stringify(val)}, expected type SkillOpsFileList.`;
        }
      }
    }
    return null;
  }

  /**
   * @param {http.ServerResponse} res
   * @param {number} statusCode
   * @param {unknown} payload
   */
  function sendJson(res, statusCode, payload) {
    const logId = crypto.randomBytes(6).toString('hex');
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Logid': logId,
    });
    res.end(JSON.stringify(payload));
  }

  /**
   * Enforces Workstation's `Authorization: Bearer <token>` contract on protected routes.
   * Mirrors `api/controllers/deps.py` returning HTTP 200 `{ status: 'error', code: 4001 }`.
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   * @returns {boolean}
   */
  function verifyBearerAuth(req, res) {
    if (!requireAuth) return true;
    const authHeader = String(req.headers.authorization || '').trim();
    if (!authHeader.startsWith('Bearer ')) {
      sendJson(res, 200, {
        status: 'error',
        code: 4001,
        msg: "Authorization header must be provided and start with 'Bearer'",
        data: '',
      });
      return false;
    }
    const token = authHeader.slice(7).trim();
    if (!token || !issuedTokens.has(token)) {
      sendJson(res, 200, {
        status: 'error',
        code: 4001,
        msg: 'Invalid token',
        data: '',
      });
      return false;
    }
    return true;
  }

  const server = http.createServer(async (req, res) => {
    const method = req.method || 'GET';
    const parsedUrl = new URL(req.url || '/', `http://${host}`);
    const pathname = parsedUrl.pathname;
    const rawBuf = await readBodyBuffer(req);
    const contentType = String(req.headers['content-type'] || '').toLowerCase();

    let parsedBody = null;
    if (contentType.includes('application/json') && rawBuf.length > 0) {
      try {
        parsedBody = JSON.parse(rawBuf.toString('utf8'));
      } catch {
        parsedBody = rawBuf.toString('utf8');
      }
    } else if (rawBuf.length > 0) {
      parsedBody = `<binary:${rawBuf.length}>`;
    }

    requests.push({
      method,
      path: pathname + parsedUrl.search,
      headers: { ...req.headers },
      body: parsedBody,
    });

    if (method === 'GET' && pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify('imhealthy'));
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/auth/login/sso') {
      const st = parsedUrl.searchParams.get('st') || '';
      if (!st) {
        sendJson(res, 200, { status: 'error', code: 4000, msg: 'SSO login failed, missing st parameter', data: '' });
        return;
      }
      let decoded = '';
      try {
        decoded = Buffer.from(st, 'base64').toString('utf8');
      } catch {
        sendJson(res, 200, { status: 'error', code: 4000, msg: 'Invalid base64 st parameter', data: '' });
        return;
      }
      const [sn, timestamp] = decoded.split('|');
      if (!sn || !timestamp) {
        sendJson(res, 200, { status: 'error', code: 4000, msg: 'Invalid st format (expected sn|timestamp)', data: '' });
        return;
      }
      const token = `mock-jwt-${sn}-${crypto.randomBytes(6).toString('hex')}`;
      issuedTokens.add(token);
      sendJson(res, 200, {
        status: 'success',
        code: 2000,
        msg: 'Login success',
        data: { access_token: token },
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/writing-public/task-types') {
      // Matches real Workstation: returns raw array directly.
      sendJson(res, 200, taskTypes);
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/form/cascading-option') {
      if (!verifyBearerAuth(req, res)) return;
      const pathParam = parsedUrl.searchParams.get('path') || '';
      const query = (parsedUrl.searchParams.get('query') || '').trim().toLowerCase();
      const baseItems = CASCADING_OPTIONS[/** @type {keyof typeof CASCADING_OPTIONS} */ (pathParam)] || [];
      const items = query
        ? baseItems.filter(
            (item) =>
              item.value.toLowerCase().includes(query) ||
              item.label.zh_Hans.toLowerCase().includes(query) ||
              item.label.en_US.toLowerCase().includes(query)
          )
        : baseItems;
      sendJson(res, 200, {
        status: 'success',
        code: 2000,
        msg: '',
        data: { page: 1, limit: 20, total: items.length, has_more: false, items },
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/file') {
      if (!verifyBearerAuth(req, res)) return;
      const rawStr = rawBuf.toString('utf8');
      const nameMatch = rawStr.match(/filename="([^"]+)"/);
      const filename = nameMatch ? nameMatch[1] : 'upload.bin';
      const dotIdx = filename.lastIndexOf('.');
      const extension = dotIdx >= 0 ? filename.slice(dotIdx) : '';
      const fileRecord = {
        id: crypto.randomUUID(),
        name: filename,
        size: rawBuf.length,
        extension,
        mime_type: 'application/octet-stream',
        created_at: new Date().toISOString(),
      };
      uploadedFiles.set(fileRecord.id, fileRecord);
      sendJson(res, 200, { status: 'success', code: 2000, msg: '', data: fileRecord });
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/writing/precheck') {
      if (!verifyBearerAuth(req, res)) return;
      const taskType = parsedBody && typeof parsedBody === 'object' ? String(parsedBody.task_type || '') : '';
      const taskInput =
        parsedBody &&
        typeof parsedBody === 'object' &&
        parsedBody.task_input &&
        typeof parsedBody.task_input === 'object'
          ? parsedBody.task_input
          : {};

      const uploadError = validateUploadFields(taskType, taskInput);
      if (uploadError) {
        sendJson(res, 200, { status: 'error', code: 4000, msg: uploadError, data: '' });
        return;
      }

      const serialized = JSON.stringify(taskInput);
      const shouldFail = serialized.includes('INVALID_PRECHECK') || serialized.includes('禁止提交');
      const isYellow = taskType === 'AttachmentReview' && serialized.includes('NEEDS_CONFIRM');

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        'X-Logid': crypto.randomBytes(6).toString('hex'),
      });
      res.write(': ping\n\n');
      res.write(
        `data: ${JSON.stringify({
          title: `${taskType} precheck`,
          result: '',
          level: null,
          dis_text: '',
          article_text: '',
          content: '',
          done: false,
        })}\n\n`
      );

      if (shouldFail) {
        res.write(
          `data: ${JSON.stringify({
            title: `${taskType} precheck`,
            result: 'failed',
            level: null,
            dis_text: '预检未通过：输入内容包含不符合规范的字段或关键词，请修改后重新预检。',
            article_text: '',
            content: '',
            done: false,
          })}\n\n`
        );
        res.write(
          `data: ${JSON.stringify({
            title: `${taskType} precheck`,
            result: 'failed',
            level: null,
            dis_text: '',
            article_text: '',
            content: '',
            done: true,
          })}\n\n`
        );
        res.end();
        return;
      }

      const level = isYellow ? 'Yellow' : 'Green';
      res.write(
        `data: ${JSON.stringify({
          title: `${taskType} precheck`,
          result: 'success',
          level: null,
          dis_text: isYellow
            ? '预检通过（需确认补充选项）：附件内容存在待补全项。'
            : '预检通过：表单结构与内容审核通过，可创建任务。',
          article_text: '',
          content: '',
          done: false,
        })}\n\n`
      );
      res.write(
        `data: ${JSON.stringify({
          title: `${taskType} precheck`,
          result: 'success',
          level,
          dis_text: '',
          article_text: '',
          content: '',
          done: true,
        })}\n\n`
      );
      res.end();
      return;
    }

    if (method === 'GET' && pathname === '/api/v1/writing') {
      if (!verifyBearerAuth(req, res)) return;
      const page = Math.max(1, Number(parsedUrl.searchParams.get('page') || 1));
      const limit = Math.max(1, Number(parsedUrl.searchParams.get('limit') || 10));
      const kind = (parsedUrl.searchParams.get('kind') || '').trim();

      const filtered = [...tasks].toReversed().filter((item) => (!kind ? true : item.task_kind === kind));
      const offset = (page - 1) * limit;
      const slice = filtered.slice(offset, offset + limit).map((item) => ({
        id: item.task_id,
        name: item.name,
        description: item.description,
        tag: item.task_kind,
        kind: item.task_kind,
        status: item.status,
        error_msg: item.error_msg,
        created_at: item.created_at_ts,
        start_at: item.start_at_ts,
        end_at: item.end_at_ts,
        running_rate: item.running_rate,
        running_remaining: item.running_remaining,
        total_token: 0,
        resource_package_uri: '',
        resource_package_preview: [],
      }));

      sendJson(res, 200, {
        status: 'success',
        code: 2000,
        msg: '',
        data: {
          page,
          limit,
          total: filtered.length,
          has_more: filtered.length > page * limit,
          items: slice,
        },
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/v1/writing') {
      if (!verifyBearerAuth(req, res)) return;
      const nowSec = Math.floor(Date.now() / 1000);
      const taskKind = parsedBody?.task_kind || '';
      const form = parsedBody?.form || {};
      const uploadError = validateUploadFields(taskKind, form);
      if (uploadError) {
        sendJson(res, 200, { status: 'error', code: 4000, msg: uploadError, data: '' });
        return;
      }
      const title =
        (typeof form.title === 'string' && form.title) ||
        (typeof form.primary_topic === 'string' && form.primary_topic) ||
        (typeof form.summary === 'string' && form.summary) ||
        taskKind ||
        'Untitled Task';
      const taskRecord = {
        task_id: crypto.randomUUID(),
        task_kind: taskKind,
        name: title,
        description: `${taskKind} task`,
        form,
        status: 'running',
        running_rate: 45,
        running_remaining: 180,
        error_msg: null,
        finished: false,
        result_text: '',
        result_references: [],
        result_files: [],
        delivers: [],
        docx_bytes: Buffer.from('PK\x03\x04mock-docx-content'),
        client_source: req.headers['x-client-source'] || null,
        authorization: req.headers.authorization || null,
        created_at: new Date().toISOString(),
        created_at_ts: nowSec,
        start_at_ts: nowSec,
        end_at_ts: null,
      };
      tasks.push(taskRecord);
      sendJson(res, 200, {
        status: 'success',
        code: 2000,
        msg: '',
        data: { task_id: taskRecord.task_id },
      });
      return;
    }

    const exportMatch = pathname.match(/^\/api\/v1\/writing\/([^/]+)\/text\/export$/);
    if (method === 'GET' && exportMatch) {
      if (!verifyBearerAuth(req, res)) return;
      const taskId = decodeURIComponent(exportMatch[1]);
      const found = tasks.find((t) => t.task_id === taskId);
      if (!found) {
        sendJson(res, 200, { status: 'error', code: 501001, msg: 'Task not found' });
        return;
      }
      if (!found.finished) {
        sendJson(res, 200, { status: 'error', code: 501002, msg: 'Task not finished' });
        return;
      }
      const filename = parsedUrl.searchParams.get('filename') || 'output.docx';
      res.writeHead(200, {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'Content-Disposition': `attachment; filename="${encodeURIComponent(filename)}"`,
        'X-LogId': 'mock-log-export',
      });
      res.end(found.docx_bytes);
      return;
    }

    const resultMatch = pathname.match(/^\/api\/v1\/writing\/([^/]+)$/);
    if (method === 'GET' && resultMatch) {
      if (!verifyBearerAuth(req, res)) return;
      const taskId = decodeURIComponent(resultMatch[1]);
      const found = tasks.find((t) => t.task_id === taskId);
      if (!found) {
        sendJson(res, 200, { status: 'error', code: 501001, msg: 'Task not found' });
        return;
      }
      if (!found.finished) {
        sendJson(res, 200, { status: 'error', code: 501002, msg: 'Task not finished' });
        return;
      }
      const matchedSchema = taskTypes.find((item) => item.task_kind === found.task_kind);
      sendJson(res, 200, {
        status: 'success',
        code: 2000,
        msg: '',
        data: {
          task_kind: found.task_kind,
          label: matchedSchema?.label || found.task_kind,
          result: {
            task_id: found.task_id,
            text: found.result_text,
            reference: found.result_references,
            files: found.result_files,
          },
          delivers: found.delivers,
        },
      });
      return;
    }

    sendJson(res, 404, { detail: 'Not Found' });
  });

  await new Promise((resolve) => server.listen(port, host, resolve));
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const baseUrl = `http://${host}:${actualPort}`;

  return {
    baseUrl,
    port: actualPort,
    requests,
    tasks,
    issuedTokens,
    uploadedFiles,
    /**
     * Marks a created mock task as finished and attaches its Markdown result.
     * @param {string} taskId
     * @param {{ text?: string, reference?: string[], files?: unknown[], delivers?: unknown[], docxBytes?: Buffer }} [overrides]
     */
    completeTask(taskId, overrides = {}) {
      const found = tasks.find((t) => t.task_id === taskId);
      if (!found) {
        throw new Error(`Mock task not found: ${taskId}`);
      }
      found.finished = true;
      found.status = 'success';
      found.running_rate = 100;
      found.running_remaining = 0;
      found.end_at_ts = Math.floor(Date.now() / 1000);
      found.result_text = overrides.text ?? `# ${found.name}\n\n任务已完成，这是生成的 Markdown 报告正文。`;
      found.result_references = overrides.reference ?? ['[1] Example Reference A', '[2] Example Reference B'];
      found.result_files = overrides.files ?? [];
      found.delivers = overrides.delivers ?? [];
      if (overrides.docxBytes) {
        found.docx_bytes = overrides.docxBytes;
      }
      return found;
    },
    async close() {
      await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
  };
}

const isDirectExecution = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isDirectExecution) {
  const port = Number(process.env.MOCK_WORKSTATION_PORT || 18765);
  const instance = await startMockWorkstationServer({ port });
  process.stdout.write(`${JSON.stringify({ status: 'listening', baseUrl: instance.baseUrl })}\n`);
}
