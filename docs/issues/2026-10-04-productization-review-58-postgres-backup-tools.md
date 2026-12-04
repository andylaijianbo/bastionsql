# Review 58：提前准备 PostgreSQL 备份工具

review43 PG探针包代理交付56项通过，reviewer独立验证进行中。G0尚未结束，正式Store/HTTP/CLI整合review09继续等待；其不依赖公共服务的官方备份工具、隔离备份/恢复验证可先完成。

执行者 DeepSeek V4.1 Flash，仅新建 `scripts/lib/pg-backup-tools.js`、`scripts/prepare-pg-backup-tools.js`、`tests/pg-backup-tools/**`、相关docs/testing与docs/issues；必要 `.gitignore` 增加工具缓存忽略可做，禁止package/现有PGharness/Store/HTTP/CLI/前端修改。

沿用review09备份要求。官方 PostgreSQL Windows 下载页→EDB binaries ZIP，选与真实测试服务16同大版本，取得 pg_dump/pg_restore 及必需动态库，缓存自有workspace目录，不安装系统服务、不改PATH。下载大小/时间有界、只允许官方HTTPS来源、校验实际sha256并准确区分本地摘要与供应商签名。解压路径/重解析点/临时所有权检查、原子准备、取消/失败与并发准备不破坏另一进程工具；子进程windowsHide、有界、环境凭据不在argv/log。

真实执行version确认；使用既有PGharness注入的新测试数据库/schema，不改原harness。dump exclusive创建；restore仅确认空隔离目标，非空拒绝，破坏dump明确失败。放入包含加密连接、release/binding/credential摘要、audit/invocation的测试记录或现有Store fixture，实际备份→新空目标恢复→数量与值核对，来源不变。当前不假称已服务级业务调用恢复，此完整验证仍属review09。

有意义的缺工具/路径注入/凭据隐藏/超时/非空目标/破坏dump测试与真实16.x过程全部自然退出，记录命令和真实版本。工具缓存保留为可复跑依据；安全审查拒绝的历史残留目录不得绕过清理。
