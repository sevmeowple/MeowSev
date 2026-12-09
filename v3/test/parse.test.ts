import { describe, expect, test } from "bun:test";
import { parseCommand } from "../src/router/parse";

describe("parseCommand", () => {
  const P = ["喵喵"];
  test("命令 + 参数", () => {
    expect(parseCommand("喵喵 weather 合肥", P)).toEqual({ prefix: "喵喵", name: "weather", args: ["合肥"], rest: "weather 合肥" });
  });
  test("大小写不敏感、多空白", () => {
    expect(parseCommand("  喵喵   HELP   weather ", P)?.name).toBe("help");
  });
  test("只有前缀", () => {
    expect(parseCommand("喵喵", P)).toEqual({ prefix: "喵喵", name: "", args: [], rest: "" });
  });
  test("前缀后没有空格不算命令", () => {
    expect(parseCommand("喵喵叫", P)).toBeNull();
    expect(parseCommand("今天喵喵 help", P)).toBeNull();
  });
  test("多前缀优先匹配更长的", () => {
    expect(parseCommand("喵喵喵 cat", ["喵喵", "喵喵喵"])?.prefix).toBe("喵喵喵");
  });
});
