# 这份引擎是从哪来的

`engine/` 下的代码**不是这个仓库原创的**，是从同机的独立扫描器项目 `shipcheck/` 复制过来的。

## 为什么放进来

原本 `tools/index.mjs` 写的是 `import ... from '../../shipcheck/lib/engine.mjs'`——指向仓库**外面**。

结果：我自己机器上有 `shipcheck/` 目录，跑得好好的；别人 clone 下来第一步就 `ERR_MODULE_NOT_FOUND`。更糟的是我用 `SHIPCHECK_ROOT` 环境变量"解决"过——但那条 import 是**顶层静态**的，模块加载阶段就抛错了，环境变量在下一行才算出来，根本救不了。

这就是"只验证自己机器"的典型代价：**我验的是 124 条断言通过，没验别人能不能启动。**

放进来的理由是让仓库自洽：clone 下来直接能跑，不用先去找另一个仓库。

## 边界在哪

- `engine/` = 通用扫描引擎（引擎 + 5 条规则 + impact 单文件）。它不知道 agent 的存在。
- `lib/` `tools/` `bin/` = agent 层。它通过 `tools/index.mjs` 调引擎。

两边靠一个约定连接：引擎导出的 `scan()` / `loadRules()`。除此之外没有耦合。

## 怎么更新

改动应该发生在源头项目里，然后重新复制：

```bash
cp shipcheck/lib/{engine,report,scan}.mjs  engine/lib/
cp shipcheck/rules/*.mjs                   engine/rules/
cp shipcheck/bin/impact.mjs                engine/bin/
```

**不要在这个目录里直接改。** 直接改的话，下次同步就把它覆盖掉了，而覆盖是静默的——没人会发现自己的修改没了。

## 覆盖范围

`lib/` `tools/` `bin/` `web/` 是本仓库的代码。`engine/` 是 vendored，测试断言在 `bin/selftest.mjs` 的召回率那一组里（8 处应命中 / 7 处不该报），验的正是这份引擎的实际效果。
