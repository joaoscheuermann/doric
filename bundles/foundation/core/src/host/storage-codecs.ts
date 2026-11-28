import type { DescFile } from '@bufbuild/protobuf';
import { type JsonCodecs, jsonCodec } from 'storage';

import { file_doric_core_credential_v1_credential } from '../contracts/gen/doric/core/credential/v1/credential_pb.js';
import {
  file_doric_core_settings_v1_settings,
  SettingsDocumentSchema,
} from '../contracts/gen/doric/core/settings/v1/settings_pb.js';
import {
  file_doric_core_settings_generation_v1_settings_generation,
  SettingsGenerationDocumentSchema,
} from '../contracts/gen/doric/core/settings_generation/v1/settings_generation_pb.js';

/*
 * `core`'s stored types over `storage/v2`, as the JSON its stores read and
 * write (spec T4.29). Nothing in `src` imports this module until S84 wires
 * it.
 */

/**
 * The files declaring `core`'s storage types: `core.settings/v1`,
 * `core.settings-generation/v1` and `core.credential/v1`.
 */
export const coreStorageFiles: readonly DescFile[] = [
  file_doric_core_settings_v1_settings,
  file_doric_core_settings_generation_v1_settings_generation,
  file_doric_core_credential_v1_credential,
];

/**
 * The codecs of `core`'s settings types, by type id: `core.settings/v1` and
 * `core.settings-generation/v1`. `core` stores no stream.
 */
export const coreCodecs: JsonCodecs = {
  types: {
    'core.settings/v1': jsonCodec(SettingsDocumentSchema),
    'core.settings-generation/v1': jsonCodec(SettingsGenerationDocumentSchema),
  },
  streams: {},
};
