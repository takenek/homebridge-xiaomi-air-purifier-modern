import { createCipheriv, createHash } from "node:crypto";
import { isIP } from "node:net";
import * as fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";
import {
  aqiToHomeKitAirQuality,
  FAN_LEVEL_MAX,
  FAN_LEVEL_MIN,
  fanLevelToRotationSpeed,
  rotationSpeedToFanLevel,
} from "../src/core/mappers";
import { ModernMiioTransport } from "../src/core/miio-transport";
import {
  type DeviceConfig,
  formatDeviceLabel,
  MAX_TIMEOUT_MS,
  maskAddress,
  normalizeBoolean,
  normalizeNonNegativeInt,
  normalizeThreshold,
  normalizeTimeout,
  validateDeviceConfig,
} from "../src/platform";

// Property-based tests (fast-check) for the code that handles untrusted input:
// the user's config.json, values HomeKit sends, and datagrams from the
// network. Each run draws fresh random inputs and shrinks any failure to a
// minimal counterexample; the failure report prints a seed, and passing
// `{ seed, path }` to `fc.assert` replays it.

const SUPPORTED_MODELS = [
  "zhimi.airpurifier.2h",
  "zhimi.airpurifier.2s",
  "zhimi.airpurifier.3",
  "zhimi.airpurifier.3h",
  "zhimi.airpurifier.4",
  "zhimi.airpurifier.pro",
] as const;

// Any value a config field can hold after JSON parsing, plus odd numbers.
const untrusted = fc.oneof(
  fc.anything(),
  fc.double(),
  fc.string(),
  fc.boolean(),
);

// Device JSON cannot carry NaN and HomeKit validates numeric writes, so the
// mappers are exercised over every other double, including ±Infinity and -0.
const finiteOrInfinite = fc.double({ noNaN: true });

// fc.double() reaches these only now and then; mix them in on purpose.
const specialNumber = fc.constantFrom(
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  -0,
);

const sortedPair = fc
  .tuple(finiteOrInfinite, finiteOrInfinite)
  .map(([a, b]) => (a <= b ? ([a, b] as const) : ([b, a] as const)));

describe("property: fan level and rotation speed mappers", () => {
  it("maps any input to an integer HomeKit speed in 0..100", async () => {
    await fc.assert(
      fc.property(finiteOrInfinite, (level) => {
        const speed = fanLevelToRotationSpeed(level);
        expect(Number.isInteger(speed)).toBe(true);
        expect(speed).toBeGreaterThanOrEqual(0);
        expect(speed).toBeLessThanOrEqual(100);
      }),
    );
  });

  it("maps any input to an integer device fan level in range", async () => {
    await fc.assert(
      fc.property(finiteOrInfinite, (speed) => {
        const level = rotationSpeedToFanLevel(speed);
        expect(Number.isInteger(level)).toBe(true);
        expect(level).toBeGreaterThanOrEqual(FAN_LEVEL_MIN);
        expect(level).toBeLessThanOrEqual(FAN_LEVEL_MAX);
      }),
    );
  });

  it("never lowers the output when the input rises", async () => {
    await fc.assert(
      fc.property(sortedPair, ([low, high]) => {
        expect(fanLevelToRotationSpeed(low)).toBeLessThanOrEqual(
          fanLevelToRotationSpeed(high),
        );
        expect(rotationSpeedToFanLevel(low)).toBeLessThanOrEqual(
          rotationSpeedToFanLevel(high),
        );
      }),
    );
  });

  it("round-trips every device fan level through HomeKit", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: FAN_LEVEL_MIN, max: FAN_LEVEL_MAX }),
        (level) => {
          expect(rotationSpeedToFanLevel(fanLevelToRotationSpeed(level))).toBe(
            level,
          );
        },
      ),
    );
  });
});

describe("property: AQI to HomeKit air quality", () => {
  // A reading that is negative or not finite is reported as 0, HomeKit's
  // "unknown". Not finite is reachable: JSON.parse turns 1e400 into Infinity.
  it("returns a HomeKit quality 0..5, and unknown for invalid readings", async () => {
    await fc.assert(
      fc.property(fc.oneof(fc.double(), specialNumber), (aqi) => {
        const quality = aqiToHomeKitAirQuality(aqi);
        expect([0, 1, 2, 3, 4, 5]).toContain(quality);
        expect(quality === 0).toBe(!Number.isFinite(aqi) || aqi < 0);
      }),
    );
  });

  it("never reports better air for a higher valid AQI", async () => {
    const validAqi = fc.double({ min: 0, max: Number.MAX_VALUE, noNaN: true });
    await fc.assert(
      fc.property(
        fc
          .tuple(validAqi, validAqi)
          .map(([a, b]) => (a <= b ? ([a, b] as const) : ([b, a] as const))),
        ([low, high]) => {
          expect(aqiToHomeKitAirQuality(low)).toBeLessThanOrEqual(
            aqiToHomeKitAirQuality(high),
          );
        },
      ),
    );
  });
});

describe("property: config normalizers", () => {
  // Decimals with an evenly spread fraction. fc.double() picks among
  // representable doubles, so it mostly yields tiny magnitudes, where
  // rounding, truncating and flooring all agree.
  const decimal = (min: number, max: number) =>
    fc
      .tuple(fc.integer({ min, max }), fc.integer({ min: 0, max: 99 }))
      .map(([whole, hundredths]) => whole + hundredths / 100);

  // Realistic values around the percentage and timeout bounds, numeric
  // strings, and the untrusted mix, which leans to extreme values.
  const numeric = fc.oneof(
    untrusted,
    decimal(-200, 200),
    decimal(-1000, 2 * MAX_TIMEOUT_MS),
    decimal(-200, 200).map(String),
    fc.double({ noNaN: true }).map(String),
  );

  // The normalizers round to the nearest integer inside their bounds, so the
  // result is never more than 0.5 away from the clamped input.
  const expectRoundedFrom = (actual: number, clampedInput: number) => {
    expect(Number.isInteger(actual)).toBe(true);
    expect(Math.abs(actual - clampedInput)).toBeLessThanOrEqual(0.5);
  };

  it("normalizeThreshold yields the nearest integer percentage, else 10", async () => {
    await fc.assert(
      fc.property(numeric, (value) => {
        const threshold = normalizeThreshold(value);
        const input =
          typeof value === "number" || typeof value === "string"
            ? Number(value)
            : Number.NaN;
        if (Number.isFinite(input)) {
          expectRoundedFrom(threshold, Math.min(100, Math.max(0, input)));
        } else {
          expect(threshold).toBe(10);
        }
      }),
    );
  });

  it("normalizeThreshold rounds a half up", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 99 }),
        fc.boolean(),
        (whole, asString) => {
          const half = whole + 0.5;
          expect(normalizeThreshold(asString ? String(half) : half)).toBe(
            whole + 1,
          );
        },
      ),
    );
  });

  it("normalizeTimeout returns the fallback or a bounded integer", async () => {
    await fc.assert(
      fc.property(
        numeric,
        fc.integer(),
        fc.integer({ min: 0, max: MAX_TIMEOUT_MS }),
        (value, fallback, minMs) => {
          const timeout = normalizeTimeout(value, fallback, minMs);
          if (typeof value === "number" && Number.isFinite(value)) {
            expect(timeout).toBeGreaterThanOrEqual(minMs);
            expect(timeout).toBeLessThanOrEqual(MAX_TIMEOUT_MS);
            expectRoundedFrom(
              timeout,
              Math.min(MAX_TIMEOUT_MS, Math.max(minMs, value)),
            );
          } else {
            expect(timeout).toBe(fallback);
          }
        },
      ),
    );
  });

  it("normalizeNonNegativeInt returns the fallback or a bounded integer", async () => {
    await fc.assert(
      fc.property(
        numeric,
        fc.integer(),
        fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER }),
        (value, fallback, max) => {
          const result = normalizeNonNegativeInt(value, fallback, max);
          if (
            typeof value === "number" &&
            Number.isFinite(value) &&
            value >= 0
          ) {
            expect(result).toBeGreaterThanOrEqual(0);
            expect(result).toBeLessThanOrEqual(max);
            expectRoundedFrom(result, Math.min(max, value));
          } else {
            expect(result).toBe(fallback);
          }
        },
      ),
    );
  });

  it("normalizeBoolean only passes real booleans through", async () => {
    await fc.assert(
      fc.property(untrusted, fc.boolean(), (value, fallback) => {
        expect(normalizeBoolean(value, fallback)).toBe(
          typeof value === "boolean" ? value : fallback,
        );
      }),
    );
  });
});

describe("property: device config validation", () => {
  const padded = (value: fc.Arbitrary<string>) =>
    fc
      .tuple(
        fc.constantFrom("", " ", "\t", "  "),
        value,
        fc.constantFrom("", " ", "\n"),
      )
      .map(([before, core, after]) => `${before}${core}${after}`);

  const validName = padded(
    fc.string({ minLength: 1 }).filter((name) => name.trim() !== ""),
  );
  const validAddress = padded(fc.ipV4());
  const validToken = padded(fc.stringMatching(/^[0-9a-fA-F]{32}$/));
  const validModel = padded(fc.constantFrom(...SUPPORTED_MODELS));
  // Strings that look like a supported model but are not one (dropping the
  // last character can land on another supported model: 3h becomes 3).
  const supported: readonly string[] = SUPPORTED_MODELS;
  const nearMissModel = fc
    .constantFrom(...SUPPORTED_MODELS)
    .chain((model) =>
      fc.constantFrom(
        model.toUpperCase(),
        `${model}x`,
        `${model}.v2`,
        model.slice(0, -1),
        "zhimi.airpurifier.ma4",
      ),
    )
    .filter((model) => !supported.includes(model));

  // Error text may only name fields, never echo a configured value: the token
  // is a secret, and the message is logged.
  const FIELD = "(?:name|address|token|model)";
  const MISSING = `missing required config fields?: ${FIELD}(?:, ${FIELD})*`;
  const INVALID = `invalid config fields?: ${FIELD}(?:, ${FIELD})*`;
  const ERROR_FORMAT = new RegExp(
    `^(?:${MISSING}(?:; ${INVALID})?|${INVALID})$`,
  );

  it("accepts every well-formed config and trims it", async () => {
    await fc.assert(
      fc.property(
        validName,
        validAddress,
        validToken,
        validModel,
        (name, address, token, model) => {
          expect(
            validateDeviceConfig({ name, address, token, model }),
          ).toStrictEqual({
            name: name.trim(),
            address: address.trim(),
            token: token.trim(),
            model: model.trim(),
          });
        },
      ),
    );
  });

  it("rejects a model that only looks supported", async () => {
    await fc.assert(
      fc.property(
        validName,
        validAddress,
        validToken,
        padded(nearMissModel),
        (name, address, token, model) => {
          expect(() =>
            validateDeviceConfig({ name, address, token, model }),
          ).toThrow(/^invalid config field: model$/);
        },
      ),
    );
  });

  it("either returns a valid config or throws an error naming only fields", async () => {
    await fc.assert(
      fc.property(
        fc.record(
          {
            name: fc.oneof(validName, untrusted),
            address: fc.oneof(validAddress, fc.ipV6(), untrusted),
            token: fc.oneof(validToken, untrusted),
            model: fc.oneof(validModel, padded(nearMissModel), untrusted),
          },
          { requiredKeys: [] },
        ),
        (config) => {
          let result: ReturnType<typeof validateDeviceConfig>;
          try {
            result = validateDeviceConfig(config as DeviceConfig);
          } catch (error: unknown) {
            expect(error).toBeInstanceOf(Error);
            const { message } = error as Error;
            expect(message).toMatch(ERROR_FORMAT);
            return;
          }
          expect(result.name).not.toBe("");
          expect(result.name).toBe(result.name.trim());
          expect(isIP(result.address)).toBe(4);
          expect(result.token).toMatch(/^[0-9a-fA-F]{32}$/);
          expect(SUPPORTED_MODELS).toContain(result.model);
        },
      ),
    );
  });

  // Any code point, with the C0/C1 control range (U+0000..U+00A0) weighted
  // up: a uniform pick over all of Unicode almost never lands in it.
  const logChar = fc.oneof(
    fc.integer({ min: 0, max: 0xa0 }).map((code) => String.fromCharCode(code)),
    fc.string({ unit: "binary", minLength: 1, maxLength: 1 }),
  );

  it("keeps control characters out of the device label", async () => {
    await fc.assert(
      fc.property(
        fc.oneof(
          fc.record({ name: fc.string({ unit: logChar }) }),
          fc.constant(null),
        ),
        fc.nat({ max: 1000 }),
        (config, index) => {
          const label = formatDeviceLabel(config as DeviceConfig, index);
          expect(label.startsWith(`#${index + 1}`)).toBe(true);
          // biome-ignore lint/suspicious/noControlCharactersInRegex: asserts that no control character survives.
          expect(label).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
        },
      ),
    );
  });

  it("masks the host half of any IPv4 address", async () => {
    await fc.assert(
      fc.property(fc.ipV4(), (address) => {
        const [a, b] = address.split(".");
        expect(maskAddress(address)).toBe(`${a}.${b}.*.*`);
      }),
    );
  });
});

describe("property: MIIO reply authentication", () => {
  const TOKEN_HEX = "00112233445566778899aabbccddeeff";
  const DEVICE_ID = 0x0a1b2c3d;
  const token = Buffer.from(TOKEN_HEX, "hex");
  const md5 = (...chunks: Buffer[]): Buffer => {
    const hash = createHash("md5");
    for (const chunk of chunks) {
      hash.update(chunk);
    }
    return hash.digest();
  };
  const key = md5(token);
  const iv = md5(key, token);

  // A reply exactly as a device holding the token would sign it.
  const signedReply = (body: Record<string, unknown>): Buffer => {
    const cipher = createCipheriv("aes-128-cbc", key, iv);
    const payload = Buffer.concat([
      cipher.update(JSON.stringify(body)),
      cipher.final(),
    ]);
    const header = Buffer.alloc(32, 0);
    header.writeUInt16BE(0x2131, 0);
    header.writeUInt16BE(32 + payload.length, 2);
    header.writeUInt32BE(DEVICE_ID, 8);
    header.writeUInt32BE(1000, 12);
    md5(header.subarray(0, 16), token, payload).copy(header, 16);
    return Buffer.concat([header, payload]);
  };

  // Drives the private send path with a stubbed datagram exchange: `reply`
  // turns the request id into the frame the device "sends back". The socket
  // layer has already dropped frames without the magic or a payload, so only
  // what reaches the checksum and id checks is under test here.
  const transport = new ModernMiioTransport({
    address: "127.0.0.1",
    token: TOKEN_HEX,
    model: "zhimi.airpurifier.4",
  });
  const internals = transport as unknown as {
    session: {
      deviceId: number;
      deviceStamp: number;
      handshakeAtEpochSec: number;
    } | null;
    sendAndReceive: (
      packet: Buffer,
      expectEncrypted: boolean,
      expectedResponseId?: number,
      options?: { timeoutMs: number },
    ) => Promise<Buffer>;
    sendCommand: (
      method: string,
      params: readonly unknown[],
    ) => Promise<unknown>;
  };
  const exchange = (reply: (requestId: number) => Buffer): Promise<unknown> => {
    internals.session = {
      deviceId: DEVICE_ID,
      deviceStamp: 1000,
      handshakeAtEpochSec: Math.floor(Date.now() / 1000),
    };
    internals.sendAndReceive = async (_packet, _encrypted, requestId) =>
      reply(requestId as number);
    return internals.sendCommand("get_prop", ["power"]);
  };

  afterAll(async () => {
    await transport.close();
  });

  it("accepts an untampered reply and returns its result", async () => {
    await fc.assert(
      fc.asyncProperty(fc.jsonValue(), async (result) => {
        await expect(
          exchange((id) => signedReply({ id, result })),
        ).resolves.toStrictEqual(JSON.parse(JSON.stringify(result)));
      }),
    );
  });

  it("rejects a reply with any single bit flipped", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.jsonValue({ maxDepth: 2 }),
        // Half the flips land in the 32-byte header and checksum, which a
        // uniform offset over the whole frame would rarely reach.
        fc.oneof(fc.integer({ min: 0, max: 31 }), fc.nat()),
        fc.nat({ max: 7 }),
        async (result, offset, bit) => {
          await expect(
            exchange((id) => {
              const frame = signedReply({ id, result });
              const index = offset % frame.length;
              frame[index] = (frame[index] as number) ^ (1 << bit);
              return frame;
            }),
          ).rejects.toMatchObject({
            code: "EPROTO",
            message: "Response checksum mismatch",
          });
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("rejects arbitrary bytes that did not come from the token holder", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uint8Array({ minLength: 33, maxLength: 512 }),
        async (bytes) => {
          await expect(
            exchange(() => Buffer.from(bytes)),
          ).rejects.toMatchObject({ code: "EPROTO" });
        },
      ),
    );
  });

  // Another request's id, the request's neighbours, and the right id under
  // another JSON type: only the exact number may pass (an omitted id is
  // tolerated for older firmware, a present but different one never is).
  type WrongId =
    | { kind: "other"; n: number }
    | { kind: "next" | "previous" | "string" | "null" };
  const wrongId: fc.Arbitrary<WrongId> = fc.oneof(
    fc
      .integer({ min: 0, max: 2_147_483_647 })
      .map((n): WrongId => ({ kind: "other", n })),
    fc
      .constantFrom(...(["next", "previous", "string", "null"] as const))
      .map((kind): WrongId => ({ kind })),
  );
  const replyId = (id: number, wrong: WrongId): unknown => {
    switch (wrong.kind) {
      case "other":
        return wrong.n === id ? id + 1 : wrong.n;
      case "next":
        return id + 1;
      case "previous":
        return id - 1;
      case "string":
        return String(id);
      case "null":
        return null;
    }
  };

  it("rejects a correctly signed reply that answers another request", async () => {
    await fc.assert(
      fc.asyncProperty(wrongId, async (wrong) => {
        await expect(
          exchange((id) =>
            signedReply({ id: replyId(id, wrong), result: ["on"] }),
          ),
        ).rejects.toMatchObject({
          code: "EPROTO",
          message: "Response id mismatch",
        });
      }),
    );
  });
});
