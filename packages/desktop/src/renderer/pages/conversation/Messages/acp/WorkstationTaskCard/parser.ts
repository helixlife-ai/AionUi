/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IMessageAcpToolCall } from '@/common/chat/chatLib';
import { getContentTypeByExtension, getFileExtension } from '@/renderer/pages/conversation/Preview/fileUtils';

export const WORKSTATION_ENVELOPE_KEY = '__aion_workstation_task__';

export type WorkstationTaskAction = 'create_draft' | 'status';

export type WorkstationTaskStatus = 'creating' | 'checking' | 'created' | 'running' | 'completed' | 'failed';

export type WorkstationAttachment = {
  name: string;
  sizeBytes?: number;
  mimeType?: string;
  localPath?: string;
};

export type WorkstationDeliverable = {
  id: string;
  name: string;
  format: string;
  mimeType?: string;
  sizeBytes?: number;
  localPath?: string;
  previewExcerpt?: string;
  downloadError?: string;
};

export type WorkstationTaskPreview = {
  markdown?: string;
  excerpt?: string;
};

export type WorkstationTaskError = {
  code?: string;
  message: string;
  logId?: string;
};

export type ParsedWorkstationTask = {
  action: WorkstationTaskAction;
  status: WorkstationTaskStatus;
  taskStatus?: string;
  draftId?: string;
  title?: string;
  summary?: string;
  createdAt?: string;
  updatedAt?: string;
  attachments: WorkstationAttachment[];
  deliverables: WorkstationDeliverable[];
  preview?: WorkstationTaskPreview;
  error?: WorkstationTaskError;
  logId?: string;
  truncated: boolean;
  hasEnvelope: boolean;
};

type AcpUpdateCompat = Omit<IMessageAcpToolCall['content']['update'], 'rawOutput'> & {
  raw_input?: Record<string, unknown> | string;
  raw_output?: unknown;
  rawOutput?: unknown;
};

type AcpContentCompat = IMessageAcpToolCall['content'] & {
  _compact?: {
    truncated?: boolean;
  };
  update?: AcpUpdateCompat;
};

const WORKSTATION_CLI_RE = /\bworkstation-cli\b/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const getCommandString = (update: AcpUpdateCompat | undefined): string => {
  if (!update) return '';
  const rawInput = update.rawInput ?? update.raw_input;
  if (typeof rawInput === 'string') return rawInput;
  if (isRecord(rawInput) && typeof rawInput.command === 'string') return rawInput.command;
  if (typeof update.title === 'string') return update.title;
  return '';
};

const getOutputText = (update: AcpUpdateCompat | undefined): string => {
  if (!update) return '';
  const chunks: string[] = [];
  if (Array.isArray(update.content)) {
    for (const item of update.content) {
      if (
        isRecord(item) &&
        item.type === 'content' &&
        isRecord(item.content) &&
        typeof item.content.text === 'string'
      ) {
        chunks.push(item.content.text);
      }
    }
  }
  const rawOutput = update.rawOutput ?? update.raw_output;
  if (typeof rawOutput === 'string' && rawOutput.trim()) {
    chunks.push(rawOutput);
  } else if (isRecord(rawOutput) && WORKSTATION_ENVELOPE_KEY in rawOutput) {
    chunks.push(JSON.stringify(rawOutput));
  }
  return chunks.join('\n').trim();
};

const inferCommandHints = (command: string): { action: WorkstationTaskAction; title?: string; draftId?: string } => {
  const isStatus = /\bworkstation-cli\s+status\b/.test(command);
  const action: WorkstationTaskAction = isStatus ? 'status' : 'create_draft';

  let title: string | undefined;
  const quotedTitle = /--title\s+(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(command);
  if (quotedTitle) {
    title = quotedTitle[1] || quotedTitle[2] || quotedTitle[3];
  }

  let draftId: string | undefined;
  if (isStatus) {
    const statusMatch = /\bworkstation-cli\s+status\s+(?:"([^"]+)"|'([^']+)'|([^\s-]\S*))/.exec(command);
    if (statusMatch) {
      draftId = statusMatch[1] || statusMatch[2] || statusMatch[3];
    }
  }

  return { action, title, draftId };
};

const extractEnvelopeJson = (text: string): Record<string, unknown> | null => {
  if (!text || !text.includes(WORKSTATION_ENVELOPE_KEY)) {
    return null;
  }

  // Fast path: whole output is a single JSON object.
  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed) && parsed[WORKSTATION_ENVELOPE_KEY] === 1) {
      return parsed;
    }
  } catch {
    // Fall through to line / balanced-object scan for noisy shell output.
  }

  const lines = text.split('\n').toReversed();
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{') || !trimmed.includes(WORKSTATION_ENVELOPE_KEY)) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed) && parsed[WORKSTATION_ENVELOPE_KEY] === 1) {
        return parsed;
      }
    } catch {
      // Keep scanning.
    }
  }

  // Balanced brace scan around the last marker occurrence.
  const markerIndex = text.lastIndexOf(WORKSTATION_ENVELOPE_KEY);
  const start = text.lastIndexOf('{', markerIndex);
  if (start === -1) return null;
  for (let end = text.lastIndexOf('}'); end > markerIndex; end = text.lastIndexOf('}', end - 1)) {
    try {
      const parsed: unknown = JSON.parse(text.slice(start, end + 1));
      if (isRecord(parsed) && parsed[WORKSTATION_ENVELOPE_KEY] === 1) {
        return parsed;
      }
    } catch {
      // Continue narrowing closing brace.
    }
  }
  return null;
};

const parseAttachments = (value: unknown): WorkstationAttachment[] => {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord).map((item) => ({
    name: typeof item.name === 'string' && item.name ? item.name : 'attachment',
    sizeBytes: typeof item.size_bytes === 'number' ? item.size_bytes : undefined,
    mimeType: typeof item.mime_type === 'string' ? item.mime_type : undefined,
    localPath: typeof item.local_path === 'string' && item.local_path ? item.local_path : undefined,
  }));
};

const parseDeliverables = (value: unknown): WorkstationDeliverable[] => {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord).map((item, index) => {
    const name = typeof item.name === 'string' && item.name ? item.name : `deliverable-${index + 1}`;
    const ext = getFileExtension(name);
    return {
      id: typeof item.id === 'string' && item.id ? item.id : `deliverable-${index + 1}`,
      name,
      format: (typeof item.format === 'string' && item.format ? item.format : ext || 'file').toLowerCase(),
      mimeType: typeof item.mime_type === 'string' ? item.mime_type : undefined,
      sizeBytes: typeof item.size_bytes === 'number' ? item.size_bytes : undefined,
      localPath: typeof item.local_path === 'string' && item.local_path ? item.local_path : undefined,
      previewExcerpt: typeof item.preview_excerpt === 'string' ? item.preview_excerpt : undefined,
      downloadError: typeof item.download_error === 'string' ? item.download_error : undefined,
    };
  });
};

const normalizeEnvelopeStatus = (raw: unknown, fallbackAction: WorkstationTaskAction): WorkstationTaskStatus => {
  switch (raw) {
    case 'created':
      return 'created';
    case 'running':
      return 'running';
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    default:
      return fallbackAction === 'status' ? 'checking' : 'creating';
  }
};

/**
 * Return true when an ACP tool call represents a `workstation-cli` execution
 * or carries a structured Workstation task envelope.
 */
export const isWorkstationTaskToolCall = (message: IMessageAcpToolCall): boolean => {
  const content = message.content as AcpContentCompat | undefined;
  const update = content?.update;
  if (!update) return false;

  const command = getCommandString(update);
  if (WORKSTATION_CLI_RE.test(command)) {
    return true;
  }

  const output = getOutputText(update);
  return output.includes(WORKSTATION_ENVELOPE_KEY);
};

/**
 * Parse an ACP tool call into a structured model for `WorkstationTaskCard`.
 */
export const extractWorkstationTaskFromToolCall = (message: IMessageAcpToolCall): ParsedWorkstationTask | null => {
  if (!isWorkstationTaskToolCall(message)) return null;

  const content = message.content as AcpContentCompat | undefined;
  const update = content?.update;
  if (!update) return null;

  const command = getCommandString(update);
  const hints = inferCommandHints(command);
  const output = getOutputText(update);
  const truncated = content?._compact?.truncated === true;
  const envelope = extractEnvelopeJson(output);

  if (envelope) {
    const action: WorkstationTaskAction = envelope.action === 'status' ? 'status' : hints.action;
    const status = normalizeEnvelopeStatus(envelope.status, action);
    const previewObj = isRecord(envelope.preview) ? envelope.preview : null;
    const errorObj = isRecord(envelope.error) ? envelope.error : null;

    return {
      action,
      status,
      taskStatus: typeof envelope.task_status === 'string' ? envelope.task_status : undefined,
      draftId: typeof envelope.draft_id === 'string' ? envelope.draft_id : hints.draftId,
      title: typeof envelope.title === 'string' ? envelope.title : hints.title,
      summary: typeof envelope.summary === 'string' ? envelope.summary : undefined,
      createdAt: typeof envelope.created_at === 'string' ? envelope.created_at : undefined,
      updatedAt: typeof envelope.updated_at === 'string' ? envelope.updated_at : undefined,
      attachments: parseAttachments(envelope.attachments),
      deliverables: parseDeliverables(envelope.deliverables),
      preview: previewObj
        ? {
            markdown: typeof previewObj.markdown === 'string' ? previewObj.markdown : undefined,
            excerpt: typeof previewObj.excerpt === 'string' ? previewObj.excerpt : undefined,
          }
        : undefined,
      error: errorObj
        ? {
            code: typeof errorObj.code === 'string' ? errorObj.code : undefined,
            message: typeof errorObj.message === 'string' ? errorObj.message : 'Workstation request failed',
            logId: typeof errorObj.log_id === 'string' ? errorObj.log_id : undefined,
          }
        : undefined,
      logId: typeof envelope.log_id === 'string' ? envelope.log_id : undefined,
      truncated,
      hasEnvelope: true,
    };
  }

  if (update.status === 'pending' || update.status === 'in_progress') {
    return {
      action: hints.action,
      status: hints.action === 'status' ? 'checking' : 'creating',
      draftId: hints.draftId,
      title: hints.title,
      attachments: [],
      deliverables: [],
      truncated,
      hasEnvelope: false,
    };
  }

  return {
    action: hints.action,
    status: 'failed',
    draftId: hints.draftId,
    title: hints.title,
    attachments: [],
    deliverables: [],
    error: {
      message: output ? output.slice(0, 400) : 'Workstation command failed without structured output.',
    },
    truncated,
    hasEnvelope: false,
  };
};

/**
 * Format byte sizes concisely for attachments and deliverables.
 */
export const formatTaskFileSize = (bytes?: number): string => {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

/**
 * Return true when Studio's built-in PreviewPanel can render the file format inline
 * (e.g. PDF, DOCX, XLSX, PPTX, Markdown, CSV, images).
 */
export const canPreviewDeliverableInline = (fileName: string): boolean => {
  return getContentTypeByExtension(fileName) !== 'unsupported';
};

/**
 * Build a clean read-only Markdown summary document for Studio's PreviewPanel.
 */
export const buildWorkstationSummaryMarkdown = (task: ParsedWorkstationTask): string => {
  const lines: string[] = [];
  lines.push(`# ${task.title || task.draftId || 'Workstation Task'}`);
  lines.push('');
  if (task.draftId) {
    lines.push(`- **Task ID**: \`${task.draftId}\``);
  }
  if (task.taskStatus) {
    lines.push(`- **Status**: \`${task.taskStatus}\``);
  }
  if (task.updatedAt || task.createdAt) {
    lines.push(`- **Updated**: ${task.updatedAt || task.createdAt}`);
  }

  const body = task.preview?.markdown || task.preview?.excerpt || task.summary;
  if (body) {
    lines.push('');
    lines.push(body);
  }

  if (task.attachments.length > 0) {
    lines.push('');
    lines.push('## Attachments');
    for (const file of task.attachments) {
      const size = formatTaskFileSize(file.sizeBytes);
      lines.push(`- ${file.name}${size ? ` (${size})` : ''}`);
    }
  }

  if (task.deliverables.length > 0) {
    lines.push('');
    lines.push('## Deliverables');
    for (const file of task.deliverables) {
      const size = formatTaskFileSize(file.sizeBytes);
      lines.push(`- **${file.name}** [${file.format.toUpperCase()}]${size ? ` — ${size}` : ''}`);
      if (file.previewExcerpt) {
        lines.push(`  > ${file.previewExcerpt}`);
      }
    }
  }

  return lines.join('\n');
};
