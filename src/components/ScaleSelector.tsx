// SPDX-License-Identifier: MIT
// Copyright (c) 2025-2026 PiesP

import { useLocale } from '@hooks/use-locale';
import {
  CONVERSION_SCALES,
  resolveScale,
  scaleLabel,
  type ConversionScale,
  type VideoMetadata,
} from '@t/conversion-types';
import type { Component } from 'solid-js';
import { createMemo, splitProps } from 'solid-js';

import OptionSelector, { type OptionSelectorOption } from './OptionSelector';

const SCALE_COLUMNS = 3;

interface ScaleSelectorProps {
  value: ConversionScale;
  onChange: (scale: ConversionScale) => void;
  inputMetadata: VideoMetadata | null;
  disabled?: boolean | undefined;
  tooltip?: string | undefined;
}

const ScaleSelector: Component<ScaleSelectorProps> = (props) => {
  const { t } = useLocale();
  const [local] = splitProps(props, ['value', 'onChange', 'disabled', 'tooltip', 'inputMetadata']);

  const getOutputResolution = (scale: ConversionScale): string | undefined => {
    if (!local.inputMetadata) {
      return undefined;
    }
    const ratio = resolveScale(scale, local.inputMetadata);
    const width = Math.max(1, Math.floor(local.inputMetadata.width * ratio));
    const height = Math.max(1, Math.floor(local.inputMetadata.height * ratio));
    return `${width}x${height}`;
  };

  const options = createMemo<OptionSelectorOption<ConversionScale>[]>(() =>
    CONVERSION_SCALES.map((value) => ({
      value,
      label: scaleLabel(value),
      description: getOutputResolution(value),
    }))
  );

  return (
    <OptionSelector
      title={t('scale.title')}
      name="scale"
      value={local.value}
      options={options()}
      onChange={local.onChange}
      disabled={local.disabled}
      columns={SCALE_COLUMNS}
      tooltip={local.tooltip}
    />
  );
};

export default ScaleSelector;
