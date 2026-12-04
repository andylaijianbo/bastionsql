# Review155：150/153真实整包失败与测试自身收尾

## root实际证据与完成标准

root读取新日志deepseek-153-transfer-fixture-final.log：7项5通过2失败，0取消/跳过，自然7349.0474ms、自有PG停止并清临时目录。两项失败为PG numeric真实返回字符串1000/2000，预期却为数字。此结果保留，不是正式迁移失败，也不能算fixture已验收。

新增测试自身finally又存在fixture.close().catch(()=>{})与fallbackPool.end().catch(()=>{})；fallbackPool.query DROP没有原adminQuery共同期限。受控首次Store真实关闭后报错导致adminPool结束、业务schema保留，第二次公开close因adminPool=null不再DROP，该漏清被测试额外fallbackPool遮蔽。重复close成功必须真实清完自己可恢复的资源，不仅dir消失。

## 修改范围与要求

- 仅原150私有目录与证据；原DeepSeek实施，不改生产/公共helpers/107。
- 对真实SQL返回类型写准确预期，可选择业务测试表integer列或准确字符串预期；明确实际返回类型并保留它用于正式迁移/恢复后对比。不能宽松强转实际输出掩盖前后差异。
- 原153要求不变：清理失败主要错误可见。测试自己的finally也不能空catch；主要失败与全部close/drop/end失败一起记录，bounded real close后才清理资源。fallback SQL若保留必须采用既定连接/SQL/end预算。
- 公开fixture.close在第一次未确认Store结束时安全保留schema并结束自己admin pool，后续真实重试成功时必须能够重新获得自己的有界管理连接，DROP仍属自己的schema并实际清空归属，再结束管理连接；不可把这种可恢复工作转交测试旁路悄悄收尾。
- 受控close失败→真实retry测试必须实际查业务schema已不存在、归属清空、SQLite目录不存在；保留原失败可见性与主要错误身份。不得假造close、以测试进程退出替代资源结束。
- 最终专用整包一次新名日志，保留所有旧失败。自然完成0fail/cancel/skip、自有PG停清、源码冻结及接口交付后root独立验收；fixture合法不能替代107正式迁移恢复证明。

## 状态

先MD再交150原实施者。G1未验收，目标全范围保持。
