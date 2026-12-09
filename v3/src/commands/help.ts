import type { Command } from "./types";

export const helpCommand: Command = {
  name: "help",
  aliases: ["帮助", "菜单"],
  description: "查看命令列表 / 某个命令的详细用法",
  usage: "help [命令]",
  examples: ["help", "help weather"],
  async run(ctx) {
    const p = ctx.config.bot.command_prefixes[0];
    const cmds = ctx.services.listCommands().filter((c) => !c.adminOnly || ctx.isAdmin);
    const target = ctx.args[0];
    if (target) {
      const c = cmds.find((x) => x.name === target.toLowerCase() || x.aliases?.includes(target));
      if (!c) return ctx.reply(`没有找到命令「${target}」(･_･) 发「${p} help」看看有哪些吧`);
      const lines = [`【${c.name}】${c.description}`];
      if (c.aliases?.length) lines.push(`别名：${c.aliases.join("、")}`);
      if (c.usage) lines.push(`用法：${p} ${c.usage}`);
      if (c.examples?.length) lines.push("例子：", ...c.examples.map((e) => `  ${p} ${e}`));
      return ctx.reply(lines.join("\n"));
    }
    const lines = [
      `${ctx.config.bot.name}的命令菜单 (>ω<)`,
      ...cmds.map((c) => `· ${c.name} — ${c.description}`),
      "",
      `用法：${p} <命令> [参数]，例如「${p} weather 合肥」`,
      `其他「${p} xxx」或 @我 都会直接和我聊天`,
      "发 B 站 / 小黑盒链接会自动出卡片",
    ];
    return ctx.reply(lines.join("\n"));
  },
};
