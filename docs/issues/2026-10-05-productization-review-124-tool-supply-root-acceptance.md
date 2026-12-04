# Review124：独立工具依赖扫描准备包root验收

## 结论和完成标准

116/120接受独立准备范围；不代表G5整体通过。标准是主应用和tools各自真实扫描、未知结果非成功、范围验证与hash读取共享边界、自己的子进程真实结束、依赖文件不变。原113仅主应用范围保留历史。

## root独立验证

- 最终专用45/45，0失败/跳过/取消，自然23.618秒；`.cache/review/root-supply-chain-after120.log`。
- 最终官方源真实npm10.9.4完整扫描：主应用37项、openapi-validator独立工具9项，各audit已知0，exit0，无拒绝项，全部4份package/lock哈希未变。
- 默认npm镜像完整扫描：两个目标都无法取得audit结果，total保持未知，exit3；不能将未取得结果写成0漏洞。主应用/工具清单均完成，文件未变。
- 原缺锁实际fixture重跑完整入口exit3，rejectedTools明确tools/missing-lock，不再exit0。
- 原tools根junction实际fixture：discoverTargets拒绝tools链接，无外部工具目标；snapshotLockfiles无外部工具哈希。这里只调用实际发现/hash入口，未声称执行该fixture完整扫描。
- 仅将真实npm版本子进程替换为真实Node exit7，其他调用保持原spawn：fail-fast exit3、failed=true、stage=npm-version、无产物目录，仅一次子进程调用，未继续包扫描。`.cache/review/root-supply-version-after120.log`。

前三项及junction日志`.cache/review/root-supply-scans-after120.log`；本轮三次实际扫描自然结束，无自己的遗留子进程。官方输出`.cache/supply-chain/root120-official-1791207569092`；镜像输出`.cache/supply-chain/root120-mirror-1791207578362`。

## 边界

冻结已接受scripts/supply-chain与tests/supply-chain，后续真实G5接入另写要求。没有运行远端CI/容器/实际生产部署，也未证明企业合规、密钥轮换、审计防篡改。Windows不宣称0600等同完整ACL；tools仅当前一层独立包。未知外部进程和受保护旧目录不动。
