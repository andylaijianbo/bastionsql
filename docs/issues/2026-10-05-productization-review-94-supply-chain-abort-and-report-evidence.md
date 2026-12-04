# Review 94：供应链8项绿后的实际入口缺口

root独立90专用8/8、0skip/cancelled，自然0.61秒。调用完整runSupplyChain并本次显式官方registry：exit0、真实CycloneDX37组件、npm audit total0、锁未改变；产物`.cache/supply-chain/root-official-review90-1791177529712/`。默认镜像失败仍属真实历史；不是扫描风险为零保证。85整体还未接受，93仍需实现。

## 实际复现（隔离fixture，无真实秘密）

- runBounded child400ms、signal20ms取消、timeout2000ms：仍exit0、timedOut=false，约554ms返回。options.signal完全忽略，85 abort/reap要求缺失。
- 完整runSupplyChain注入合法SBOM结构，其component.name含本次环境fixture token：sbom.cdx.json仍保存该值，exit0。redact只用于audit输出，SBOM/report未脱敏；威胁模型“所有输出已脱敏，不会含registry token”与源码不一致。
- report.environment.npm实际null；report没有before/after锁哈希、所涉及的tools独立锁路径/版本，仅changed=[]和笼统边界。不能验证所宣称的每份锁依据，也未完成85/93实际npm版本要求。

## 原G0范围继续85/87/90/93/94

- AbortSignal贯穿总入口/实际子进程，预取消不spawn，运行中kill/reap，结束清listener/timer；中断停止后续扫描/写报告，不后台写。专用实际入口负向，不只传参mock。
- 所有输出按结构安全脱敏（SBOM、audit、report/error），至少环境已知秘密与常见headers/Authorization/URL userinfo，不改扫描依据的源锁，不将有秘密的伪SBOM照抄。保持JSON可解析与报告准确，fixture证明不再泄漏。
- 真正npm --version、本次registry来源；保存每份主/独立工具package与lock的before/after hashes、列表及tool是否独立扫描。工具版本识别结果与未覆盖边界明确，不声称做过未执行的扫描。
- 明确受控输出runId不能越过`.cache/supply-chain`，exclusive已存在拒绝仍保持。必要实际run入口negative及exclusive文件权限，Windows权限边界如实写。
- 真实主应用默认源失败/官方源成功两种均可复跑，不改全局npm配置、不升级/安装生产依赖；更新中文说明与威胁模型，只写真正保护的路径。G5整体仍等正式07。

root仅复审测试，源码由原DeepSeek V4.1 Flash修改。模型当前只G1在修91，待slot恢复G0，不并行四个请求造成429。
