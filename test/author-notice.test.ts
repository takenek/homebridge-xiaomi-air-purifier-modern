import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  AUTHOR_NOTICE,
  PLATFORM_NAME,
  XiaomiAirPurifierPlatform,
} from "../src/platform";
import { makeApi, makeLogger } from "./helpers/fake-homekit";

const AUTHOR = "Marek Królikowski (TaKeN)";
const BUSINESS_NAME = "TaKeN.PL Usługi Informatyczne Marek Królikowski";
const PROJECT_URL =
  "https://github.com/takenek/homebridge-xiaomi-air-purifier-modern";

const FILE_HEADER = `/**
 * Copyright (c) 2026 ${BUSINESS_NAME}
 * Original author: ${AUTHOR}
 * Original project: ${PROJECT_URL}
 * SPDX-License-Identifier: MIT
 * See LICENSE and COPYRIGHT for the license and attribution notices.
 */

`;

const read = (...path: string[]): string =>
  readFileSync(join(process.cwd(), ...path), "utf8");

const readJson = (path: string): Record<string, unknown> =>
  JSON.parse(read(path)) as Record<string, unknown>;

const codeFiles = (directory: string): string[] =>
  readdirSync(join(process.cwd(), directory), { recursive: true })
    .map((entry) => join(directory, String(entry)))
    .filter((path) => path.endsWith(".ts"));

describe("author notice", () => {
  it("is written to the Homebridge log once per start", () => {
    const api = makeApi();
    const logger = makeLogger();
    vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);

    new XiaomiAirPurifierPlatform(
      logger as never,
      { platform: PLATFORM_NAME, devices: [] } as never,
      api as never,
    );
    api.emit("didFinishLaunching");

    expect(logger.info.mock.calls).toEqual([[AUTHOR_NOTICE]]);
    expect(AUTHOR_NOTICE).toContain(AUTHOR);
    expect(AUTHOR_NOTICE).toContain(PROJECT_URL);
  });

  it("is shown below the settings form in the Homebridge UI", () => {
    const footer = readJson("config.schema.json").footerDisplay;
    expect(footer).toContain(`[${AUTHOR}](https://github.com/takenek)`);
    expect(footer).toContain(BUSINESS_NAME);
    expect(footer).toContain(`(${PROJECT_URL})`);
  });

  it("opens every source file", () => {
    const files = codeFiles("src");
    expect(files).toContain(join("src", "index.ts"));
    expect(files.filter((file) => !read(file).startsWith(FILE_HEADER))).toEqual(
      [],
    );
  });

  it("is part of the published package", () => {
    const { author, files } = readJson("package.json");
    expect(author).toEqual({
      name: BUSINESS_NAME,
      url: "https://github.com/takenek",
    });
    expect(files).toEqual(expect.arrayContaining(["LICENSE", "COPYRIGHT"]));
    expect(read("LICENSE")).toContain(`Copyright (c) 2026 ${BUSINESS_NAME}\n`);
    for (const file of ["COPYRIGHT", "README.md", "SECURITY.md"]) {
      expect(read(file), file).toContain(AUTHOR);
      expect(read(file), file).toContain(BUSINESS_NAME);
    }
  });
});
