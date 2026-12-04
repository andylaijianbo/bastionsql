# Review 80：快照入口校验后输入仍可变与总预算未闭环

## root 独立结果

`node scripts/run-pg-tests.js --embedded 'tests/integration/pg-store*.test.js' 'tests/store-contract/**/*.test.js' 'tests/store-snapshot/**/*.test.js'` 107/107、0失败/跳过，真实PG16.14、约21.38秒测试、停库及自有目录清理成功。75正常导入/一致点/大历史与78已加unsafeinteger及snapshot/数组getter拒绝有用，但**不能接受完整75+78**：以下是原要求尚未实现，不是扩产品范围。

## 实际复现与源码缺口

1. memory target.importSnapshot(emptySnapshot)返回promise后立即向调用方snapshot.collections.apis.push({id:'late-mutation',name:'not-in-validated-snapshot'})；await结果 imported1，target.apis.get('late-mutation')存在。校验的空对象没有被捕获，实际导入了校验后内容。源码 memory/sqlite/PG非reencrypt路径均payload=snapshot，并在后续queue/checkout后才读，PG还逐项await，输入可在中途变。原78已要求受控克隆后不再读取调用方。
2. createSnapshotDeadline依旧Date.now，不是注释及交付所称单调时间；时钟回拨延长期限。normalizeBudgets({extra:true})未知字段被忽略，{totalTimeoutMs:null}还落默认；totalTimeoutMs getter实际执行1次。原78明确strict schema/null/accessor拒绝且不能回显任意options对象，目前assertPositiveInteger错误还JSON.stringify(value)，可运行toJSON或暴露secret。
3. bytes仍先整体JSON.stringify再Buffer.byteLength；遍历只有depth，无累积节点/字节/期限计数。memory导出先完整clone再校验；SQLite插入后直接COMMIT、PG导入大循环主要只入口deadline.assertAlive。调用预算不约束完整校验/整个导入及commit，默认单语句预算不等于总期限。总期限开始也在validateSnapshot之后。
4. validateSnapshot只验证部分身份/引用，未严格校验record必要字段/type/unknown wrapper/options；Memory可能接受PG需NOT NULL拒绝的输入，同一逻辑合同不一致。证据不能再写“严格字段与任一时刻预算越界拒绝”而无实现。

## 允许范围

同DeepSeek V4.1 Flash G1原75/78文件与专用tests/issues，源码root冻结复审后此次仅此代理修改；不能进入正式review09 config/CLI/生产默认。root G0 core39/fullunit742/PG数据源8/UI24均已通过，技能76仍待复审；不把快照未完成误归为用户决策。

## 必須完成

1. 公共入口在任何await/queue前抓取预算与受控快照副本：所有读取由descriptor安全路径先验证；拒绝accessor/函数/toJSON/稀疏或异常额外数组属性/符号；副本验证后后续只读副本。source/target crypto对象作为明确依赖分开schema，不把provider对象当纯JSON。但不能允许crypto覆盖实际目标密钥校验绕过。
2. 公共export/import options明确允许项且未知/null/畸形/unsafe/hard-limit拒绝，getter0调用、错误无原值。预算timer从操作入口开始使用performance.now等单调clock，校验/排队/连接/事务/每批/每行/提交前及清理都受同一剩余预算；失败整批rollback。不能各步重置，不能Promise.race后任操作继续提交。
3. 有界安全clone/校验累积UTF8字节、节点、记录与深度，在整段序列化/复制之前拒绝；批量导出所有collection共用总计数，而非各表各允许maxTotalRecords。超额/过期不截断、不半导入。
4. 明确wrapper/record必要字段与类型/引用合同，保留既有Store允许的业务data扩展不要误删合法历史，但不同backend不能凭自身SQL约束才产生不一致接受结果。不能为通过而容忍null关键关系、错误releaseNo/时间类型等。
5. 三backend实际导入测试：排队/正在导入期间修改原snapshot和options不改变捕获结果；getter/toJSON执行0；未知/null配置拒绝；短totalbudget排队/运行/提交前过期无数据；墙钟回拨不延长；Unicode及大量嵌套对象在预算内拒绝。实测真实PG与readOnlySQLite源hash不变，原107合同继续通过自然退出。

结果准确记75/78/80统一验收；先修这些原要求，不追加无关能力或改其它代理文件。
