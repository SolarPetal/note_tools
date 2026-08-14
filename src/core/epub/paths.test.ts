import { describe, expect, it } from "vitest";
import * as path from "node:path";
import {
  decodeEpubPathRef,
  EpubPathError,
  portablePackagePathKey,
  resolvePackageHref,
  toWorkspacePath,
  validatePackagePath,
} from "./paths.js";

describe("decodeEpubPathRef", () => {
  it("只解码一次，并保留 Unicode 与空格", () => {
    expect(decodeEpubPathRef("Text/%E7%AC%AC%201%E7%AB%A0.xhtml", "manifest href")).toBe(
      "Text/第 1章.xhtml",
    );
    expect(decodeEpubPathRef("Text/%252e%252e.xhtml", "manifest href")).toBe(
      "Text/%2e%2e.xhtml",
    );
  });

  it.each(["Text/%2Fsecret.xhtml", "Text/%5csecret.xhtml", "Text/%5Csecret.xhtml"])(
    "拒绝 encoded separator：%s",
    (value) => {
      expect(() => decodeEpubPathRef(value, "manifest href")).toThrow(EpubPathError);
    },
  );

  it.each(["Text/%ZZ.xhtml", "Text/100%.xhtml"])("拒绝 malformed percent：%s", (value) => {
    expect(() => decodeEpubPathRef(value, "manifest href")).toThrow(/percent-encoding/);
  });

  it.each(["/Text/ch.xhtml", "C:/Text/ch.xhtml", "https://example.com/ch.xhtml"])(
    "拒绝 absolute/scheme：%s",
    (value) => {
      expect(() => decodeEpubPathRef(value, "manifest href")).toThrow(/相对路径/);
    },
  );

  it.each(["Text\\ch.xhtml", "Text/ch.xhtml#p1", "Text/ch.xhtml?x=1"])(
    "拒绝有歧义的 URI path：%s",
    (value) => {
      expect(() => decodeEpubPathRef(value, "manifest href")).toThrow(EpubPathError);
    },
  );
});

describe("validatePackagePath", () => {
  it("ZIP entry 不做 percent-decoding", () => {
    expect(validatePackagePath("%2e%2e/book.xhtml", "ZIP entry")).toBe(
      "%2e%2e/book.xhtml",
    );
  });

  it.each([
    "../escape.xhtml",
    "a/../escape.xhtml",
    "..\\escape.xhtml",
    "a\\..\\escape.xhtml",
    "/absolute.xhtml",
    "C:/absolute.xhtml",
    "a//b.xhtml",
    "a/b.xhtml/",
    "NUL.txt",
    "COM¹.txt",
    "COM²",
    "LPT³.log",
    "Text/ch.xhtml:stream",
  ])("拒绝不安全或不可移植的 package path：%s", (value) => {
    expect(() => validatePackagePath(value, "ZIP entry")).toThrow(EpubPathError);
  });

  it("碰撞键不改变实际路径，只统一大小写与 Unicode normalization", () => {
    expect(portablePackagePathKey("Text/CAFÉ.xhtml")).toBe(
      portablePackagePathKey("text/CAFE\u0301.xhtml"),
    );
    expect(validatePackagePath("Text/CAFÉ.xhtml", "ZIP entry")).toBe("Text/CAFÉ.xhtml");
  });
});

describe("resolvePackageHref", () => {
  it("允许 bounded ../ 并返回 canonical package path", () => {
    expect(resolvePackageHref("OPS/package.opf", "../Text/ch.xhtml")).toBe("Text/ch.xhtml");
    expect(resolvePackageHref("OPS/package.opf", "./Text/../ch.xhtml")).toBe("OPS/ch.xhtml");
    expect(resolvePackageHref("package.opf", "Text/ch.xhtml")).toBe("Text/ch.xhtml");
  });

  it.each(["../../escape.xhtml", "/escape.xhtml", "C:/escape.xhtml", "..\\escape.xhtml"])(
    "拒绝越根或非本地 href：%s",
    (href) => {
      expect(() => resolvePackageHref("OPS/package.opf", href)).toThrow(EpubPathError);
    },
  );
});

describe("toWorkspacePath", () => {
  it("把 POSIX package path 换算到工作副本内", () => {
    const root = path.resolve("workspace-root");
    expect(toWorkspacePath(root, "OPS/Text/ch.xhtml")).toBe(
      path.join(root, "OPS", "Text", "ch.xhtml"),
    );
  });
});
