import { describe, expect, it } from "vitest";
import { safeExportFileName } from "./ipc.js";

describe("safeExportFileName", () => {
  it("清理 Windows 非法字符、控制字符并折叠空白", () => {
    expect(safeExportFileName('  A<>:"/\\|?*\u0000\u0085 B\n ')).toBe("A B-annotated.epub");
    expect(safeExportFileName("safe\u202Egnp.exe")).toBe("safegnp.exe-annotated.epub");
  });

  it("去掉标题尾部的点和空格，空标题回退为 book", () => {
    expect(safeExportFileName("  深入理解并发...   ")).toBe("深入理解并发-annotated.epub");
    expect(safeExportFileName(" <> . \u007f ")).toBe("book-annotated.epub");
  });

  it("按 Unicode code point 限长且不截断 surrogate pair", () => {
    const fileName = safeExportFileName("📚".repeat(120));
    const title = fileName.slice(0, -"-annotated.epub".length);
    expect(Array.from(title)).toHaveLength(56);
    expect(fileName.endsWith("-annotated.epub")).toBe(true);
  });

  it("★ 后缀可换，且清洗规则对两种导出完全一致", () => {
    // 摘录本走同一个函数，只换后缀——两条导出路径不该各有一套文件名清洗，
    // 否则「带标注导出安全、摘录本导出留了个非法字符」这种事迟早发生。
    expect(safeExportFileName("深入理解并发", "-excerpt.epub")).toBe("深入理解并发-excerpt.epub");
    expect(safeExportFileName('  A<>:"/\\|?*  B ', "-excerpt.epub")).toBe("A B-excerpt.epub");
    expect(safeExportFileName(" <> .  ", "-excerpt.epub")).toBe("book-excerpt.epub");
    // 省略参数时保持既有行为不变
    expect(safeExportFileName("深入理解并发")).toBe("深入理解并发-annotated.epub");
  });
});
