export interface ParsedCommand {
  /** 使用的前缀，如 "喵喵" */
  prefix: string;
  /** 命令名（小写），没有命令时为空串 */
  name: string;
  args: string[];
  /** 前缀之后的全部原文（去掉首尾空白），用于交给 AI */
  rest: string;
}

/**
 * 解析「喵喵 cmd a b」形式的命令。
 * - 前缀后必须是空白、结束或紧跟图片/表情占位（「喵喵叫」不算命令，避免误触）
 * - 允许前面有 @机器人 已被去掉后留下的空白
 */
export function parseCommand(text: string, prefixes: string[]): ParsedCommand | null {
  const t = text.trim();
  for (const prefix of [...prefixes].sort((a, b) => b.length - a.length)) {
    if (!t.startsWith(prefix)) continue;
    const after = t.slice(prefix.length);
    // 「喵喵」后面紧跟图片/表情（QQ 里文字和图片是相邻的消息段，渲染出来没有空格）也算叫它
    if (after.length && !/^\s/.test(after) && !/^(\[(图片|动画表情|表情)\]|\[聊天记录)/.test(after)) continue;
    const rest = after.trim();
    const parts = rest.length ? rest.split(/\s+/) : [];
    const [name = "", ...args] = parts;
    return { prefix, name: name.toLowerCase(), args, rest };
  }
  return null;
}
