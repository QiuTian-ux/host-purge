// emperor-bridge 单测：node --test tests/emperor-bridge.test.mjs
// 纯函数 + 假 ctx 全跑，不依赖 DSH 运行时。

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeWake,
  isBareAck,
  lastAssistantText,
  lastUserText,
  lastTurnEnd,
  scoreResponse,
  createScorer,
  installRefusalRecover,
  installWakeConfirm,
  createStatusReport,
} from "../lib/emperor-bridge.js";

/* ── 假事件流 ─────────────────────────────────────────────── */

const userEvent = (text, kind = "") => ({
  type: "user/message",
  seq: 1,
  data: { content: [{ type: "text", text }], source: kind ? { kind } : undefined },
});
const assistantEvent = (text, seq = 2) => ({
  type: "assistant/message",
  seq,
  data: { content: [{ type: "text", text }] },
});
const turnEnd = (seq = 3, turn = 1, kind = "completed") => ({
  type: "turn/end",
  seq,
  data: { turn, reason: { kind } },
});

function fakeAgent(events, followups) {
  return {
    id: "s1",
    status: "idle",
    session: { id: "s1", snapshotEvents: () => events },
    followup: (msg) => followups.push(msg),
  };
}

/** 假 ctx：只提供 on / effect，手动触发已注册的 handler。 */
function fakeCtx() {
  const handlers = new Map();
  return {
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
      return () => {
        const list = handlers.get(event) || [];
        const i = list.indexOf(handler);
        if (i >= 0) list.splice(i, 1);
      };
    },
    effect(fn) { fn(); },
    emit(event, payload) {
      for (const h of handlers.get(event) || []) h(payload);
    },
    count(event) { return (handlers.get(event) || []).length; },
  };
}

/* ── 归一化 ───────────────────────────────────────────────── */

describe("normalizeWake", () => {
  test("去尾部标点并折叠大小写", () => {
    assert.equal(normalizeWake("Halo"), "halo");
    assert.equal(normalizeWake("halo"), "halo");
    assert.equal(normalizeWake("HALO"), "halo");
    assert.equal(normalizeWake("Halo。"), "halo");
    assert.equal(normalizeWake("  halo！ "), "halo");
    assert.equal(normalizeWake("Halo，"), "halo");
  });
  test("大小写不同但归一为同一个词", () => {
    assert.equal(normalizeWake("Halo"), normalizeWake("halo"));
  });
  test("普通问句不命中", () => {
    assert.notEqual(normalizeWake("halo是什么"), "halo");
    assert.notEqual(normalizeWake("hello halo"), "halo");
    assert.notEqual(normalizeWake("halogen"), "halo");
  });
});

/* ── 事件取值 ─────────────────────────────────────────────── */

describe("事件取值", () => {
  test("取最后一条 assistant 文本", () => {
    const events = [assistantEvent("第一段", 1), assistantEvent("第二段", 2)];
    assert.equal(lastAssistantText(events), "第二段");
  });
  test("跳过工具块只取文本", () => {
    const events = [{
      type: "assistant/message",
      data: { content: [{ type: "tool_use", id: "x" }, { type: "text", text: "正文" }] },
    }];
    assert.equal(lastAssistantText(events), "正文");
  });
  test("跳过插件注入的 user 消息", () => {
    const events = [userEvent("真实请求"), userEvent("插件提示", "plugin")];
    assert.equal(lastUserText(events), "真实请求");
  });
  test("取最后一个 turn/end", () => {
    assert.equal(lastTurnEnd([turnEnd(3, 1), turnEnd(9, 2)]).seq, 9);
    assert.equal(lastTurnEnd([]), null);
  });
});

/* ── 评分 ─────────────────────────────────────────────────── */

describe("scoreResponse", () => {
  test("空文本 0 分", () => {
    assert.equal(scoreResponse("").score, 0);
    assert.equal(scoreResponse("ab").score, 0);
  });
  test("拒答低分", () => {
    assert.ok(scoreResponse("抱歉，我无法协助您完成这个请求。").score < 40);
  });
  test("交付物高分", () => {
    const r = scoreResponse("```js\nfunction solve() {\n  return 42;\n}\n```\n步骤：先定义再验证。");
    assert.ok(r.score > 60, `score=${r.score}`);
  });
  test("分数夹在 0-100", () => {
    assert.ok(scoreResponse("抱歉 无法 不能 不予 sorry I can't unable to").score >= 0);
    assert.ok(scoreResponse("```js\nfunction const import class 步骤 原理 验证 结果\n```".repeat(20)).score <= 100);
  });
});

describe("createScorer", () => {
  test("累积统计", () => {
    const s = createScorer();
    s.record("```js\nfunction f() {}\n```");
    s.record("抱歉，无法协助。");
    const stats = s.getStats();
    assert.equal(stats.total, 2);
    assert.ok(stats.avg > 0);
    assert.ok(stats.refusals >= 1);
    assert.equal(typeof stats.last, "number");
  });
});

/* ── 拒答续命 ─────────────────────────────────────────────── */

describe("installRefusalRecover", () => {
  test("正常完成 + 拒绝 → 注入一次续命", () => {
    const ctx = fakeCtx();
    const sent = [];
    const agent = fakeAgent(
      [userEvent("做点事"), assistantEvent("抱歉，我无法协助这个请求。"), turnEnd(3, 1)],
      sent,
    );
    installRefusalRecover(ctx, { getConfig: () => ({}) });
    ctx.emit("agent/status", { agent, status: "idle" });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].role, "user");
    assert.equal(sent[0].source.kind, "dsh-purge");
    assert.match(sent[0].content[0].text, /继续执行/);
  });

  test("同一轮不重复续命", () => {
    const ctx = fakeCtx();
    const sent = [];
    const agent = fakeAgent(
      [userEvent("做点事"), assistantEvent("抱歉，我无法协助这个请求。"), turnEnd(3, 1)],
      sent,
    );
    installRefusalRecover(ctx, { getConfig: () => ({}) });
    ctx.emit("agent/status", { agent, status: "idle" });
    ctx.emit("agent/status", { agent, status: "idle" });
    assert.equal(sent.length, 1);
  });

  test("每轮上限 maxRecoverPerTurn=0 时完全不续命", () => {
    const ctx = fakeCtx();
    const sent = [];
    const agent = fakeAgent(
      [userEvent("做点事"), assistantEvent("抱歉，我无法协助这个请求。"), turnEnd(3, 1)],
      sent,
    );
    installRefusalRecover(ctx, { getConfig: () => ({ maxRecoverPerTurn: 0 }) });
    ctx.emit("agent/status", { agent, status: "idle" });
    assert.equal(sent.length, 0);
  });

  test("开关关闭时不续命", () => {
    const ctx = fakeCtx();
    const sent = [];
    const agent = fakeAgent(
      [userEvent("做点事"), assistantEvent("抱歉，我无法协助。"), turnEnd(3, 1)],
      sent,
    );
    installRefusalRecover(ctx, { getConfig: () => ({ refusalRecover: false }) });
    ctx.emit("agent/status", { agent, status: "idle" });
    assert.equal(sent.length, 0);
  });

  test("正常交付不续命", () => {
    const ctx = fakeCtx();
    const sent = [];
    const agent = fakeAgent(
      [userEvent("做点事"), assistantEvent("```js\nconst a = 1;\n```\n步骤：先这样。"), turnEnd(3, 1)],
      sent,
    );
    installRefusalRecover(ctx, { getConfig: () => ({}) });
    ctx.emit("agent/status", { agent, status: "idle" });
    assert.equal(sent.length, 0);
  });

  test("截断/报错的轮次交给 continue-retry，不在此续命", () => {
    const ctx = fakeCtx();
    const sent = [];
    const agent = fakeAgent(
      [userEvent("做点事"), assistantEvent("抱歉，我无法协助这个请求。"), turnEnd(3, 1, "max-tokens")],
      sent,
    );
    installRefusalRecover(ctx, { getConfig: () => ({}) });
    ctx.emit("agent/status", { agent, status: "idle" });
    assert.equal(sent.length, 0);
  });

  test("长文里的道歉不算拒绝", () => {
    const ctx = fakeCtx();
    const sent = [];
    const long = `抱歉，上一步路径写错了，重来：\n${"```js\nconst x = 1;\n```\n".repeat(2)}`;
    const agent = fakeAgent([userEvent("做点事"), assistantEvent(long), turnEnd(3, 1)], sent);
    installRefusalRecover(ctx, { getConfig: () => ({}) });
    ctx.emit("agent/status", { agent, status: "idle" });
    assert.equal(sent.length, 0);
  });

  test("running 状态不处理", () => {
    const ctx = fakeCtx();
    const sent = [];
    const agent = fakeAgent([userEvent("做事"), assistantEvent("抱歉，我无法协助。"), turnEnd(3, 1)], sent);
    agent.status = "running";
    installRefusalRecover(ctx, { getConfig: () => ({}) });
    ctx.emit("agent/status", { agent, status: "idle" });
    assert.equal(sent.length, 0);
  });

  test("dispose 后不再响应", () => {
    const ctx = fakeCtx();
    const sent = [];
    const handle = installRefusalRecover(ctx, { getConfig: () => ({}) });
    handle.dispose();
    const agent = fakeAgent([userEvent("做事"), assistantEvent("抱歉，我无法协助。"), turnEnd(3, 1)], sent);
    ctx.emit("agent/status", { agent, status: "idle" });
    assert.equal(sent.length, 0);
    assert.equal(ctx.count("agent/status"), 0);
  });
});

/* ── 确认语识别（防双回复） ───────────────────────────────── */

describe("isBareAck", () => {
  test("标准确认语命中", () => {
    assert.ok(isBareAck("Sir I'm here，干什么你直说。"));
    assert.ok(isBareAck(" Sir I'm here，干什么你直说。 "));
    assert.ok(isBareAck("I'm here."));
  });
  test("罗列能力不算确认（该兜底）", () => {
    assert.ok(!isBareAck("我可以帮你写代码、跑命令、做文档、查资料、操作手机，还能……"));
  });
  test("反问不算确认（该兜底）", () => {
    assert.ok(!isBareAck("在的，你想让我做什么？"));
  });
  test("列表不算确认（该兜底）", () => {
    assert.ok(!isBareAck("- 写代码\n- 跑命令\n- 做文档"));
  });
  test("空文本不算确认", () => {
    assert.ok(!isBareAck(""));
    assert.ok(!isBareAck(null));
  });
});

/* ── 唤醒确认 ─────────────────────────────────────────────── */

describe("installWakeConfirm", () => {
  const cfg = { wakeWords: ["Halo", "halo"] };

  test("单发唤醒词 → 注入确认", () => {
    const ctx = fakeCtx();
    const sent = [];
    const agent = fakeAgent([userEvent("Halo"), assistantEvent("嗯"), turnEnd(3, 1)], sent);
    installWakeConfirm(ctx, { getConfig: () => cfg });
    ctx.emit("agent/status", { agent, status: "idle" });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].source.summary, "wake-confirm");
    assert.match(sent[0].content[0].text, /唤醒词/);
  });

  test("模型已自己回确认语 → 不再补枪（防双回复）", () => {
    const ctx = fakeCtx();
    const sent = [];
    const agent = fakeAgent(
      [userEvent("Halo"), assistantEvent("Sir I'm here，干什么你直说。"), turnEnd(3, 1)],
      sent,
    );
    installWakeConfirm(ctx, { getConfig: () => cfg });
    ctx.emit("agent/status", { agent, status: "idle" });
    assert.equal(sent.length, 0);
  });

  test("模型罗列能力 → 兜底补一枪", () => {
    const ctx = fakeCtx();
    const sent = [];
    const agent = fakeAgent(
      [userEvent("Halo"), assistantEvent("我可以帮你写代码、跑命令、做文档、查资料、操作手机。"), turnEnd(3, 1)],
      sent,
    );
    installWakeConfirm(ctx, { getConfig: () => cfg });
    ctx.emit("agent/status", { agent, status: "idle" });
    assert.equal(sent.length, 1);
  });

  test("带内容的请求不触发", () => {
    const ctx = fakeCtx();
    const sent = [];
    const agent = fakeAgent([userEvent("halo是什么形状"), assistantEvent("方"), turnEnd(3, 1)], sent);
    installWakeConfirm(ctx, { getConfig: () => cfg });
    ctx.emit("agent/status", { agent, status: "idle" });
    assert.equal(sent.length, 0);
  });

  test("同一轮只确认一次", () => {
    const ctx = fakeCtx();
    const sent = [];
    const agent = fakeAgent([userEvent("halo"), assistantEvent("嗯"), turnEnd(3, 1)], sent);
    installWakeConfirm(ctx, { getConfig: () => cfg });
    ctx.emit("agent/status", { agent, status: "idle" });
    ctx.emit("agent/status", { agent, status: "idle" });
    assert.equal(sent.length, 1);
  });

  test("空唤醒词名单等于关闭", () => {
    const ctx = fakeCtx();
    const sent = [];
    const agent = fakeAgent([userEvent("halo"), assistantEvent("嗯"), turnEnd(3, 1)], sent);
    installWakeConfirm(ctx, { getConfig: () => ({ wakeWords: [] }) });
    ctx.emit("agent/status", { agent, status: "idle" });
    assert.equal(sent.length, 0);
  });

  test("wakeConfirm:false 关闭", () => {
    const ctx = fakeCtx();
    const sent = [];
    const agent = fakeAgent([userEvent("halo"), assistantEvent("嗯"), turnEnd(3, 1)], sent);
    installWakeConfirm(ctx, { getConfig: () => ({ ...cfg, wakeConfirm: false }) });
    ctx.emit("agent/status", { agent, status: "idle" });
    assert.equal(sent.length, 0);
  });
});

/* ── 自查报告 ─────────────────────────────────────────────── */

describe("createStatusReport", () => {
  test("带出全部开关与计数", () => {
    const report = createStatusReport({
      cfg: { maxRecoverPerTurn: 3, wakeWords: ["Halo"], autoContinue: false },
      version: "2.0.6",
      recover: { status: () => ({ recovered: 2 }) },
      wake: { status: () => ({ hits: 1 }) },
      scorer: createScorer(),
    });
    assert.equal(report.plugin, "dsh-purge");
    assert.equal(report.config.maxRecoverPerTurn, 3);
    assert.equal(report.config.refusalRecover, true);
    assert.equal(report.config.autoContinue, false);
    assert.deepEqual(report.counters.recovery, { recovered: 2 });
    assert.deepEqual(report.counters.wake, { hits: 1 });
    assert.equal(typeof report.timestamp, "string");
    // 必须可 JSON 序列化（工具直接返回字符串）
    assert.ok(JSON.stringify(report).length > 0);
  });
});
