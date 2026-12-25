/**
 * Copyright (c) 2026 TaKeN.PL Usługi Informatyczne Marek Królikowski
 * Original author: Marek Królikowski (TaKeN)
 * Original project: https://github.com/takenek/homebridge-xiaomi-air-purifier-modern
 * SPDX-License-Identifier: MIT
 * See LICENSE and COPYRIGHT for the license and attribution notices.
 */

import { isIP } from "node:net";
import type {
  API,
  DynamicPlatformPlugin,
  Logging,
  PlatformAccessory,
  PlatformConfig,
} from "homebridge" with { "resolution-mode": "import" };
import { AirPurifierAccessory } from "./accessories/air-purifier";
import { DeviceClient } from "./core/device-client";
import { ModernMiioTransport } from "./core/miio-transport";
import { DEFAULT_RETRY_POLICY } from "./core/retry";
import { createScopedLogger, sanitizeLogMessage } from "./core/scoped-logger";
import type { AirPurifierModel } from "./core/types";

export const PLATFORM_NAME = "XiaomiMiAirPurifier";
export const PLUGIN_NAME = "homebridge-xiaomi-air-purifier-modern";
export const AUTHOR_NOTICE =
  "Created and maintained by Marek Królikowski (TaKeN) - https://github.com/takenek/homebridge-xiaomi-air-purifier-modern";

const SUPPORTED_MODELS: readonly AirPurifierModel[] = [
  "zhimi.airpurifier.2h",
  "zhimi.airpurifier.2s",
  "zhimi.airpurifier.3",
  "zhimi.airpurifier.3h",
  "zhimi.airpurifier.4",
  "zhimi.airpurifier.pro",
];
const VALID_MODELS = new Set<AirPurifierModel>(SUPPORTED_MODELS);
const TOKEN_PATTERN = /^[0-9a-fA-F]{32}$/;

export interface DeviceConfig {
  name?: string;
  address?: string;
  token?: string;
  model?: string;
  enableAirQuality?: boolean;
  enableTemperature?: boolean;
  enableHumidity?: boolean;
  filterChangeThreshold?: number;
  connectTimeoutMs?: number;
  operationTimeoutMs?: number;
  reconnectDelayMs?: number;
  keepAliveIntervalMs?: number;
  operationPollIntervalMs?: number;
  sensorPollIntervalMs?: number;
  transportResetThreshold?: number;
  transportResetCooldownMs?: number;
  exposeFilterReplaceAlertSensor?: boolean;
  enableChildLockControl?: boolean;
  maskDeviceAddressInLogs?: boolean;
}

export interface ValidatedDeviceConfig {
  name: string;
  address: string;
  token: string;
  model: AirPurifierModel;
}

export const maskAddress = (address: string): string => {
  const segments = address.split(".");
  if (segments.length !== 4) {
    return "[masked]";
  }

  return `${segments[0]}.${segments[1]}.*.*`;
};

const trimOrEmpty = (value: unknown): string =>
  typeof value === "string" ? value.trim() : "";

export const formatDeviceLabel = (
  config: DeviceConfig,
  index: number,
): string => {
  const number = `#${index + 1}`;
  // A-07/A-09: tolerate a null/non-object entry (optional chaining) and strip
  // control characters from the untrusted name before it reaches the log.
  const name = sanitizeLogMessage(trimOrEmpty(config?.name));
  return name ? `${number} ("${name}")` : number;
};

export const validateDeviceConfig = (
  config: DeviceConfig,
): ValidatedDeviceConfig => {
  const missing: string[] = [];
  const invalid: string[] = [];

  const name = trimOrEmpty(config.name);
  if (!name) {
    missing.push("name");
  }

  const address = trimOrEmpty(config.address);
  if (!address) {
    missing.push("address");
  } else if (isIP(address) !== 4) {
    invalid.push("address");
  }

  const token = trimOrEmpty(config.token);
  if (!token) {
    missing.push("token");
  } else if (!TOKEN_PATTERN.test(token)) {
    invalid.push("token");
  }

  const model = trimOrEmpty(config.model);
  if (!model) {
    missing.push("model");
  } else if (!VALID_MODELS.has(model as AirPurifierModel)) {
    invalid.push("model");
  }

  if (missing.length > 0 || invalid.length > 0) {
    const parts: string[] = [];
    if (missing.length > 0) {
      const label =
        missing.length === 1
          ? "missing required config field"
          : "missing required config fields";
      parts.push(`${label}: ${missing.join(", ")}`);
    }
    if (invalid.length > 0) {
      const label =
        invalid.length === 1 ? "invalid config field" : "invalid config fields";
      parts.push(`${label}: ${invalid.join(", ")}`);
    }
    throw new Error(parts.join("; "));
  }

  return {
    name,
    address,
    token,
    model: model as AirPurifierModel,
  };
};

export const normalizeThreshold = (value: unknown): number => {
  const numericValue =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number(value)
        : Number.NaN;

  if (!Number.isFinite(numericValue)) {
    return 10;
  }

  return Math.max(0, Math.min(100, Math.round(numericValue)));
};

// A-05 (CWE-20 / CWE-400): hard upper bound for any value that feeds a Node.js
// timer. Node clamps a delay above the signed-32-bit limit (~24.8 days) to 1 ms,
// so an unbounded "very long" interval silently degrades into a 1 ms busy loop.
// 24 h sits comfortably below that ceiling while covering every realistic
// interval/timeout, and stops a misconfigured value from becoming a hot loop.
export const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;

// A-05: defence-in-depth cap for the auto-reset threshold. A genuinely useful
// value is a handful; anything beyond this is a configuration mistake.
export const MAX_RESET_THRESHOLD = 1000;

export const normalizeTimeout = (
  value: unknown,
  fallbackMs: number,
  minMs = 100,
): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallbackMs;
  }

  return Math.min(MAX_TIMEOUT_MS, Math.max(minMs, Math.round(value)));
};

export const normalizeNonNegativeInt = (
  value: unknown,
  fallback: number,
  max = Number.MAX_SAFE_INTEGER,
): number => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return fallback;
  }

  return Math.min(max, Math.max(0, Math.round(value)));
};

export const normalizeBoolean = (
  value: unknown,
  fallback: boolean,
): boolean => {
  if (typeof value !== "boolean") {
    return fallback;
  }

  return value;
};

export class XiaomiAirPurifierPlatform implements DynamicPlatformPlugin {
  private readonly cachedAccessories: PlatformAccessory[] = [];
  private readonly activeAccessoryUuids = new Set<string>();
  private readonly devices: DeviceConfig[];

  public constructor(
    private readonly log: Logging,
    config: PlatformConfig,
    private readonly api: API,
  ) {
    this.devices = Array.isArray(config.devices) ? config.devices : [];

    this.log.info(AUTHOR_NOTICE);

    this.log.debug(
      "Platform initialized with %d device(s).",
      this.devices.length,
    );

    this.api.on("didFinishLaunching", () => {
      this.discoverDevices();
    });
  }

  public configureAccessory(accessory: PlatformAccessory): void {
    this.log.debug("Restoring cached accessory: %s", accessory.displayName);
    this.cachedAccessories.push(accessory);
  }

  private discoverDevices(): void {
    this.devices.forEach((deviceConfig, index) => {
      // A-09 (CWE-20): reject a null/non-object list entry with an index-based
      // label BEFORE any dereference. Otherwise a `null` entry throws inside
      // setupDevice, and the catch block's formatDeviceLabel dereferences it
      // again — the secondary exception escapes forEach and aborts discovery
      // (and stale-accessory cleanup) for every remaining device.
      if (deviceConfig === null || typeof deviceConfig !== "object") {
        const received = deviceConfig === null ? "null" : typeof deviceConfig;
        this.log.error(
          `Skipping invalid device entry #${index + 1}: expected an object, received ${received}.`,
        );
        return;
      }

      try {
        this.setupDevice(deviceConfig);
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        const label = formatDeviceLabel(deviceConfig, index);
        this.log.error(`Failed to configure device ${label}: ${message}`);
      }
    });

    const staleAccessories = this.cachedAccessories.filter(
      (accessory) => !this.activeAccessoryUuids.has(accessory.UUID),
    );
    if (staleAccessories.length > 0) {
      this.log.info(
        "Removing %d stale cached accessory(ies).",
        staleAccessories.length,
      );
      this.api.unregisterPlatformAccessories(
        PLUGIN_NAME,
        PLATFORM_NAME,
        staleAccessories,
      );
    }
  }

  private setupDevice(deviceConfig: DeviceConfig): void {
    const { name, address, token, model } = validateDeviceConfig(deviceConfig);
    const filterChangeThreshold = normalizeThreshold(
      deviceConfig.filterChangeThreshold,
    );
    const enableAirQuality = normalizeBoolean(
      deviceConfig.enableAirQuality,
      true,
    );
    const enableTemperature = normalizeBoolean(
      deviceConfig.enableTemperature,
      true,
    );
    const enableHumidity = normalizeBoolean(deviceConfig.enableHumidity, true);
    const connectTimeoutMs = normalizeTimeout(
      deviceConfig.connectTimeoutMs,
      15_000,
    );
    const operationTimeoutMs = normalizeTimeout(
      deviceConfig.operationTimeoutMs,
      15_000,
    );
    const reconnectDelayMs = normalizeTimeout(
      deviceConfig.reconnectDelayMs,
      15_000,
    );
    const keepAliveIntervalMs = normalizeTimeout(
      deviceConfig.keepAliveIntervalMs,
      60_000,
      1_000,
    );
    const operationPollIntervalMs = normalizeTimeout(
      deviceConfig.operationPollIntervalMs,
      10_000,
      1_000,
    );
    const sensorPollIntervalMs = normalizeTimeout(
      deviceConfig.sensorPollIntervalMs,
      30_000,
      1_000,
    );
    const transportResetThreshold = normalizeNonNegativeInt(
      deviceConfig.transportResetThreshold,
      12,
      MAX_RESET_THRESHOLD,
    );
    const transportResetCooldownMs = normalizeTimeout(
      deviceConfig.transportResetCooldownMs,
      5 * 60 * 1000,
      1_000,
    );
    const exposeFilterReplaceAlertSensor = normalizeBoolean(
      deviceConfig.exposeFilterReplaceAlertSensor,
      false,
    );
    const enableChildLockControl = normalizeBoolean(
      deviceConfig.enableChildLockControl,
      false,
    );

    // A-08 (CWE-200): mask the device IP in logs by default so the LAN topology
    // is not exposed in runtime logs unless the operator explicitly opts out.
    const maskDeviceAddressInLogs = normalizeBoolean(
      deviceConfig.maskDeviceAddressInLogs,
      true,
    );
    const displayAddress = maskDeviceAddressInLogs
      ? maskAddress(address)
      : address;

    const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:${address}`);
    this.activeAccessoryUuids.add(uuid);

    let platformAccessory = this.cachedAccessories.find(
      (acc) => acc.UUID === uuid,
    );
    let isNew = false;

    if (!platformAccessory) {
      platformAccessory = new this.api.platformAccessory(name, uuid);
      isNew = true;
    }

    // Per-device scoped logger so every device-level line is tagged with the
    // configured name (`[<name>] ...`). Without this, low-level transport and
    // poll-failure messages are indistinguishable across multiple purifiers.
    const deviceLog = createScopedLogger(this.log, name);

    const transport = new ModernMiioTransport({
      address,
      token,
      model,
      connectTimeoutMs,
      operationTimeoutMs,
      logger: deviceLog,
    });
    const client = new DeviceClient(transport, deviceLog, {
      operationPollIntervalMs,
      sensorPollIntervalMs,
      keepAliveIntervalMs,
      transportResetThreshold,
      transportResetCooldownMs,
      retryPolicy: {
        ...DEFAULT_RETRY_POLICY,
        maxDelayMs: reconnectDelayMs,
      },
    });

    new AirPurifierAccessory(
      this.api,
      deviceLog,
      name,
      displayAddress,
      client,
      model,
      filterChangeThreshold,
      {
        enableAirQuality,
        enableTemperature,
        enableHumidity,
        exposeFilterReplaceAlertSensor,
        enableChildLockControl,
      },
      platformAccessory,
    );

    if (isNew) {
      this.log.info("Registering new accessory: %s", name);
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [
        platformAccessory,
      ]);
    } else {
      this.log.info("Updating existing accessory: %s", name);
      this.api.updatePlatformAccessories([platformAccessory]);
    }
  }
}
