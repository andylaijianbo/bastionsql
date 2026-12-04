# Review 47：审计列表 HTTP 查询参数

## 发现与范围

工作台代理报告 `/manage/audit?limit=20` 返回400。主代理源码复核：HTTP query 值均为字符串，audit分支原样传 `store.auditEvents.list(query)`；memory/sqlite的 `listLimit` 只接受number，故正常HTTP数字参数被拒绝。前端去掉limit只是临时避开问题，不能算修复API。此修改交core，待review42当前文件改动结束后处理；不得同时动G1 PG文件。

## 要求与完成标准

在HTTP边界显式列出允许的审计过滤字段，把limit按严格十进制正整数解析并限制上限；默认值与上限明确且各store相同。拒绝小数、指数、负值、空值、过大、重复limit和未知字段；不能任意parseInt接受尾随文字。时间过滤格式与先后关系也需验证，不能原样传任意query。

通过真实HTTP测试证明limit=20返回200且最多20条、默认请求正常、非法参数400、平台权限仍正确、所有返回审计都脱敏。Store保留number契约，不为了HTTP方便放宽所有内部调用。测试使用已授权server HTTP测试文件，现有UI24项保持通过。生产代码和测试仅core修改；root独立复跑后记录结果。

此包与review24 A06、review35 R07密钥布尔值及测试注入清理、N/O逐项证据表一起构成G0剩余验收，不代表G0当前完成。
