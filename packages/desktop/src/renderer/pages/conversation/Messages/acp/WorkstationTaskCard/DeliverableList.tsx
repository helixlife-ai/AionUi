/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { localFileRef } from '@/common/types/chatFile';
import { getCurrentProject } from '@/renderer/pages/conversation/explorer/currentProjectStore';
import { useOptionalPreviewContext } from '@/renderer/pages/conversation/Preview/context/PreviewContext';
import { getContentTypeByExtension, getFileExtension } from '@/renderer/pages/conversation/Preview/fileUtils';
import { downloadFileFromPath } from '@/renderer/utils/file/download';
import { resolvePreviewPayload, upgradeFileRef } from '@/renderer/utils/file/previewPayload';
import { Button, Message, Tag, Tooltip } from '@arco-design/web-react';
import { Download, FileDisplay, FileExcel, FilePdf, FilePpt, FileText, FileWord, PreviewOpen } from '@icon-park/react';
import React, { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { canPreviewDeliverableInline, formatTaskFileSize, type WorkstationDeliverable } from './parser';
import styles from './WorkstationTaskCard.module.css';

type DeliverableListProps = {
  deliverables: WorkstationDeliverable[];
  workspace?: string;
};

const renderFormatIcon = (format: string) => {
  switch (format.toLowerCase()) {
    case 'pdf':
      return <FilePdf theme='outline' size='16' />;
    case 'docx':
    case 'doc':
      return <FileWord theme='outline' size='16' />;
    case 'xlsx':
    case 'xls':
    case 'csv':
      return <FileExcel theme='outline' size='16' />;
    case 'pptx':
    case 'ppt':
      return <FilePpt theme='outline' size='16' />;
    case 'md':
    case 'markdown':
    case 'txt':
      return <FileText theme='outline' size='16' />;
    default:
      return <FileDisplay theme='outline' size='16' />;
  }
};

const DeliverableList: React.FC<DeliverableListProps> = ({ deliverables, workspace }) => {
  const { t } = useTranslation();
  const preview = useOptionalPreviewContext();
  const [messageApi, messageContext] = Message.useMessage();
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [openingId, setOpeningId] = useState<string | null>(null);

  const handleOpenDeliverable = useCallback(
    async (item: WorkstationDeliverable) => {
      if (!item.localPath || !preview) return;
      setOpeningId(item.id);
      const contentType = getContentTypeByExtension(item.name);
      const ext = getFileExtension(item.name);
      try {
        const fileRef = await upgradeFileRef(localFileRef(item.localPath), getCurrentProject());
        const payload = await resolvePreviewPayload(fileRef, contentType);
        preview.openPreview(
          payload.content,
          contentType,
          {
            title: item.name,
            file_name: item.name,
            fileRef,
            file_path: item.localPath,
            workspace,
            language: ext,
            editable: false,
            oversized: payload.oversized,
            sizeBytes: payload.sizeBytes,
            thresholdBytes: payload.thresholdBytes,
            lastModified: payload.lastModified,
          },
          { replace: true }
        );
      } catch {
        const fileRef = localFileRef(item.localPath);
        preview.openPreview(
          '',
          contentType,
          {
            title: item.name,
            file_name: item.name,
            fileRef,
            file_path: item.localPath,
            workspace,
            language: ext,
            editable: false,
            missingFile: true,
          },
          { replace: true }
        );
      } finally {
        setOpeningId(null);
      }
    },
    [preview, workspace]
  );

  const handleDownloadDeliverable = useCallback(
    async (item: WorkstationDeliverable) => {
      if (!item.localPath) return;
      setDownloadingId(item.id);
      try {
        await downloadFileFromPath(item.localPath, item.name, workspace);
        messageApi.success(t('messages.workstation.downloadSuccess'));
      } catch (error) {
        console.error('[WorkstationTaskCard] Failed to download deliverable:', error);
        messageApi.error(t('messages.workstation.downloadFailed'));
      } finally {
        setDownloadingId(null);
      }
    },
    [messageApi, t, workspace]
  );

  if (deliverables.length === 0) return null;

  return (
    <div className={styles.section} data-testid='workstation-deliverables'>
      {messageContext}
      <div className={styles.sectionLabel}>{t('messages.workstation.deliverables')}</div>
      <div className={styles.deliverableList}>
        {deliverables.map((item) => {
          const sizeLabel = formatTaskFileSize(item.sizeBytes);
          const inlinePreviewable = canPreviewDeliverableInline(item.name);
          const hasLocalFile = Boolean(item.localPath);

          return (
            <div key={item.id} className={styles.deliverableItem} data-testid={`workstation-deliverable-${item.id}`}>
              <div className={styles.deliverableInfo}>
                <span className={styles.deliverableIcon}>{renderFormatIcon(item.format)}</span>
                <div className={styles.deliverableMeta}>
                  <div className={styles.deliverableTitleRow}>
                    <Tooltip content={item.name}>
                      <span className={styles.deliverableName}>{item.name}</span>
                    </Tooltip>
                    <Tag size='small' bordered>
                      {item.format.toUpperCase()}
                    </Tag>
                    {sizeLabel && <span className={styles.mutedText}>{sizeLabel}</span>}
                  </div>
                  {item.previewExcerpt && <div className={styles.deliverableExcerpt}>{item.previewExcerpt}</div>}
                  {!hasLocalFile && (
                    <div className={styles.deliverableNotice}>
                      {item.downloadError || t('messages.workstation.fileNotDownloaded')}
                    </div>
                  )}
                </div>
              </div>

              {hasLocalFile && (
                <div className={styles.deliverableActions}>
                  {preview && inlinePreviewable ? (
                    <Button
                      type='primary'
                      size='mini'
                      loading={openingId === item.id}
                      icon={<PreviewOpen theme='outline' size='13' />}
                      onClick={() => void handleOpenDeliverable(item)}
                    >
                      {t('messages.workstation.preview')}
                    </Button>
                  ) : (
                    !inlinePreviewable && (
                      <Tooltip content={t('messages.workstation.previewUnavailable')}>
                        <span className={styles.mutedText}>{t('messages.workstation.previewUnavailable')}</span>
                      </Tooltip>
                    )
                  )}
                  <Button
                    type='secondary'
                    size='mini'
                    loading={downloadingId === item.id}
                    icon={<Download theme='outline' size='13' />}
                    onClick={() => void handleDownloadDeliverable(item)}
                  >
                    {t('messages.workstation.download')}
                  </Button>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};

export default DeliverableList;
