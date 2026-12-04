# Review175：173绿色验证仍绕过失败时的文件保留

## 实际复审依据

173已FINAL并interrupt，root读取实际4/4、8370.1637ms、自有PG停清的新日志。正式main管理调用ledger传递已补；不因这些已做改动宣称整个G1通过。

但恢复的私有测试四个外层finally都直接fs.rmSync目录。永久未确认用例刚断言应保留目录，finally立即绕过ledger删除；Pool/schema用例checkout client只在断言全部成功后release，若前面断言失败，client引用不在finally，cached end继续pending，却仍删除目录。原170/171明确要求失败也归属收尾和未确认不删除，现有4/4正常路径不证明失败路径。

runWithCleanup的control.keep只按.resource允许任何该资源新错误，也不是171所需准确已断言错误对象/集合。当前四项没有真正证明“新的最终收尾失败必须测试失败，且主错误身份保持”。

## 修订要求（同173私有范围）

1. 删除无条件finally文件清理。所有本次目录由ledger在真实关闭确认后删除；故障用例观察保留后，通过实际可证明的关闭重试恢复确认，再由ledger收尾，不手工绕过。若某资源无法确认，保留准确归属与失败，不能为零残留表面结果直接删目录。
2. 真实checkout client在取得当刻进入用例的资源记录，任何断言/查询失败都finally真实release；不能把release放在成功断言后而没有失败兜底。release/close/drop异常同主错误一起可见，不覆盖主错误身份。
3. 永久未确认验证可以在断言保护行为后解除受控故障，观察原真实close操作已完成并实际重试确认，再让ledger删除。不要mock关闭事件/结果，不用listening/totalCount等统计字段假定SDK关闭成功。保留真实操作promise作为确认依据。
4. 只放行已经真实断言的确切受控错误（对象/确切cause集合），不按整个resource把任意新增错误放行。控制故障必须用明确本次对象，错误记录仍留存。
5. 增加有意义的两个真实负向：主断言在client release前失败时，所有自己的client/pool正常结束、主错误保持；最终收尾产生未预期错误必须被runWithCleanup拒绝，不能出现绿色。实际自有资源/动作与受控故障可使用，不伪造PG/HTTP结果、close/exit。
6. 固定源后受影响私有包一次新名日志，旧173绿与此前失败全部保留；交准确hash/结果/exit/自有PG停清/未确认资源。正式main仍等待174工具固定，不跑全unit/defaultPG/UI。

## 范围与状态

只tests/store-transfer-integration/**、main必要对应接入和175证据；原173main所有ledger传递及13集合/WAL/真正新服务验证保持。工具174、接受fixture、生产、sharedPGhelpers/harness、runner/package/locks/CI冻结。仍单一DeepSeek实施，root审查与实际验证，先MD再实施。G1未通过，全部G0–G6目标保持。
