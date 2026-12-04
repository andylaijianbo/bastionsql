# Review 60：server.close 吞掉资源关闭失败

Reviewer 实际构造 ownsDatasources=true 的memory测试服务，listen后将自有datasources.close注入受控拒绝；server.close仍成功resolve。输出 `{resourceCloseFailed:true,serverCloseReportedSuccess:true}`。src/server/index.js 对自有 datasource/store close 的 catch {} 会抹掉review51已修的“旧退役池未结束必须失败”结果。

DeepSeek V4.1 Flash G0核心代理既有server/index范围，承接54/56/57/59，一起完成。不得改别人Store/PG/HTTP新模块/package。

1. 自有资源关闭失败不能静默报告成功，返回稳定无driver秘密的可重试错误；仍尝试关闭其余自有资源，不能第一个失败就泄漏其他资源。不销毁注入且未授权拥有的外部资源。
2. close失败不缓存为成功，再次close确实重试未关闭自有资源；已经关闭的资源安全幂等。server关闭入口自身有整体有限等待预算，不能retention.inFlight或resource.close永不resolve让它无期限挂住。依赖promise无法强制取消时明确错误与所有权边界，既有datasource真实截止/释放契约保持。
3. 新增服务级测试：自有datasource失败→仍关自有store且错误；store失败；首次失败再次成功；永不resolve→整体预算拒绝；外部资源不关闭；真实listen关闭自然退出。调用方CLI关闭失败必须非零/稳定报告，不能吞掉，但保持用户授权的正常信号状态。

完整优雅排空与共享任务接入仍G2；本项仅保证当前停机结果真实、有界且不丢资源失败。phase0证据表引用服务级验证，不以registry.close单独测试代替server入口。
