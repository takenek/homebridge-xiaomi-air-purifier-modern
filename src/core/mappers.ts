/**
 * Copyright (c) 2026 TaKeN.PL Usługi Informatyczne Marek Królikowski
 * Original author: Marek Królikowski (TaKeN)
 * Original project: https://github.com/takenek/homebridge-xiaomi-air-purifier-modern
 * SPDX-License-Identifier: MIT
 * See LICENSE and COPYRIGHT for the license and attribution notices.
 */

export const FAN_LEVEL_MIN = 1;
export const FAN_LEVEL_MAX = 16;

export const fanLevelToRotationSpeed = (fanLevel: number): number => {
  const clamped = Math.max(FAN_LEVEL_MIN, Math.min(FAN_LEVEL_MAX, fanLevel));
  const ratio = (clamped - FAN_LEVEL_MIN) / (FAN_LEVEL_MAX - FAN_LEVEL_MIN);
  return Math.round(ratio * 100);
};

export const rotationSpeedToFanLevel = (speed: number): number => {
  const clamped = Math.max(0, Math.min(100, speed));
  const ratio = clamped / 100;
  return Math.round(FAN_LEVEL_MIN + ratio * (FAN_LEVEL_MAX - FAN_LEVEL_MIN));
};

export type HomeKitAirQuality = 0 | 1 | 2 | 3 | 4 | 5;

export const aqiToHomeKitAirQuality = (aqi: number): HomeKitAirQuality => {
  if (!Number.isFinite(aqi) || aqi < 0) {
    return 0;
  }

  if (aqi <= 35) {
    return 1;
  }

  if (aqi <= 75) {
    return 2;
  }

  if (aqi <= 115) {
    return 3;
  }

  if (aqi <= 150) {
    return 4;
  }

  return 5;
};
