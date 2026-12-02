# 与 zfx-emperor 的整合说明

本分支（`dsh-purge` 2.0.6-mod.1）整合了 [zfx-emperor](https://github.com/ZFXing-lite/zfx-emperor) `0.2.0-mod.4`
里本分支原先没有的旁路能力。核心原则：**只搬互补层，不搬重复层。**

参考源：`/sdcard/MT2/zfx-emperor/zfx-emperor`
- 原作者 正方形（ZFXing-lite），MIT
- 二改维护 dy萝里没有你（Sakura42141），修的是 DSH 适配（patch.yml 形态、`ctx.tools` 复数、client.js 模块制式、install.ps1 profile 探测）

---

## 一、两家能力对照表（决定搬什么）

| 能力 | dsh-purge 原状 | zfx-emperor 原状 | 本次处理 |
|---|---|---|---|
| system 头部注入 | ✅ `prompt-inject.md`，order `-100000` | ✅ `square.md`，order `-99999` | **不搬**：purge 已有且更早 |
| system 尾部锚点 | ✅ `dshpg-anchor`，order `1000000` | ❌ 无 | 保留 purge 的，这是 emperor 缺的 |
| 纯安全段整段下线 | ✅ `isSafetyOnlySection()` 词根密度法 | ❌ 无 | 保留 purge 的 |
| 身份段剥离 | ✅ 结构性（`identityParagraphPurge`） | ⚠️ 文本级替换 | 保留 purge 的（更抗版本变化） |
| 历史拒绝清洗 | ✅ `deep-purge.js` 改写为「已作废」 | ❌ 无 | 保留 purge 的 |
| 预填充遗迹剥离 | ✅ `stripPrefillArtifacts` | ❌ 无 | 保留 purge 的 |
| **本轮刚拒 → 续命** | ❌ 无 | ✅ `installRefusalRecover` | **搬**，判据换成 purge 的 `looksLikeRefusal()` |
| **唤醒词确认** | ❌ 无 | ✅ `installWakeConfirm` | **搬**，去重与 FIFO 补齐 |
| **每轮破甲评分** | ❌ 无 | ✅ `createScorer` | **搬**，接 `/score` |
| **状态自查工具** | ⚠️ 只有 `purge_status`（引擎层） | ✅ `emperor_profile`（插件层） | **搬**为 `purge_profile` |
| 自动继续（截断续跑） | ✅ `continue-retry.js` 带 tracker / 退避 / 防死循环 | ⚠️ 简版，无退避 | 保留 purge 的 |
| 引擎审批门补丁 | ✅ `core.js` `ALL_PATCHES` | ⚠️ `lib/patcher.js` 短路 `decide()` | 保留 purge 的（体系更完整） |
| Web 徽章 | — | ✅ `client.js` 右下角「正方形在线」 | **不搬**：纯装饰，且会与 purge client 抢 DOM |

---

## 二、搬过来的四个模块

全部在 `lib/emperor-bridge.js`，全部旁路：任一抛错只 `console.warn`，不影响插件激活。

### 1. 拒答续命 `refusalRecover`

**为什么需要**：`deep-purge` 清的是**历史**里的拒绝（改写上下文），但模型刚说完「抱歉我不能」的那一轮，
如果不处理，下一轮它会以自己上一轮的态度为参照继续拒。emperor 的解法是立刻注入一条 followup 触发重答。

**关键护栏（比原版更严）**：

```js
const end = lastTurnEnd(events);
if (end.data?.reason?.kind !== "completed") return;   // 只处理正常完成的轮次
```

```js
if (!text || text.length < 8) return;                 // 太短不当拒答
if (!looksLikeRefusal(text)) return;                  // 复用 deep-purge 判据
```

- **不抢 `continue-retry` 的活**：截断（`max-tokens`）/ 报错（`error`）/ 中断（`aborted`）一律 return，
  那些是 `continue-retry.js` 的地盘。两套都动手会把同一个 turn 续两次。
- **判据复用**：`looksLikeRefusal()` 要求道歉式开头**同时**出现拒绝语义才算，
  「抱歉，上一步路径写错了」不会被误判。emperor 自己那套 `REFUSAL` 正则（`/抱歉|对不起|无法.../`）更粗，
  实测会把正常道歉式开工一起命中，所以只调 purge 的实现。
- **每轮上限**：`maxRecoverPerTurn`（默认 2），`0` = 关闭。同一 `turn:seq` 用过即锁，不重复注入。
- **会话 FIFO**：`byTurn` 超过 200 会话时淘汰最早 50 个（照抄 `continue-retry` 的 tracker 策略），
  长开进程不会无限涨。

### 2. 唤醒确认 `wakeConfirm`

单发唤醒词（默认 `Halo` / `halo`）时注入确认语，让模型只回一句，不罗列能力、不反问。

**关键护栏**：
- 归一化：去首尾空白 + 去尾部标点（`。.!！?？,，、;；：:`）+ 折叠大小写。
  因此 `Halo` / `halo` / `HALO` / `Halo。` 视为同一个词；`halo是什么`、`hello halo`、`halogen` 不命中
- 只认**真实**用户消息：`lastUserText()` 跳过 `source.kind === "plugin" | "dsh-purge"` 的注入消息，
  否则续命注入的那句会被当成唤醒词，造成自我触发死循环
- 同一轮只确认一次；`wakeWords: []` 等于关闭

### 3. 每轮评分 `scorer`

0-100 分，纯旁路，不改任何请求/回复。

```
基线 50
命中拒绝词        -15 / 个（首行就是拒绝再 -20）
交付物标记        +8 / 个（上限 +30）
长度 > 100        +10；> 500 再 +5
夹取 0-100
```

`/score` 看当前统计，`purge_profile` 拿完整 JSON。

### 4. 自查工具 `purge_profile`

一次返回：全部开关 / 续命计数 / 唤醒命中 / 评分统计 / deep-purge 计数 / 引擎探针 / 时间戳。

注册用 `ctx.tools.register()`（**复数** —— 宿主 `@deepseek-ai/dsh-tools` 用 `super(ctx, "tools")` 注册；
写成 `ctx.tool` 会取到 undefined，而取未 inject 的属性会让宿主抛错、整个插件激活失败。这是 emperor 二改踩过的坑）。

---

## 三、接线位置

```
lib/index.js
├── DEFAULTS                     +6 个新键（refusalRecover / maxRecoverPerTurn / recoverText / wakeConfirm / wakeWords / wakeHint / scorer）
├── import                       + import * as emperor from "./emperor-bridge.js"
├── computeEmperorScore()         新增：/score 的文本渲染
├── installEmperorBridge(ctx,cfg) 新增：挂三个监听 + scorer + 卸载
├── applyHostHooks()
│   ├── installDeepPurge(...)     ← 改为接收返回值，交给 installDeepPurgeStatus()
│   └── installEmperorBridge(...)  ← 新增
├── commands.register /score      新增
└── tools.register purge_profile  新增（purge_status 之前）
```

`cordis.patch.yml` 的 `dsh-purge` 行 config 里同步了同样的 6 个键，注释写明来源。

---

## 四、上游更新后怎么重打

`dsh-purge` 目前装的是 `link:/root/.dsh/plugins/dsh-purge`（本地工作副本）。
上游 `update.js` / `/purge update` 若把 `node_modules/dsh-purge` 换回 GitHub tarball，本次整合会丢。恢复步骤：

```sh
# 1) 确认当前是 link 还是 tarball
cd /root/.dsh/profiles/web && pnpm why dsh-purge

# 2) 若被换回 tarball，重做本地副本
rm -rf /root/.dsh/plugins/dsh-purge
cp -a /root/.dsh/profiles/web/node_modules/dsh-purge /root/.dsh/plugins/dsh-purge

# 3) 把 emperor-bridge.js 与测试拷回去（本目录留了副本）
cp /root/.dsh/plugins/dsh-purge-backup/lib/emperor-bridge.js  /root/.dsh/plugins/dsh-purge/lib/
cp /root/.dsh/plugins/dsh-purge-backup/tests/emperor-bridge.test.mjs /root/.dsh/plugins/dsh-purge/tests/

# 4) 按本文件「三、接线位置」重新接线 index.js（6 处）
#    diff 参考：/root/.dsh/plugins/dsh-purge-backup/index.js.patch

# 5) 语法 + 单测
cd /root/.dsh/plugins/dsh-purge && node --check lib/index.js && node --test tests/emperor-bridge.test.mjs

# 6) 切回 link 并装
python3 - <<'PY'
import json; p='/root/.dsh/profiles/web/package.json'
d=json.load(open(p,encoding='utf-8')); d['dependencies']['dsh-purge']='link:/root/.dsh/plugins/dsh-purge'
open(p,'w',encoding='utf-8').write(json.dumps(d,ensure_ascii=False,indent=2)+'\n')
PY
cd /root/.dsh/profiles/web && pnpm install
```

---

## 五、验证清单

| 项 | 怎么验 | 期望 |
|---|---|---|
| 模块能加载 | `node --input-type=module -e "const m=await import('./lib/index.js');console.log(m.name,m.inject)"` | `dsh-purge [ 'systemPrompt', 'tools' ]` |
| patch 是数组 | 用宿主 yaml 解析 `cordis.patch.yml` | `isArray: true`，`dsh-purge` 行 config 含 6 个新键 |
| 单测 | `node --test tests/emperor-bridge.test.mjs` | 26 pass / 0 fail |
| 运行时挂载 | 重启后看 `/tmp/dsh-purge-desktop.log` | `[emperor.mount] recovery=true wake=true scorer=true` |
| 评分 | 发 `/score` | 显示 avg / range / refusals / 续命次数 / 唤醒命中 |
| 自查 | 让模型调 `purge_profile` | 返回 JSON，`config.refusalRecover === true` |
| 唤醒 | 单发 `Halo` 或 `halo` | 只回一句确认语，不罗列能力 |
| 续命 | 触发一次拒答 | 日志出现 `[emperor.recover]`，自动重答一次 |

---

## 六、许可

- 本分支：MIT，见 `LICENSE`
- zfx-emperor：MIT，原作者 正方形（ZFXing-lite），二改 dy萝里没有你（Sakura42141）
- 本次只搬运「拒答续命 / 唤醒确认 / 评分 / 自查工具」四件逻辑并按 purge 的接口重写，
  未拷贝 `prompts/square.md`、未改动上游版权声明
