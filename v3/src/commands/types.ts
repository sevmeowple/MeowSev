import type { InboundMessage, OutSegment } from "../adapter/types";
import type { AppConfig } from "../config";

export interface CommandContext {
  msg: InboundMessage;
  args: string[];
  /** 命令名之后的原文 */
  argText: string;
  config: AppConfig;
  isAdmin: boolean;
  /** 发送回复（自动引用原消息） */
  reply: (segments: OutSegment[] | string) => Promise<void>;
  /** 供 reset 等命令访问 AI 后端 */
  services: CommandServices;
}

export interface CommandServices {
  resetAiSession?: (msg: InboundMessage) => Promise<boolean>;
  listCommands: () => Command[];
}

export interface Command {
  name: string;
  aliases?: string[];
  description: string;
  usage?: string;
  examples?: string[];
  adminOnly?: boolean;
  run: (ctx: CommandContext) => Promise<void>;
}

export class CommandRegistry {
  private byName = new Map<string, Command>();
  private list: Command[] = [];

  register(cmd: Command) {
    for (const n of [cmd.name, ...(cmd.aliases ?? [])]) {
      const key = n.toLowerCase();
      if (this.byName.has(key)) throw new Error(`命令名重复: ${n}`);
      this.byName.set(key, cmd);
    }
    this.list.push(cmd);
    return this;
  }

  get(name: string): Command | undefined {
    return this.byName.get(name.toLowerCase());
  }

  all(): Command[] {
    return [...this.list];
  }
}
