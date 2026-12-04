# Review 52：运维独立模块的最后流程边界

root独立operations62/62通过、0跳过、自然退出，review48既有回归通过。尚有以下实际复现和源码缺口，先写本文件再交原G5 DeepSeek；原44/48授权文件不变，不改任何服务接入文件或package，不跑并行其他包完整unit。

## 1. 流式校验的时间限制无效

root使用async iterator，其next永不resolve，`verifyChainStream(source,{maxDurationMs:20})`；100ms外部deadline先到，返回`outer-deadline-hit`，iterator.return未调用。当前maxDuration只在push事件后检查，for-await等next和return都可能永远停留。

使用真正绝对截止时间包住next及退出清理，明确定义默认时间/可配置上限且严格校验，支持caller abort signal；晚到事件不接受。调用iterator.return/受控取消接口并有界等待，无法强制销毁任意第三方Promise的边界准确说明。测试next永不回、延迟后回、return永不回、throw、abort及真正自然退出。不能只靠push时钟检查声称时间有界。

## 2. 日志字段仍允许完整URL与可变全局规则

logger.route正则允许scheme、?、#、userinfo字符，因此完整URL/查询token可写sink。只接受已经路由匹配的path模板，拒绝scheme/userinfo/query/fragment，不把请求原始URL当route。各字段不得执行getter，拒绝accessor输入（包含arrays/accessor），错误不回显。

公开logger.fieldSpecs指向浅冻结全局FIELD_SPECS，其中phase.values等可被调用者push任意字符串，污染全部实例的字段验证。内部规则深冻结或实例复制；公开摘要不共享可变内部引用。测试修改公开规则后两个实例仍拒绝非法phase，caller对象不被freeze/修改，秘密标记不出sink。

## 3. 清理后继续校验和再次清理

planRetention返回boundary没有签名，verifyChain(checkpoint=该boundary)不能接续；当前plan只能从sequence1全历史验证，再次清理已裁切链会失败。提供明确签名边界或受控签名生成接口，校验起始可信边界到末尾可信checkpoint再出新清理边界，不伪造历史或通过无签名head。

测试完整链→导出可信checkpoint→第一次清理→保留链验证→新增事件→第二次导出/清理→校验，以及边界被修改/换key/漏事件拒绝。起始与结束checkpoint count/seq绑定一致，并准确说明外部保存前不得删除。保留计划仅纯函数，不能假称本包实际删除Store。

## 4. 一次请求指标完成的原子性

beginRequest只验证三个metric label键相同，未验证values分别可接受；finish先ended=true/dec inFlight再observe/counter，后两步失败留下半完成且不能重试。开始前校验所有配置与label值，完成时预检/原子更新三个指标，失败无半计数。测试三个metric枚举不一致、series上限、溢出、clock无效/负向、并发重复success/failure/abort，每请求恰一次最终统计或稳定失败。

审计未知kind的FIELD_SETS缓存也不能任意kind导致无界Map；固定已知缓存/统一默认Set，明确总预算。完成后targeted真实结果、62项原回归保留，自然退出，root复验后接受独立包再准备G5服务接入。
