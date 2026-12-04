# Review 78：快照校验的执行副作用与资源上限

review75仍在实现，本记录为root只读检查已有新增snapshot.js的实际负向复现，纳入同一包验收，不改变分工和正式G1等待门槛。

## 实际复现

1. normalizeBudgets({totalTimeoutMs:1e100}) 接受，createSnapshotDeadline(...).step(100)仍返回100；Number.MAX_SAFE_INTEGER+1同样接受。此预算不是可操作的总期限，null还被当默认值。四预算仅正有限integer而无安全整数与可操作硬上限，不能据此宣称严格有界。
2. collections.apis为数组，在索引0定义getter返回{id:'x'}，length1；validateSnapshot接受并调用getter。数组分支直接value[index]，未检查descriptor；此前plain-object的accessor拒绝覆盖不到数组。
3. 源码先读snapshot.snapshotVersion/collections与collections[name]，再检测数组项；顶层/collection getter可以先执行。不能通过“读到后再拒绝”满足不执行accessor。bytes目前JSON.stringify(...).length是UTF16单位，不能代替UTF8 byte预算。

## 范围

原DeepSeek V4.1 Flash G1继续仅review75 Store/snapshot私有helper与专用tests/issues；不改CLI/config/生产默认/crypto/他方文件。

## 必须关闭

- 预算严格有限安全整数，明确合理最大记录/字节/批次/总期限（默认只对undefined，null/畸形/未知options按明确schema拒绝），最大值可测试。整体deadline采用单调时间，不能因墙钟回拨延长；每个批次/遍历阶段预算可观察，超限拒绝不截断。
- 校验所有输入descriptor在读取值前完成：顶层、collections、数组索引/额外属性、嵌套对象/数组accessor、toJSON与符号/稀疏畸形数组。准确克隆受控数据，不能在后续await期间继续读调用方可变对象。负向证明getter调用0。
- UTF8实际字节计算且在完整昂贵序列化/遍历前有增量预算，避免先构造无界JSON才比较；有界嵌套与节点数量。secret错误不能JSON.stringify任意预算对象导致getter/toJSON执行或回显秘密。
- tests纳入真实export/import入口，不只纯helper：非法预算、索引getter/顶层getter/collectionsgetter、Unicode字节、过期前后失败无半导入。原75完整三backend/只读源/真实PG验收继续。

完整实现后统一交付75+78证据，root独立复审。此处尚未运行任何真实导入、未改源码或用户库。
