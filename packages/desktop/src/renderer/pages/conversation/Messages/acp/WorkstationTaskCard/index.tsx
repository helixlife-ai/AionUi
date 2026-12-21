/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { ipcBridge } from '@/common';
import type { IMessageAcpToolCall } from '@/common/chat/chatLib';
import { useConversationContextSafe } from '@/renderer/hooks/context/ConversationContext';
import { useLayoutContext } from '@/renderer/hooks/context/LayoutContext';
import { useOptionalPreviewContext } from '@/renderer/pages/conversation/Preview/context/PreviewContext';
import { iconColors } from '@/renderer/styles/colors';
import { Button, Tag, Tooltip } from '@arco-design/web-react';
import { CheckOne, CloseOne, Down, LoadingFour, Paperclip, PreviewOpen, Time, Up } from '@icon-park/react';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import DeliverableList from './DeliverableList';
import {
  buildWorkstationSummaryMarkdown,
  extractWorkstationTaskFromToolCall,
  formatTaskFileSize,
  type WorkstationTaskStatus,
} from './parser';
import styles from './WorkstationTaskCard.module.css';

type WorkstationTaskCardProps = {
  message: IMessageAcpToolCall;
};

const getStatusTagMeta = (
  status: WorkstationTaskStatus
): { color: string; labelKey: string; icon: React.ReactNode } => {
  switch (status) {
    case 'creating':
      return {
        color: 'arcoblue',
        labelKey: 'messages.workstation.statusCreating',
        icon: <LoadingFour theme='outline' size='16' spin fill={iconColors.primary} />,
      };
    case 'checking':
      return {
        color: 'arcoblue',
        labelKey: 'messages.workstation.statusChecking',
        icon: <LoadingFour theme='outline' size='16' spin fill={iconColors.primary} />,
      };
    case 'created':
      return {
        color: 'green',
        labelKey: 'messages.workstation.statusCreated',
        icon: <CheckOne theme='filled' size='16' fill={iconColors.success} />,
      };
    case 'running':
      return {
        color: 'orange',
        labelKey: 'messages.workstation.statusRunning',
        icon: <Time theme='outline' size='16' fill={iconColors.warning} />,
      };
    case 'completed':
      return {
        color: 'green',
        labelKey: 'messages.workstation.statusCompleted',
        icon: <CheckOne theme='filled' size='16' fill={iconColors.success} />,
      };
    case 'failed':
    default:
      return {
        color: 'red',
        labelKey: 'messages.workstation.statusFailed',
        icon: <CloseOne theme='filled' size='16' fill={iconColors.danger} />,
      };
  }
};

const WorkstationTaskCard: React.FC<WorkstationTaskCardProps> = ({ message }) => {
  const { t } = useTranslation();
  const conversationContext = useConversationContextSafe();
  const layout = useLayoutContext();
  const preview = useOptionalPreviewContext();
  const isMobile = Boolean(layout?.isMobile);

  const [fullMessage, setFullMessage] = useState<IMessageAcpToolCall | null>(null);
  const [loadingFull, setLoadingFull] = useState(false);
  const [previewExpanded, setPreviewExpanded] = useState(true);
  const [errorExpanded, setErrorExpanded] = useState(false);
  const fetchedMessageIdRef = useRef<string | null>(null);

  const activeMessage = fullMessage ?? message;
  const task = useMemo(() => extractWorkstationTaskFromToolCall(activeMessage), [activeMessage]);
  const needsFullFetch = Boolean(task && task.truncated && !task.hasEnvelope && !fullMessage);

  // If history compaction truncated stdout before the JSON envelope completed,
  // lazily fetch the complete persisted tool-call message once.
  useEffect(() => {
    if (!needsFullFetch) return;
    if (!message.conversation_id || !message.id) return;
    if (fetchedMessageIdRef.current === message.id) return;

    let cancelled = false;
    fetchedMessageIdRef.current = message.id;
    setLoadingFull(true);
    void ipcBridge.database.getConversationMessage
      .invoke({
        conversation_id: message.conversation_id,
        message_id: message.id,
      })
      .then((loaded) => {
        if (cancelled || !loaded || loaded.type !== 'acp_tool_call') return;
        setFullMessage(loaded);
      })
      .catch(() => {
        // Keep the compact fallback card when full-message fetch fails.
      })
      .finally(() => {
        if (!cancelled) setLoadingFull(false);
      });

    return () => {
      cancelled = true;
    };
  }, [message.conversation_id, message.id, needsFullFetch]);

  const handleOpenSummaryPreview = useCallback(() => {
    if (!task || !preview) return;
    const markdown = buildWorkstationSummaryMarkdown(task);
    preview.openPreview(
      markdown,
      'markdown',
      {
        title: task.title || task.draftId || t('messages.workstation.title'),
        editable: false,
      },
      { replace: true }
    );
  }, [preview, t, task]);

  if (!task) return null;

  const effectiveStatus: WorkstationTaskStatus =
    loadingFull && !task.hasEnvelope ? (task.action === 'status' ? 'checking' : 'creating') : task.status;
  const statusMeta = getStatusTagMeta(effectiveStatus);
  const inlinePreviewText = task.preview?.excerpt || task.preview?.markdown || task.summary || '';
  const hasPreviewContent = Boolean(inlinePreviewText || task.deliverables.length > 0);
  const isErrorState = effectiveStatus === 'failed';
  const showDesktopPreviewAction = Boolean(preview && hasPreviewContent && !isErrorState && !isMobile);

  return (
    <div className={styles.cardHost} data-testid='workstation-task-card' data-workstation-status={effectiveStatus}>
      <div className={`${styles.card} ${isErrorState ? styles.cardError : ''}`}>
        <div className={styles.header}>
          <div className={styles.titleGroup}>
            <span className={styles.statusIcon}>{statusMeta.icon}</span>
            <div className={styles.titleMeta}>
              <div className={styles.titleRow}>
                <span className={styles.title}>{task.title || t('messages.workstation.title')}</span>
                <Tag color={statusMeta.color} size='small'>
                  {t(statusMeta.labelKey)}
                </Tag>
              </div>
              {task.draftId && (
                <div className={styles.metaRow}>
                  <span className={styles.mutedText}>
                    {t('messages.workstation.draftId')}: <code className={styles.codeId}>{task.draftId}</code>
                  </span>
                </div>
              )}
            </div>
          </div>

          <div className={styles.headerActions}>
            {inlinePreviewText && !isErrorState && (
              <Button
                type='text'
                size='mini'
                icon={previewExpanded ? <Up size='12' /> : <Down size='12' />}
                onClick={() => setPreviewExpanded((prev) => !prev)}
              >
                {previewExpanded ? t('messages.workstation.hidePreview') : t('messages.workstation.showPreview')}
              </Button>
            )}
            {showDesktopPreviewAction && (
              <Button
                type='secondary'
                size='mini'
                icon={<PreviewOpen theme='outline' size='13' />}
                onClick={handleOpenSummaryPreview}
              >
                {t('messages.workstation.openPreviewPanel')}
              </Button>
            )}
          </div>
        </div>

        {loadingFull && <div className={styles.loadingHint}>{t('messages.workstation.loadingFullOutput')}</div>}

        {isErrorState && (
          <div className={styles.errorBox} data-testid='workstation-task-error'>
            <div className={styles.errorMessage}>{task.error?.message || t('messages.workstation.defaultError')}</div>
            {(task.error?.code || task.error?.logId || task.logId) && (
              <div className={styles.errorMetaToggle}>
                <Button
                  type='text'
                  size='mini'
                  icon={errorExpanded ? <Up size='12' /> : <Down size='12' />}
                  onClick={() => setErrorExpanded((prev) => !prev)}
                >
                  {t('messages.workstation.errorDetails')}
                </Button>
                {errorExpanded && (
                  <div className={styles.errorDetails}>
                    {task.error?.code && (
                      <div>
                        {t('messages.workstation.errorCode')}: <code>{task.error.code}</code>
                      </div>
                    )}
                    {(task.error?.logId || task.logId) && (
                      <div>
                        {t('messages.workstation.logId')}: <code>{task.error?.logId || task.logId}</code>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {!isErrorState && inlinePreviewText && previewExpanded && (
          <div className={styles.previewBox} data-testid='workstation-task-preview'>
            {inlinePreviewText}
          </div>
        )}

        {task.attachments.length > 0 && (
          <div className={styles.section} data-testid='workstation-attachments'>
            <div className={styles.sectionLabel}>{t('messages.workstation.attachments')}</div>
            <div className={styles.attachmentChips}>
              {task.attachments.map((file) => {
                const size = formatTaskFileSize(file.sizeBytes);
                return (
                  <Tooltip key={file.localPath || file.name} content={file.name}>
                    <span className={styles.attachmentChip}>
                      <Paperclip theme='outline' size='12' />
                      <span className={styles.attachmentName}>{file.name}</span>
                      {size && <span className={styles.mutedText}>{size}</span>}
                    </span>
                  </Tooltip>
                );
              })}
            </div>
          </div>
        )}

        <DeliverableList deliverables={task.deliverables} workspace={conversationContext?.workspace} />
      </div>
    </div>
  );
};

export default WorkstationTaskCard;
