/**
 * Copyright (c) 2026 TaKeN.PL Usługi Informatyczne Marek Królikowski
 * Original author: Marek Królikowski (TaKeN)
 * Original project: https://github.com/takenek/homebridge-xiaomi-air-purifier-modern
 * SPDX-License-Identifier: MIT
 * See LICENSE and COPYRIGHT for the license and attribution notices.
 */

export type AirPurifierModel =
  | "zhimi.airpurifier.2h"
  | "zhimi.airpurifier.2s"
  | "zhimi.airpurifier.3"
  | "zhimi.airpurifier.3h"
  | "zhimi.airpurifier.4"
  | "zhimi.airpurifier.pro";

export type DeviceMode = "auto" | "sleep" | "idle" | "favorite";

export interface DeviceState {
  power: boolean;
  fan_level: number;
  mode: DeviceMode;
  temperature: number;
  humidity: number;
  aqi: number;
  filter1_life: number;
  child_lock: boolean;
  led: boolean;

  motor1_speed: number;
  use_time: number;
  purify_volume: number;
}

export const READ_PROPERTIES = [
  "power",
  "fan_level",
  "mode",
  "temperature",
  "humidity",
  "aqi",
  "filter1_life",
  "child_lock",
  "led",

  "motor1_speed",
  "use_time",
  "purify_volume",
] as const;

export type ReadProperty = (typeof READ_PROPERTIES)[number];

export interface MiioTransport {
  getProperties(props: readonly ReadProperty[]): Promise<DeviceState>;
  setProperty(method: string, params: readonly unknown[]): Promise<void>;
  close(): Promise<void>;
  /**
   * Force-recreate the underlying transport state (UDP socket, MIIO session,
   * cached protocol mode, message-id counter). Used by DeviceClient to break
   * out of stuck device-side states (e.g. firmware that keeps returning
   * `MIIO error -5001` from the same source port until the client reconnects)
   * without requiring a Homebridge restart.
   */
  reset(): Promise<void>;
}
