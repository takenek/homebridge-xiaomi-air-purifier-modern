/**
 * Copyright (c) 2026 TaKeN.PL Usługi Informatyczne Marek Królikowski
 * Original author: Marek Królikowski (TaKeN)
 * Original project: https://github.com/takenek/homebridge-xiaomi-air-purifier-modern
 * SPDX-License-Identifier: MIT
 * See LICENSE and COPYRIGHT for the license and attribution notices.
 */

import type { DeviceMode } from "./types";

export const isAutoModeSwitchOn = (mode: DeviceMode): boolean =>
  mode === "auto";

export const isNightModeSwitchOn = (mode: DeviceMode): boolean =>
  mode === "sleep";

export const resolveModeFromAutoSwitch = (
  enabled: boolean,
  powerOn: boolean,
): Extract<DeviceMode, "auto" | "sleep"> | null => {
  if (!powerOn) {
    return null;
  }

  return enabled ? "auto" : "sleep";
};

export const resolveModeFromNightSwitch = (
  enabled: boolean,
  powerOn: boolean,
): Extract<DeviceMode, "auto" | "sleep"> | null => {
  if (!powerOn) {
    return null;
  }

  return enabled ? "sleep" : "auto";
};
