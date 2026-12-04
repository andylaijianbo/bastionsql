# 第十七轮：服务授权与配置贯通仍有缺口

2026-10-04。主代理独立 transaction+config-secrets：40项通过，0失败/跳过；S01并发检查与S03输入复制已有有效证据。但R08/R02尚不能整项关闭。

## A01 [P0] 无团队与直接调用仍绕过权限

publication.propose 条件 `scoped=roles.length>0 && team`；approve也仅有roles且team才验证归属，并注释保留缺team的内部旧行为。违反 review-01 R08 明确“旧fixture补上下文，不能生产默认跨团队”。activate/rollback服务本身根本没有角色/资源检查。

主代理已复现真实memory服务：team-b候选Ready；reviewer={id:"orphan-reviewer",roles:["reviewer"]} 无team直接approve成功；另actor={id:"cross-reviewer",roles:["reviewer"],team:"team-a"} 直接activate成功、releaseNo=1。HTTP测试通过无法证明直接服务安全。

修改：在服务事务内强制action角色与资源权限，缺actor/roles/team按明确可信身份模型拒绝；平台角色有明确全局scope可以无team，普通reviewer/developer不能以空team跳过。新建API在事务内验证角色与ownerTeam。采用已有HTTP各action角色清单，reviewer不能propose/activate/rollback，approve仍按candidate所需规则验证及自审批拒绝。内部task若需要系统身份，用由构造/可信调用者提供的明确入口，不能用生产“角色/团队缺失就允许”。旧CLI服务路径本来调用HTTP可信token，应补testsfixture完整actor，而非弱化生产。不得在src增加NODE_ENV/test分支绕过授权。

测试同team普通合法、跨team、缺team、空roles、缺actor、reviewer直接发布、无权限直接审批，memory/sqlite；拒绝后没有release/approval/成功审计。既有真实CLI/UI测试继续通过。

## A02 [P1] CLI自建Store没有使用自定义密钥

src/cli/dataapi.js server start/bootstrap 调用createSqliteStore(path) / createMemoryStore()，未传config自定义secret box。factory虽修，注入的旧store仍按默认环境变量加密。改为统一factory/构造provider贯通且所有权明确，命令覆盖后必须同一normalize校验，不在建库/bootstrap之后才校验非法flag。CLI只设置CUSTOM_SECRET_KEY/CUSTOM_PARAM_HASH_KEY、默认变量不存在的真实SQLite start/bootstrap+数据源保存/读取、执行HMAC要验证。错密钥拒绝解密不能当空配置。

## A03 [P1] 选项/实例env仍可绕过单一配置

server/index.js storeConfig在normalize之后另取，未知type落memory，sqlitePath也未进入同一校验；isMemory和datasource isDevInsecure仍读取process.env而非实例env。显式config/storeConfig存储类型不应因为全局NODE_ENV=test被改成memory。把legacy options统一合并规范化（互斥条件清楚）后再建资源；只用同一env和生效配置作决定。测试global test、instance production+显式sqlite保持sqlite；非法storeConfig拒绝；实例env关闭dev旁路时全局变量不能开启该实例。

## 交付

DeepSeek core负责上述公共服务/factory/CLI/fixtures，已有范围不变，不触碰PG/harness/cluster/合同文件。首轮失败测试后修，再继续review-01 R03/R04/R05/R07及review15 memory/sqlite合同修复。R02之前先实现后补测试情况如实记录，今后每包均先失败test，不伪造历史红测试证据。root完成复审才关条目。
