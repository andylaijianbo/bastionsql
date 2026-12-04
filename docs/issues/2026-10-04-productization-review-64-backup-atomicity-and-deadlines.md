# Review 64：备份工具包验收缺口

review58工具可运行并有真实恢复证据，但源码不满足若干既有安全要求。DeepSeek V4.1 Flash 继续同新scripts/tests/docs范围，不改existingStore/HTTP/CLI/package/PGharness。

1. dumpDatabase existsSync后rename会覆盖检查后新出现的目标（Windows/Unix均不能用先检查代替exclusive）。真正exclusive发布/占用目标，输出与临时文件权限严格0600、路径/父目录重解析点明确，失败只清本次所有权文件不删竞争者。pg_dump的temp也exclusive保留不可被别进程抢占；用受控输出fd/安全私有目录。补两个进程同目标仅一成功、原existing内容未改、race新文件不覆盖。
2. assertEmptyTarget仅数information_schema.tables，函数、sequence、enum、materialized view、自定义schema/extension等非表对象可能仍被当空；且raw client.query/end没有client-side deadline。恢复需真实空目标/受控目标schema边界，非空对象与当前连接DB身份核对；连接、查询、end全部有界并销毁迟到资源，错误不echodriver。pg_restore加入单事务失败撤回，损坏/半可读dump失败不留半恢复。默认不允许requireEmpty=false绕过普通恢复安全边界。
3. runCommand timeout后只spawn taskkill，等待close无限；taskkill不可用/失败、非Windows均无法证明总deadline。实现跨平台有界退出、关闭stdio、迟到事件单次结算、实际owned child的终止与残留证据。严格正整数预算，0/负数/Infinity不fallback；shouldCancel在准备锁等待/解压/运行期都有效，不只下载。错误无需原spawnError详细秘密。
4. 下载redirect:'follow' 未限制最终HTTPS官方origin；只能官方来源必须包括每跳，不仅初始URL。完整archive entries检查不能使用截断128KB stdout的tar listing，否则未检查后续条目；检测输出溢出拒绝，或有界流逐条验证全部，并检查link/reparse。cache parent realpath、文件symlink、所有递归清理实际目标在自有workspace目录（安全审批拒绝不得绕过）。
5. tests“injected child-process path is never executed”实际尝试spawn一段不能执行的text `.exe`，不能证明真的从未执行；秘密argv测试存在空数组no-op。改受控真实可执行helper记录argv/env或拒绝未受信tool路径，断言密码不argv/log且只注入子进程。版本需要真实major校验，不只返回文字。
6. 已有6项真实演练自然退出保留，同时将fixture是否包含真正加密的数据源/真实Store与简化同名表分清；当前是假enc字符串与自建简化表，不当正式服务恢复证据，完整真实Store/service调用依旧review09。

完成标准：独占输出、非表非空目标/损坏恢复事务回滚、blackhole查询/关闭/kill失败预算、取消/链接/完整路径扫描和真实凭据argv证据全部通过，无skip冒充真实验证。不因准备工具可用就声称整个备份安全完成。
