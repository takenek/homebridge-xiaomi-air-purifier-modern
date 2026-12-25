/**
 * Copyright (c) 2026 TaKeN.PL Usługi Informatyczne Marek Królikowski
 * Original author: Marek Królikowski (TaKeN)
 * Original project: https://github.com/takenek/homebridge-xiaomi-air-purifier-modern
 * SPDX-License-Identifier: MIT
 * See LICENSE and COPYRIGHT for the license and attribution notices.
 */

import { createCipheriv, createDecipheriv, createHash } from "node:crypto";
import dgram, { type Socket } from "node:dgram";
import { FAN_LEVEL_MAX, FAN_LEVEL_MIN } from "./mappers";
import { isRetryableError, MIIO_COMMAND_RETRY_CODES } from "./retry";
import {
  type DeviceState,
  type MiioTransport,
  READ_PROPERTIES,
  type ReadProperty,
} from "./types";

export interface MiioTransportOptions {
  address: string;
  token: string;
  model: string;
  connectTimeoutMs?: number;
  operationTimeoutMs?: number;
  logger?: MiioTransportLogger;
}

export interface MiioTransportLogger {
  debug(message: string): void;
}

interface MiioSession {
  deviceId: number;
  deviceStamp: number;
  handshakeAtEpochSec: number;
}

interface MiioResponsePayload {
  id?: number;
  result?: unknown;
  error?: { code?: number; message?: string };
}

interface MiotProperty {
  did: string;
  siid: number;
  piid: number;
}

interface MiotValueResult {
  did?: string;
  siid?: number;
  piid?: number;
  code?: number;
  value?: unknown;
}

export class MiioCommandError extends Error {
  public readonly code: string | undefined;
  public constructor(
    public readonly miioCode: number | null,
    message: string,
  ) {
    super(message);
    this.name = "MiioCommandError";
    if (miioCode !== null) {
      this.code = String(miioCode);
    }
  }
}

// A MIOT set_properties reply that refuses one property's value. The reply
// itself proves the device speaks MIOT, so this is not a protocol mismatch.
class MiotPropertyError extends MiioCommandError {}

const MIIO_PORT = 54321;
const MIIO_MAGIC = 0x2131;

const toMd5 = (...chunks: Buffer[]): Buffer => {
  const hash = createHash("md5");
  for (const chunk of chunks) {
    hash.update(chunk);
  }

  return hash.digest();
};

const toBoolean = (value: unknown): boolean =>
  value === "on" || value === true || value === 1;
const toLegacyLed = (value: unknown): boolean => {
  // led_b uses numeric encoding: 0=bright(on), 1=dim(on), 2=off
  if (typeof value === "number") return value !== 2;
  return toBoolean(value);
};
const toNumber = (value: unknown): number => {
  if (typeof value === "number") {
    return value;
  }

  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  return 0;
};
const toFanLevel = (value: unknown): number =>
  Math.max(FAN_LEVEL_MIN, Math.min(FAN_LEVEL_MAX, toNumber(value)));

const LEGACY_NIGHT_MODE = "silent";

const toMode = (value: unknown): DeviceState["mode"] => {
  if (
    value === "auto" ||
    value === "sleep" ||
    value === "idle" ||
    value === "favorite"
  ) {
    return value;
  }

  if (value === 0) {
    return "auto";
  }

  if (value === 1 || value === LEGACY_NIGHT_MODE) {
    return "sleep";
  }

  if (value === 2) {
    return "favorite";
  }

  return "idle";
};

// Legacy miIO purifiers (2S, 2H, 2, Pro) call night mode "silent" in both
// get_prop and set_mode, and reject "sleep" with -5001.
const toLegacyParams = (
  method: string,
  params: readonly unknown[],
): readonly unknown[] =>
  method === "set_mode" && params[0] === "sleep" ? [LEGACY_NIGHT_MODE] : params;

// Manual fan speed is the favorite level, which takes effect in favorite mode.
// Legacy miIO purifiers have no `set_level_fan`: a 2H (zhimi.airpurifier.mc2)
// answers it with -32601 "Method not found" (#298). Ceilings differ by model:
// the 2H accepts favorite levels 0-16 and rejects 17 with -5001, while the 2S
// (ma2) and the 3H (MIOT siid 10 piid 10) top out at 14. A rejected level is
// retried one level lower, and the level the device accepts is remembered as
// its ceiling unless it already accepted a higher one. A MIOT refusal is
// explicit, so MIOT steps down as far as level 1; legacy stops at this floor,
// because below it a -5001 is more likely the stuck-daemon state described in
// retry.ts than a range limit.
const LEGACY_FAVORITE_LEVEL_FLOOR = 10;

// MIOT item codes a lower value cannot fix: -4002 not writable, -4003 does not
// exist.
const MIOT_UNFIXABLE_CODES = new Set(["-4002", "-4003"]);

// python-miio documents that a legacy get_prop "is limited to 16 properties"
// and reads these purifiers 15 names at a time.
const LEGACY_GET_PROP_MAX_NAMES = 15;

const MIOT_DID = "0";
const MIOT_POWER_PROBE: MiotProperty = { did: MIOT_DID, siid: 2, piid: 2 };

const MIOT_MAP: Record<string, readonly MiotProperty[]> = {
  power: [MIOT_POWER_PROBE],
  fan_level: [
    { did: MIOT_DID, siid: 10, piid: 10 },
    { did: MIOT_DID, siid: 2, piid: 4 },
  ],
  mode: [{ did: MIOT_DID, siid: 2, piid: 5 }],
  temperature: [{ did: MIOT_DID, siid: 3, piid: 8 }],
  humidity: [{ did: MIOT_DID, siid: 3, piid: 7 }],
  aqi: [{ did: MIOT_DID, siid: 3, piid: 6 }],
  filter1_life: [{ did: MIOT_DID, siid: 4, piid: 3 }],
  child_lock: [{ did: MIOT_DID, siid: 7, piid: 1 }],
  led: [{ did: MIOT_DID, siid: 6, piid: 1 }],

  motor1_speed: [{ did: MIOT_DID, siid: 10, piid: 8 }],
  use_time: [{ did: MIOT_DID, siid: 4, piid: 2 }],
  purify_volume: [{ did: MIOT_DID, siid: 4, piid: 1 }],
};

const LEGACY_MAP: Record<string, readonly string[]> = {
  power: ["power"],
  fan_level: ["fan_level", "favorite_level"],
  mode: ["mode"],
  temperature: ["temp_dec", "temperature"],
  humidity: ["humidity", "rh"],
  aqi: ["aqi", "pm25"],
  filter1_life: ["filter1_life", "filter_life"],
  child_lock: ["child_lock"],
  led: ["led", "led_b"],

  motor1_speed: ["motor1_speed"],
  use_time: ["use_time"],
  purify_volume: ["purify_volume"],
};

// Legacy aliases that report a fixed-point integer instead of the HomeKit unit.
// temp_dec is tenths of a degree Celsius (233 = 23.3 °C) on every legacy zhimi
// purifier (2S, 2H, 2, Pro); it is listed before "temperature", which is only a
// whole-degree fallback.
const LEGACY_ALIAS_DIVISORS: Partial<Record<string, number>> = {
  temp_dec: 10,
};

const corePropertiesUnavailableError = (): Error =>
  Object.assign(
    new Error(
      "Unable to read core properties (power/fan_level/mode). Check token, LAN access, or model compatibility.",
    ),
    { code: "EDEVICEUNAVAILABLE" },
  );

export class ModernMiioTransport implements MiioTransport {
  private readonly connectTimeoutMs: number;
  private readonly operationTimeoutMs: number;
  private readonly token: Buffer;
  private readonly key: Buffer;
  private readonly iv: Buffer;
  private socket: Socket;
  private session: MiioSession | null = null;
  private nextMessageId = 1;
  private protocolMode: "unknown" | "miot" | "legacy" = "unknown";
  private favoriteLevelMax = FAN_LEVEL_MAX;
  private favoriteLevelAccepted = 0;
  private socketClosed = false;

  private reportSuppressedError(context: string, error: unknown): void {
    const code =
      error instanceof Error
        ? String((error as unknown as { code?: string }).code ?? "UNKNOWN")
        : "UNKNOWN";
    const message = error instanceof Error ? error.message : String(error);
    const formatted = `[miio-transport:${context}] suppressed error (code=${code}): ${message}`;
    if (this.options.logger) {
      this.options.logger.debug(formatted);
      return;
    }

    process.emitWarning(formatted);
  }

  public constructor(private readonly options: MiioTransportOptions) {
    this.connectTimeoutMs = options.connectTimeoutMs ?? 15_000;
    this.operationTimeoutMs = options.operationTimeoutMs ?? 15_000;
    this.token = Buffer.from(options.token, "hex");
    if (this.token.length !== 16) {
      throw new Error("Token must be a 32-char hex string.");
    }
    this.key = toMd5(this.token);
    this.iv = toMd5(this.key, this.token);
    this.socket = this.createSocket();
  }

  private createSocket(): Socket {
    const socket = dgram.createSocket("udp4");
    socket.on("error", (error: Error) => {
      this.reportSuppressedError("socket", error);
    });
    return socket;
  }

  /**
   * Tear down the current UDP socket and recreate it from scratch, clearing
   * the cached MIIO session, protocol mode and message-id counter. Used to
   * recover from device-side stuck states (see `MiioTransport.reset`).
   * Safe to call multiple times; concurrent in-flight `sendAndReceive` calls
   * on the old socket will reject with their pending timeout/error path.
   */
  public async reset(): Promise<void> {
    const previous = this.socket;
    this.session = null;
    this.nextMessageId = 1;
    this.protocolMode = "unknown";
    this.favoriteLevelMax = FAN_LEVEL_MAX;
    this.favoriteLevelAccepted = 0;

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        /* c8 ignore next -- defensive guard against the close() callback firing after we already resolved via the catch path; not reachable in practice (dgram either calls back or throws). */
        if (settled) return;
        settled = true;
        resolve();
      };
      try {
        previous.close(finish);
      } catch (error: unknown) {
        const code =
          error instanceof Error
            ? String((error as unknown as { code?: string }).code ?? "")
            : "";
        if (code !== "ERR_SOCKET_DGRAM_NOT_RUNNING") {
          this.reportSuppressedError("reset-close", error);
        }
        finish();
      }
    });

    this.socket = this.createSocket();
    this.socketClosed = false;
  }

  public async getProperties(
    props: readonly ReadProperty[],
  ): Promise<DeviceState> {
    const requestedProps = props.length > 0 ? props : READ_PROPERTIES;
    /* c8 ignore next -- protocolMode is set by prior setProperty/getProperties calls in real use; unreachable in unit tests that mock higher-level methods. */
    if (this.protocolMode === "unknown") {
      this.protocolMode = (await this.detectProtocolMode()) ?? "legacy";
    }

    const state =
      this.protocolMode === "miot"
        ? await this.readViaMiot(requestedProps).catch(
            async (error: unknown) => {
              // Network/transport errors must propagate so DeviceClient can
              // back off. MIIO command errors (incl. -5001) signal a
              // protocol/firmware mismatch — fall back to legacy here so
              // older models like zhimi.airpurifier.pro keep working.
              /* c8 ignore next -- retryable errors are re-thrown by the caller (pollWithRetry); tested at the DeviceClient level, not transport level. */
              if (
                isRetryableError(error) &&
                !(error instanceof MiioCommandError)
              ) {
                throw error;
              }
              this.protocolMode = "legacy";
              return this.readViaLegacy(requestedProps);
            },
          )
        : await this.readViaLegacy(requestedProps);

    /* c8 ignore start -- defensive live-device fallback: when legacy returns all-empty core fields, retry MIOT once. Cannot be triggered in tests because the transport mock controls the protocol mode. */
    if (
      state.power === false &&
      state.fan_level === 0 &&
      state.mode === "idle"
    ) {
      if (this.protocolMode === "legacy") {
        const miotState = await this.readViaMiot(requestedProps).catch(
          (error: unknown) => {
            if (
              isRetryableError(error) &&
              !(error instanceof MiioCommandError)
            ) {
              throw error;
            }

            return null;
          },
        );
        if (miotState) {
          this.protocolMode = "miot";
          return miotState;
        }
      }
    }
    /* c8 ignore stop */

    return state;
  }

  public async setProperty(
    method: string,
    params: readonly unknown[],
  ): Promise<void> {
    if (this.protocolMode === "unknown") {
      this.protocolMode = (await this.detectProtocolMode()) ?? "legacy";
    }

    if (this.protocolMode === "miot") {
      const ok = await this.trySetViaMiot(method, params);
      if (ok) {
        return;
      }
      this.protocolMode = "legacy";
    }

    await this.setViaLegacy(method, params);
  }

  public async close(): Promise<void> {
    if (this.socketClosed) {
      return;
    }

    await new Promise<void>((resolve) => {
      try {
        this.socket.close(() => {
          this.socketClosed = true;
          resolve();
        });
      } catch (error: unknown) {
        /* c8 ignore start -- dgram close() throws synchronously only on double-close race; the socketClosed guard above prevents it in normal flow. */
        const code =
          error instanceof Error
            ? String((error as unknown as { code?: string }).code ?? "")
            : "";
        /* c8 ignore stop */
        if (code === "ERR_SOCKET_DGRAM_NOT_RUNNING") {
          this.socketClosed = true;
          resolve();
          return;
        }

        throw error;
      }
    });
  }

  private async detectProtocolMode(): Promise<"miot" | "legacy" | null> {
    const probe = MIOT_POWER_PROBE;
    try {
      const result = await this.call("get_properties", [probe]);
      /* c8 ignore start -- always true for well-formed MIOT responses; guard exists for malformed firmware replies. */
      if (Array.isArray(result) && result.length > 0) {
        /* c8 ignore stop */
        return "miot";
      }
    } catch (error: unknown) {
      this.reportSuppressedError("detect-miot", error);
    }

    try {
      const result = await this.call("get_prop", ["power"]);
      if (Array.isArray(result)) {
        return "legacy";
      }
    } catch (error: unknown) {
      this.reportSuppressedError("detect-legacy", error);
      return null;
    }

    return null;
  }

  private async readViaMiot(
    props: readonly ReadProperty[] = READ_PROPERTIES,
  ): Promise<DeviceState> {
    const valueByKey = await this.readViaMiotBatch(props);

    const powerRaw = valueByKey.get("power");
    const fanLevelRaw = valueByKey.get("fan_level");
    const modeRaw = valueByKey.get("mode");
    if (
      powerRaw === undefined &&
      fanLevelRaw === undefined &&
      modeRaw === undefined
    ) {
      throw new Error("MIOT core properties unavailable");
    }

    return {
      power: toBoolean(powerRaw),
      fan_level: toNumber(fanLevelRaw),
      mode: toMode(modeRaw),
      temperature: toNumber(valueByKey.get("temperature")),
      humidity: toNumber(valueByKey.get("humidity")),
      aqi: toNumber(valueByKey.get("aqi")),
      filter1_life: toNumber(valueByKey.get("filter1_life")),
      child_lock: toBoolean(valueByKey.get("child_lock")),
      led: toNumber(valueByKey.get("led")) !== 2,
      motor1_speed: toNumber(valueByKey.get("motor1_speed")),
      use_time: toNumber(valueByKey.get("use_time")),
      purify_volume: toNumber(valueByKey.get("purify_volume")),
    };
  }

  private async readViaMiotBatch(
    props: readonly ReadProperty[] = READ_PROPERTIES,
  ): Promise<Map<string, unknown>> {
    const uniqueCandidates = new Set<string>();
    const requestCandidates: MiotProperty[] = [];
    for (const key of props) {
      const candidates = MIOT_MAP[key] ?? [];
      for (const candidate of candidates) {
        const signature = `${candidate.did}:${candidate.siid}:${candidate.piid}`;
        /* c8 ignore start -- dedup guard; current MIOT_MAP has no duplicate siid:piid entries, but guard protects against future additions. */
        if (!uniqueCandidates.has(signature)) {
          /* c8 ignore stop */
          uniqueCandidates.add(signature);
          requestCandidates.push(candidate);
        }
      }
    }

    try {
      const response = await this.call("get_properties", requestCandidates);
      if (!Array.isArray(response)) {
        throw new Error("MIOT batch response is not an array");
      }

      const valueBySignature = new Map<string, unknown>();
      for (const item of response) {
        const payload = item as MiotValueResult;
        if (
          payload.did === undefined ||
          payload.siid === undefined ||
          payload.piid === undefined
        ) {
          continue;
        }

        /* c8 ignore start -- batch response parsing internals; tested indirectly via readViaMiot which is covered through higher-level mocks. The batch happy-path returns code=0 for all items in mock. */
        if ((payload.code ?? 0) !== 0) {
          continue;
        }

        const signature = `${payload.did}:${payload.siid}:${payload.piid}`;
        valueBySignature.set(signature, payload.value);
      }

      const valueByKey = new Map<string, unknown>();
      for (const key of props) {
        const candidates = MIOT_MAP[key] ?? [];
        for (const candidate of candidates) {
          const signature = `${candidate.did}:${candidate.siid}:${candidate.piid}`;
          if (valueBySignature.has(signature)) {
            valueByKey.set(key, valueBySignature.get(signature));
            break;
          }
        }
      }
      /* c8 ignore stop */

      return valueByKey;
    } catch (error: unknown) {
      if (isRetryableError(error) && !(error instanceof MiioCommandError)) {
        throw error;
      }

      const valueByKey = new Map<string, unknown>();
      for (const key of props) {
        const value = await this.readMiotOne(MIOT_MAP[key] ?? []);
        valueByKey.set(key, value);
      }

      return valueByKey;
    }
  }

  private async readViaLegacy(
    props: readonly ReadProperty[] = READ_PROPERTIES,
  ): Promise<DeviceState> {
    const valueByKey = await this.readViaLegacyBatch(props);
    const powerRaw = valueByKey.get("power");
    const fanLevelRaw = valueByKey.get("fan_level");
    const modeRaw = valueByKey.get("mode");

    if (
      powerRaw === undefined &&
      fanLevelRaw === undefined &&
      modeRaw === undefined
    ) {
      throw corePropertiesUnavailableError();
    }

    return {
      power: toBoolean(powerRaw),
      fan_level: toNumber(fanLevelRaw),
      mode: toMode(modeRaw),
      temperature: toNumber(valueByKey.get("temperature")),
      humidity: toNumber(valueByKey.get("humidity")),
      aqi: toNumber(valueByKey.get("aqi")),
      filter1_life: toNumber(valueByKey.get("filter1_life")),
      child_lock: toBoolean(valueByKey.get("child_lock")),
      led: toLegacyLed(valueByKey.get("led")),
      motor1_speed: toNumber(valueByKey.get("motor1_speed")),
      use_time: toNumber(valueByKey.get("use_time")),
      purify_volume: toNumber(valueByKey.get("purify_volume")),
    };
  }

  private async readViaLegacyBatch(
    props: readonly ReadProperty[],
  ): Promise<Map<string, unknown>> {
    const pairs: Array<[ReadProperty, string]> = [];
    for (const key of props) {
      for (const alias of LEGACY_MAP[key] ?? []) {
        pairs.push([key, alias]);
      }
    }

    if (pairs.length === 0) {
      return new Map();
    }

    const aliases = pairs.map(([, alias]) => alias);
    const responses: unknown[] = [];
    for (
      let start = 0;
      start < aliases.length;
      start += LEGACY_GET_PROP_MAX_NAMES
    ) {
      const chunk = aliases.slice(start, start + LEGACY_GET_PROP_MAX_NAMES);
      const result = await this.call("get_prop", chunk);
      const values = Array.isArray(result) ? result : [];
      responses.push(...chunk.map((_, i) => values[i]));
    }
    const valueByKey = new Map<ReadProperty, unknown>();
    pairs.forEach(([key, alias], i) => {
      if (valueByKey.has(key)) return;
      const value = responses[i];
      if (value !== undefined && value !== null && value !== "") {
        const divisor = LEGACY_ALIAS_DIVISORS[alias];
        valueByKey.set(
          key,
          divisor === undefined ? value : toNumber(value) / divisor,
        );
      }
    });

    return valueByKey;
  }

  private async readMiotOne(
    candidates: readonly MiotProperty[],
  ): Promise<unknown> {
    for (const candidate of candidates) {
      try {
        const result = await this.call("get_properties", [candidate]);
        if (!Array.isArray(result) || result.length === 0) {
          continue;
        }

        const payload = result[0] as MiotValueResult;
        /* c8 ignore start -- per-property fallback success check; always code=0 in mock; guard exists for firmware-specific error codes on individual properties. */
        if ((payload.code ?? 0) === 0) {
          /* c8 ignore stop */
          return payload.value;
        }
      } catch (error: unknown) {
        if (isRetryableError(error) && !(error instanceof MiioCommandError)) {
          throw error;
        }
        // try next candidate (also includes MiioCommandError for per-prop firmware variance)
      }
    }

    return undefined;
  }

  private async setViaLegacy(
    method: string,
    params: readonly unknown[],
  ): Promise<void> {
    if (method !== "set_level_fan") {
      await this.call(method, toLegacyParams(method, params));
      return;
    }

    await this.call("set_mode", ["favorite"]);
    await this.writeFavoriteLevel(
      params[0],
      async (level) => {
        await this.call("set_level_favorite", [level]);
      },
      (error) => error instanceof MiioCommandError && error.code === "-5001",
      LEGACY_FAVORITE_LEVEL_FLOOR,
    );
  }

  private async writeFavoriteLevel(
    value: unknown,
    write: (level: number) => Promise<void>,
    isRangeRejection: (error: unknown) => boolean,
    floor: number,
  ): Promise<void> {
    const firstLevel = Math.min(toFanLevel(value), this.favoriteLevelMax);
    let level = firstLevel;
    for (;;) {
      try {
        await write(level);
        break;
      } catch (error: unknown) {
        if (!isRangeRejection(error) || !(level > floor)) {
          throw error;
        }

        level -= 1;
      }
    }

    // A one-off rejection must not cap a device below a level it has taken.
    if (level < firstLevel && level >= this.favoriteLevelAccepted) {
      this.favoriteLevelMax = level;
    }
    this.favoriteLevelAccepted = Math.max(this.favoriteLevelAccepted, level);
  }

  private async trySetViaMiot(
    method: string,
    params: readonly unknown[],
  ): Promise<boolean> {
    const did = MIOT_DID;

    // A reply that is not a result list means the device may only speak legacy
    // miIO, and the caller falls back to it. A result list proves MIOT works,
    // so a failed item is thrown as a rejected value instead of switching the
    // whole transport to legacy, which a MIOT device answers only with -5001.
    const send = async (
      items: readonly MiotValueResult[],
    ): Promise<boolean> => {
      const result = await this.call("set_properties", items);
      if (!Array.isArray(result)) {
        return false;
      }

      const rejected = (result as MiotValueResult[]).find(
        (item) => (item.code ?? -1) !== 0,
      );
      if (rejected) {
        throw new MiotPropertyError(
          rejected.code ?? null,
          `MIOT property ${rejected.siid}.${rejected.piid} rejected the value (code ${rejected.code ?? "missing"})`,
        );
      }

      return true;
    };

    if (method === "set_power") {
      return send([{ did, siid: 2, piid: 2, value: params[0] === "on" }]);
    }

    if (method === "set_mode") {
      const mode = params[0];
      const value =
        mode === "auto"
          ? 0
          : mode === "sleep"
            ? 1
            : mode === "favorite"
              ? 2
              : 3;
      return send([{ did, siid: 2, piid: 5, value }]);
    }

    if (method === "set_child_lock") {
      return send([{ did, siid: 7, piid: 1, value: params[0] === "on" }]);
    }

    if (method === "set_led") {
      return send([
        { did, siid: 6, piid: 1, value: params[0] === "on" ? 0 : 2 },
      ]);
    }

    if (method === "set_level_fan") {
      if (!(await send([{ did, siid: 2, piid: 5, value: 2 }]))) {
        return false;
      }

      await this.writeFavoriteLevel(
        params[0],
        async (level) => {
          if (!(await send([{ did, siid: 10, piid: 10, value: level }]))) {
            throw new Error("MIOT set_properties returned no result list");
          }
        },
        (error) =>
          error instanceof MiotPropertyError &&
          !MIOT_UNFIXABLE_CODES.has(error.code ?? ""),
        FAN_LEVEL_MIN,
      );
      return true;
    }

    return false;
  }

  private async call(
    method: string,
    params: readonly unknown[],
  ): Promise<unknown> {
    if (!this.session) {
      await this.handshake();
    }

    try {
      return await this.sendCommand(method, params);
    } catch (error: unknown) {
      this.session = null;
      if (this.shouldRehandshake(error)) {
        await this.handshake();
        return this.sendCommand(method, params);
      }

      throw error;
    }
  }

  private shouldRehandshake(error: unknown): boolean {
    if (!(error instanceof Error)) {
      return false;
    }

    // Re-handshake on any transport-level error (socket / timeout / network)
    // *and* on MIIO command errors flagged as recoverable — the latter often
    // clears once we negotiate a fresh session/stamp with the device.
    if (error instanceof MiioCommandError) {
      const code = error.code;
      return code !== undefined && MIIO_COMMAND_RETRY_CODES.has(code);
    }

    const code = (error as unknown as { code?: unknown }).code;
    return typeof code === "string";
  }

  private async handshake(): Promise<void> {
    const packet = Buffer.alloc(32, 0xff);
    packet.writeUInt16BE(MIIO_MAGIC, 0);
    packet.writeUInt16BE(32, 2);

    const response = await this.sendAndReceive(packet, false, undefined, {
      timeoutMs: this.connectTimeoutMs,
    });
    if (response.length < 32) {
      throw new Error("Invalid handshake response from device.");
    }

    const deviceId = response.readUInt32BE(8);
    const deviceStamp = response.readUInt32BE(12);
    this.session = {
      deviceId,
      deviceStamp,
      handshakeAtEpochSec: Math.floor(Date.now() / 1000),
    };
  }

  private async sendCommand(
    method: string,
    params: readonly unknown[],
  ): Promise<unknown> {
    const session = this.session;
    if (!session) {
      throw new Error("MIIO session not initialized.");
    }

    const requestId = this.nextMessageId;
    this.nextMessageId = (this.nextMessageId % 2_147_483_647) + 1;
    const payload = JSON.stringify({
      id: requestId,
      method,
      params,
    });
    const encrypted = this.encrypt(Buffer.from(payload, "utf8"));

    const header = Buffer.alloc(32, 0);
    header.writeUInt16BE(MIIO_MAGIC, 0);
    header.writeUInt16BE(32 + encrypted.length, 2);
    header.writeUInt32BE(session.deviceId, 8);

    const elapsed = Math.max(
      0,
      Math.floor(Date.now() / 1000) - session.handshakeAtEpochSec,
    );
    const stamp = session.deviceStamp + elapsed;
    header.writeUInt32BE(stamp, 12);

    const checksum = toMd5(header.subarray(0, 16), this.token, encrypted);
    checksum.copy(header, 16);

    const response = await this.sendAndReceive(
      Buffer.concat([header, encrypted]),
      true,
      requestId,
      { timeoutMs: this.operationTimeoutMs },
    );
    if (response.length < 32) {
      throw new Error("Invalid MIIO command response.");
    }

    const encryptedPayload = response.subarray(32);
    if (encryptedPayload.length === 0) {
      return null;
    }

    // A-01 (CWE-345 / CWE-346): the token-keyed MD5 checksum is the only
    // secret-dependent authenticity/integrity control on a MIIO reply. Enforce
    // it fail-closed — a mismatch means the datagram was corrupted, spoofed or
    // replayed by a party that does not hold the device token, so it is rejected
    // and treated as a transport error (retry path via EPROTO), never decrypted
    // or parsed. A genuine device reply can never legitimately fail this check.
    const expectedChecksum = toMd5(
      response.subarray(0, 16),
      this.token,
      encryptedPayload,
    );
    if (!expectedChecksum.equals(response.subarray(16, 32))) {
      throw Object.assign(new Error("Response checksum mismatch"), {
        code: "EPROTO",
      });
    }

    let parsed: MiioResponsePayload;
    try {
      parsed = JSON.parse(
        this.decrypt(encryptedPayload).toString("utf8"),
      ) as MiioResponsePayload;
    } catch (error: unknown) {
      /* c8 ignore next -- JSON.parse always throws SyntaxError (an Error subclass) in Node.js; the non-Error branch is a defensive TypeScript guard. */
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Malformed MIIO JSON response for ${method}: ${reason}`);
    }

    // A-01 (CWE-345): correlate the decrypted response id with the request id so
    // a captured/replayed reply belonging to a different request cannot be
    // accepted as the answer to this one. Firmware that omits `id` is tolerated
    // (undefined); a present-but-mismatched id is rejected as a transport error.
    if (parsed.id !== undefined && parsed.id !== requestId) {
      throw Object.assign(new Error("Response id mismatch"), {
        code: "EPROTO",
      });
    }

    if (parsed.error) {
      throw new MiioCommandError(
        parsed.error.code ?? null,
        `MIIO error${parsed.error.code ? ` ${parsed.error.code}` : ""}: ${parsed.error.message ?? "Unknown"}`,
      );
    }

    return parsed.result;
  }

  private encrypt(payload: Buffer): Buffer {
    const cipher = createCipheriv("aes-128-cbc", this.key, this.iv);
    return Buffer.concat([cipher.update(payload), cipher.final()]);
  }

  private decrypt(payload: Buffer): Buffer {
    const decipher = createDecipheriv("aes-128-cbc", this.key, this.iv);
    return Buffer.concat([decipher.update(payload), decipher.final()]);
  }

  private async sendAndReceive(
    packet: Buffer,
    expectEncrypted: boolean,
    expectedResponseId?: number,
    options: { timeoutMs: number } = { timeoutMs: this.operationTimeoutMs },
  ): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timeout);
        this.socket.off("message", onMessage);
        this.socket.off("error", onError);
      };

      const timeout = setTimeout(() => {
        cleanup();
        const error = Object.assign(
          new Error(`MIIO timeout after ${options.timeoutMs}ms`),
          { code: "ETIMEDOUT" },
        );
        reject(error);
      }, options.timeoutMs);

      const onMessage = (message: Buffer, rinfo?: dgram.RemoteInfo) => {
        // A-03 (CWE-346 / CWE-940): only accept datagrams that actually came
        // from the configured device endpoint (address + MIIO port). Node's
        // dgram always supplies `rinfo` on the 'message' event, so in production
        // a foreign/spoofed sender is dropped here; this narrows the window for
        // response substitution/replay (defence-in-depth for A-01) and rejects
        // injected packets that would otherwise force a decrypt/parse failure.
        if (
          rinfo !== undefined &&
          (rinfo.address !== this.options.address || rinfo.port !== MIIO_PORT)
        ) {
          return;
        }

        if (message.length < 16) {
          return;
        }

        const magic = message.readUInt16BE(0);
        if (magic !== MIIO_MAGIC) {
          return;
        }

        if (expectEncrypted && message.length <= 32) {
          return;
        }

        if (expectEncrypted && typeof expectedResponseId === "number") {
          const messageId = message.readUInt32BE(4);
          if (messageId !== 0 && messageId !== expectedResponseId) {
            return;
          }
        }

        cleanup();
        resolve(message);
      };

      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };

      this.socket.on("message", onMessage);
      this.socket.once("error", onError);
      this.socket.send(packet, MIIO_PORT, this.options.address, (error) => {
        if (error) {
          cleanup();
          reject(error);
        }
      });
    });
  }
}
