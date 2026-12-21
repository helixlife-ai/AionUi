/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IMessageAcpToolCall } from '@/common/chat/chatLib';
import MessageAcpToolCall from '@/renderer/pages/conversation/Messages/acp/MessageAcpToolCall';
import WorkstationTaskCard from '@/renderer/pages/conversation/Messages/acp/WorkstationTaskCard';
import {
  extractWorkstationTaskFromToolCall,
  isWorkstationTaskToolCall,
} from '@/renderer/pages/conversation/Messages/acp/WorkstationTaskCard/parser';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockOpenPreview = vi.fn();
const mockDownloadFileFromPath = vi.fn();
const mockResolvePreviewPayload = vi.fn();
const mockUpgradeFileRef = vi.fn();
const mockGetConversationMessage = vi.fn();
const mockMessageSuccess = vi.fn();
const mockMessageError = vi.fn();

let mockIsMobile = false;

vi.mock('@/common', () => ({
  ipcBridge: {
    database: {
      getConversationMessage: {
        invoke: (...args: unknown[]) => mockGetConversationMessage(...args),
      },
    },
  },
}));

vi.mock('@/renderer/hooks/context/ConversationContext', () => ({
  useConversationContextSafe: () => ({
    conversation_id: 'conv-1',
    workspace: '/agent_hub/demo',
  }),
}));

vi.mock('@/renderer/hooks/context/LayoutContext', () => ({
  useLayoutContext: () => ({
    isMobile: mockIsMobile,
    siderCollapsed: false,
    setSiderCollapsed: vi.fn(),
  }),
}));

vi.mock('@/renderer/pages/conversation/Preview/context/PreviewContext', () => ({
  useOptionalPreviewContext: () => ({
    openPreview: mockOpenPreview,
  }),
}));

vi.mock('@/renderer/pages/conversation/explorer/currentProjectStore', () => ({
  getCurrentProject: () => null,
}));

vi.mock('@/renderer/utils/file/previewPayload', () => ({
  resolvePreviewPayload: (...args: unknown[]) => mockResolvePreviewPayload(...args),
  upgradeFileRef: (...args: unknown[]) => mockUpgradeFileRef(...args),
}));

vi.mock('@/renderer/utils/file/download', () => ({
  downloadFileFromPath: (...args: unknown[]) => mockDownloadFileFromPath(...args),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@arco-design/web-react', () => ({
  Card: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  Tag: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
  Button: ({
    children,
    onClick,
    icon,
    loading: _loading,
    ...props
  }: {
    children?: React.ReactNode;
    onClick?: () => void;
    icon?: React.ReactNode;
    loading?: boolean;
  }) => (
    <button type='button' onClick={onClick} {...props}>
      {icon}
      {children}
    </button>
  ),
  Tooltip: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  Message: {
    useMessage: () => [{ success: mockMessageSuccess, error: mockMessageError }, null],
  },
}));

vi.mock('@renderer/components/Markdown', () => ({
  __esModule: true,
  default: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@/renderer/components/media/LocalImageView', () => ({
  __esModule: true,
  default: () => <img alt='mock' />,
}));

vi.mock('@/renderer/components/base/FileChangesPanel', () => ({
  __esModule: true,
  default: () => <div />,
}));

vi.mock('@/renderer/hooks/file/useDiffPreviewHandlers', () => ({
  useDiffPreviewHandlers: () => ({
    handleFileClick: vi.fn(),
    handleDiffClick: vi.fn(),
  }),
}));

const makeAcpMessage = (
  update: Partial<IMessageAcpToolCall['content']['update']>,
  extraContent?: Record<string, unknown>
): IMessageAcpToolCall => ({
  id: 'msg-ws-1',
  msg_id: 'msg-ws-1',
  conversation_id: 'conv-1',
  type: 'acp_tool_call',
  content: {
    sessionId: 'sess-1',
    update: {
      sessionUpdate: 'tool_call_update',
      tool_call_id: 'call-ws-1',
      status: 'completed',
      title: 'Bash',
      kind: 'execute',
      ...update,
    },
    ...extraContent,
  } as IMessageAcpToolCall['content'],
});

describe('WorkstationTaskCard parser', () => {
  it('detects in-progress workstation-cli calls and extracts title hints', () => {
    const msg = makeAcpMessage({
      status: 'in_progress',
      rawInput: { command: 'workstation-cli create-draft --title "Quarterly Report"' },
    });

    expect(isWorkstationTaskToolCall(msg)).toBe(true);
    const parsed = extractWorkstationTaskFromToolCall(msg);
    expect(parsed).toMatchObject({
      action: 'create_draft',
      status: 'creating',
      title: 'Quarterly Report',
      hasEnvelope: false,
    });
  });

  it('ignores unrelated shell commands', () => {
    const msg = makeAcpMessage({
      status: 'completed',
      rawInput: { command: 'ls -la /agent_hub' },
      content: [{ type: 'content', content: { type: 'text', text: 'total 0' } }],
    });

    expect(isWorkstationTaskToolCall(msg)).toBe(false);
    expect(extractWorkstationTaskFromToolCall(msg)).toBeNull();
  });

  it('falls back to a failed task when workstation-cli exits without a JSON envelope', () => {
    const msg = makeAcpMessage({
      status: 'failed',
      rawInput: { command: 'workstation-cli status draft_404' },
      content: [{ type: 'content', content: { type: 'text', text: 'ECONNREFUSED 127.0.0.1:8000' } }],
    });

    const parsed = extractWorkstationTaskFromToolCall(msg);
    expect(parsed).toMatchObject({
      action: 'status',
      status: 'failed',
      draftId: 'draft_404',
    });
    expect(parsed?.error?.message).toContain('ECONNREFUSED');
  });
});

describe('WorkstationTaskCard UI', () => {
  beforeEach(() => {
    mockIsMobile = false;
    mockOpenPreview.mockReset();
    mockDownloadFileFromPath.mockReset().mockResolvedValue(undefined);
    mockResolvePreviewPayload.mockReset().mockResolvedValue({
      content: '',
      oversized: false,
      sizeBytes: 4096,
      thresholdBytes: 10_000_000,
    });
    mockUpgradeFileRef.mockReset().mockImplementation(async (ref: unknown) => ref);
    mockGetConversationMessage.mockReset();
    mockMessageSuccess.mockReset();
    mockMessageError.mockReset();
  });

  it('routes workstation-cli tool calls from MessageAcpToolCall to WorkstationTaskCard and opens summary preview on desktop', () => {
    const envelope = {
      __aion_workstation_task__: 1,
      action: 'create_draft',
      status: 'created',
      task_status: 'DRAFT',
      draft_id: 'draft_101',
      title: 'Q4 Summary Draft',
      summary: 'Draft summary ready for review.',
      attachments: [{ name: 'notes.md', size_bytes: 2048 }],
      deliverables: [],
      preview: {
        markdown: '## Draft Summary\nPrepared from workspace notes.',
        excerpt: 'Prepared from workspace notes.',
      },
    };

    render(
      <MessageAcpToolCall
        message={makeAcpMessage({
          rawInput: { command: 'workstation-cli create-draft --title "Q4 Summary Draft"' },
          content: [{ type: 'content', content: { type: 'text', text: JSON.stringify(envelope) } }],
        })}
      />
    );

    const card = screen.getByTestId('workstation-task-card');
    expect(card).toHaveAttribute('data-workstation-status', 'created');
    expect(screen.getByText('Q4 Summary Draft')).toBeInTheDocument();
    expect(screen.getByText('draft_101')).toBeInTheDocument();
    expect(screen.getByText('notes.md')).toBeInTheDocument();

    fireEvent.click(screen.getByText('messages.workstation.openPreviewPanel'));
    expect(mockOpenPreview).toHaveBeenCalledWith(
      expect.stringContaining('# Q4 Summary Draft'),
      'markdown',
      expect.objectContaining({ title: 'Q4 Summary Draft', editable: false }),
      { replace: true }
    );
  });

  it('renders completed PDF and Word deliverables and previews or downloads them in-session without external redirects', async () => {
    const envelope = {
      __aion_workstation_task__: 1,
      action: 'status',
      status: 'completed',
      task_status: 'COMPLETED',
      draft_id: 'draft_202',
      title: 'Final Report Delivery',
      summary: 'Two deliverable files are ready.',
      attachments: [],
      deliverables: [
        {
          id: 'del-pdf',
          name: 'final-report.pdf',
          format: 'pdf',
          size_bytes: 204800,
          local_path: '/agent_hub/demo/workstation-outputs/draft_202/final-report.pdf',
          preview_excerpt: 'Page 1 overview',
        },
        {
          id: 'del-docx',
          name: 'final-report.docx',
          format: 'docx',
          size_bytes: 102400,
          local_path: '/agent_hub/demo/workstation-outputs/draft_202/final-report.docx',
        },
        {
          id: 'del-legacy-doc',
          name: 'appendix.doc',
          format: 'doc',
          size_bytes: 51200,
          local_path: '/agent_hub/demo/workstation-outputs/draft_202/appendix.doc',
        },
      ],
    };

    render(
      <WorkstationTaskCard
        message={makeAcpMessage({
          rawInput: { command: 'workstation-cli status draft_202' },
          content: [{ type: 'content', content: { type: 'text', text: JSON.stringify(envelope) } }],
        })}
      />
    );

    expect(screen.getByTestId('workstation-deliverables')).toBeInTheDocument();
    expect(screen.getByText('final-report.pdf')).toBeInTheDocument();
    expect(screen.getByText('final-report.docx')).toBeInTheDocument();
    expect(screen.getByText('appendix.doc')).toBeInTheDocument();

    // PDF and DOCX offer inline Preview buttons; legacy .doc offers download-only notice.
    const previewButtons = screen.getAllByText('messages.workstation.preview');
    expect(previewButtons).toHaveLength(2);

    fireEvent.click(previewButtons[0]);
    await waitFor(() => {
      expect(mockOpenPreview).toHaveBeenCalledWith(
        '',
        'pdf',
        expect.objectContaining({
          title: 'final-report.pdf',
          file_path: '/agent_hub/demo/workstation-outputs/draft_202/final-report.pdf',
          editable: false,
        }),
        { replace: true }
      );
    });

    fireEvent.click(previewButtons[1]);
    await waitFor(() => {
      expect(mockOpenPreview).toHaveBeenCalledWith(
        '',
        'word',
        expect.objectContaining({
          title: 'final-report.docx',
          file_path: '/agent_hub/demo/workstation-outputs/draft_202/final-report.docx',
          editable: false,
        }),
        { replace: true }
      );
    });

    const downloadButtons = screen.getAllByText('messages.workstation.download');
    fireEvent.click(downloadButtons[2]);
    await waitFor(() => {
      expect(mockDownloadFileFromPath).toHaveBeenCalledWith(
        '/agent_hub/demo/workstation-outputs/draft_202/appendix.doc',
        'appendix.doc',
        '/agent_hub/demo'
      );
    });
  });

  it('renders error details with error code and log ID and hides desktop-only split preview action on mobile', () => {
    mockIsMobile = true;
    const envelope = {
      __aion_workstation_task__: 1,
      action: 'create_draft',
      status: 'failed',
      task_status: 'FAILED',
      title: 'Blocked Upload',
      attachments: [],
      deliverables: [],
      error: {
        code: 'ATTACHMENT_TYPE_NOT_ALLOWED',
        message: 'Executable files are not permitted.',
        log_id: 'log-fail-9',
      },
    };

    render(
      <WorkstationTaskCard
        message={makeAcpMessage({
          rawInput: { command: 'workstation-cli create-draft --title "Blocked Upload"' },
          content: [{ type: 'content', content: { type: 'text', text: JSON.stringify(envelope) } }],
        })}
      />
    );

    expect(screen.getByTestId('workstation-task-error')).toBeInTheDocument();
    expect(screen.getByText('Executable files are not permitted.')).toBeInTheDocument();
    expect(screen.queryByText('messages.workstation.openPreviewPanel')).not.toBeInTheDocument();

    fireEvent.click(screen.getByText('messages.workstation.errorDetails'));
    expect(screen.getByText('ATTACHMENT_TYPE_NOT_ALLOWED')).toBeInTheDocument();
    expect(screen.getByText('log-fail-9')).toBeInTheDocument();
  });

  it('recovers full envelope via getConversationMessage when compact history truncated output', async () => {
    const fullEnvelope = {
      __aion_workstation_task__: 1,
      action: 'status',
      status: 'completed',
      task_status: 'COMPLETED',
      draft_id: 'draft_trunc',
      title: 'Recovered Completed Task',
      attachments: [],
      deliverables: [],
    };

    mockGetConversationMessage.mockResolvedValueOnce(
      makeAcpMessage({
        rawInput: { command: 'workstation-cli status draft_trunc' },
        content: [{ type: 'content', content: { type: 'text', text: JSON.stringify(fullEnvelope) } }],
      })
    );

    render(
      <WorkstationTaskCard
        message={makeAcpMessage(
          {
            rawInput: { command: 'workstation-cli status draft_trunc' },
            content: [{ type: 'content', content: { type: 'text', text: '{"__aion_workstation_task__":1,' } }],
          },
          { _compact: { truncated: true } }
        )}
      />
    );

    await waitFor(() => {
      expect(screen.getByText('Recovered Completed Task')).toBeInTheDocument();
    });
    expect(mockGetConversationMessage).toHaveBeenCalledWith({
      conversation_id: 'conv-1',
      message_id: 'msg-ws-1',
    });
  });
});
