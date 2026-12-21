/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The attachment chip caps the file name at 150px and ellipsizes it. A long
 * generated-file name must still be readable, so the chip carries the full name
 * in `title` for a hover tooltip (bug 1000866).
 */

import React from 'react';
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en-US' } }) }));
vi.mock('@/common', () => ({
  ipcBridge: {
    fs: {
      getFileMetadata: { invoke: vi.fn(() => Promise.resolve({ size: 1024 })) },
      getImageBase64: { invoke: vi.fn(() => Promise.resolve('')) },
    },
  },
}));

import FilePreview from '@/renderer/components/media/FilePreview';

describe('FilePreview attachment chip', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('exposes the full file name via title for a truncated (non-image) chip', () => {
    const longName = 'a-very-long-generated-file-name-that-overflows-the-attachment-chip.docx';
    render(<FilePreview path={`/workspace/${longName}`} onRemove={() => {}} />);
    expect(screen.getByText(longName)).toHaveAttribute('title', longName);
  });
});
