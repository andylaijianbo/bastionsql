# store-tools：SQLite 迁移、PostgreSQL 备份与恢复

本文件说明 `scripts/store-tools/` 提供的三个命令：把只读 SQLite 正式库完整迁入空
PostgreSQL 目标（`migrate`），用 pg_dump 备份正式库（`backup`），把备份恢复到全新的空库
（`restore`）。命令本身不修改生产 Store/config/CLI，也不安装系统服务、不改 PATH。

## 1. 命令总览

```bash
# 只读 SQLite → 空 PostgreSQL（可显式重加密数据源密文）
node scripts/store-tools/store-tools.js migrate \
  --sqlite <source.sqlite> \
  --target-env <PG_URL_ENV_NAME> --target-key-env <TARGET_KEY_ENV_NAME> \
  [--source-key-env <SOURCE_KEY_ENV_NAME>] [--schema <name>] \
  [--snapshot-out <file>] [--total-timeout-ms <n>] [--max-records <n>] \
  [--max-bytes <n>] [--close-grace-ms <n>] [--json]

# 备份一个明确连接库（pg_dump custom 格式）
node scripts/store-tools/store-tools.js backup \
  --database-env <PG_URL_ENV_NAME> --out <file.dump> \
  [--cache-dir <dir>] [--pg-dump <path> --pg-restore <path>] \
  [--total-timeout-ms <n>] [--close-grace-ms <n>] [--json]

# 恢复到全新的空库（目标非空即拒绝）
node scripts/store-tools/store-tools.js restore \
  --database-env <PG_URL_ENV_NAME> --in <file.dump> \
  [--cache-dir <dir>] [--pg-dump <path> --pg-restore <path>] \
  [--total-timeout-ms <n>] [--close-grace-ms <n>] [--json]
```

参数规则是严格的：未知参数、重复参数、缺值、非正整数预算、未知命令一律拒绝；错误信息只给
安全类别与可信选项名，不回显输入值。

## 2. 连接与密钥只以环境变量名引用

- `--target-env` / `--database-env` 只接受**变量名**（如 `DATAAPI_STORE_PG_URL`），不接受
  连接串本身。把 URL/密码粘进这些参数会在创建任何连接前被拒绝，且 URL、密码、变量值都不会
  出现在 stdout/stderr。
- `--target-key-env`（必填）指向目标实例的 `DATAAPI_SECRET_KEY` 值；`--source-key-env`（可选）
  指向 SQLite 源库加密数据源连接时使用的密钥。
- 只给 `--target-key-env` 时，迁移要求源密文**已经**能被目标密钥解开，否则拒绝；
  同时给 source/target 时执行显式重加密。错 key 一律拒绝，绝不把解密失败当作空连接。
- 成功摘要只显示变量**名**、schema、记录数、字节数、源文件哈希与耗时，不显示连接串、密码或
  密钥。失败摘要可能显示本次自建的临时目录路径（用于排查），但不会显示用户传入的非法值。

## 3. migrate 的执行顺序与预算

### 2.1 连接 URL 的 TLS 策略（review-152/154）

`--target-env` / `--database-env` 指向的 URL 支持标准 libpq 参数，且不会被丢弃或降级：
`sslmode=disable|allow|prefer|require|verify-ca|verify-full`、`sslrootcert`、`sslcert`、`sslkey`
（`ssl=true|require` 等价于 `sslmode=require`，两者不可同时出现）。

- 策略通过子进程环境变量 `PGSSLMODE` / `PGSSLROOTCERT` / `PGSSLCERT` / `PGSSLKEY` 传给
  `pg_dump`/`pg_restore`；argv 里没有 URL、密码或 TLS 参数。
- 每次操作先清除继承来的 `PGPASSWORD`、`PGSSLMODE`、`PGSSLROOTCERT`、`PGSSLCERT`、`PGSSLKEY`，
  再写入本次连接的策略，避免父进程旧配置让 native 工具与内部空库检查出现不同策略。
- `require`：加密连接；提供 `sslrootcert` 时同时校验证书；提供 `sslcert/sslkey` 时始终出示客户端证书。
- `verify-ca` / `verify-full`：必须提供 `sslrootcert`，否则拒绝；内部客户端同样校验证书
  （node TLS 还会校验主机名，不弱于 libpq）。
- 未写 `sslmode` 时不做隐式 TLS 策略；需要加密请显式写 `require` 或更强。
- 未知参数名、重复参数、`#fragment`、非法百分号编码、空值、`ssl` 与 `sslmode` 并存、`disable`
  带证书参数，一律在建立任何连接之前拒绝；错误只给安全类别，不回显 URL、参数名或密码。
- `sslmode=require` 对无 TLS 的服务必须失败：备份不产出文件，恢复不留半结构。

本机验证边界：真实成功握手只在具备 TLS 的 PostgreSQL 上可验证；本仓库定向包验证的是
“策略不被丢弃/降级”（参数传播、`require` 对无 TLS 服务失败、verify-full 缺 CA 拒绝），
不把参数捕获当作真实握手成功的证明。

顺序固定：参数校验 → 源哈希（子进程内）→ 专属 Node 子进程只读导出 → 本地校验快照
（大小/摘要/版本/集合）→ 密钥检验或重加密 → （可选）独占写出 `--snapshot-out` → 创建目标
Store → 整批 `importSnapshot`（单事务，空目标校验）→ 有界关闭 Store → 清理本次临时目录。

- **目标非空拒绝**：目标 schema 中任一正式表已有数据即拒绝，且不删除任何既有数据。
- **只读导出隔离**：`node:sqlite` 是同步 API，单条原生语句无法被外层中断，因此导出放在
  `scripts/store-tools/export-worker.js` 子进程里；父进程从 spawn 起就分别记录 `error`
  与真实 `close`，超时/取消时只终止这个自有子进程并在同一段 close grace 内等待真实 close。
  未确认 close 时目录保留、操作失败，且**不会**开始 PG 导入。
- **唯一总期限**：`--total-timeout-ms` 覆盖参数、导出、快照校验、连接、导入全过程；每步只用
  剩余时间，不会各自重置。`--close-grace-ms` 是明确的收尾窗口，单独计入并写在摘要里。
- **取消语义**：SIGINT/SIGTERM 会取消当前操作；每个**新的副作用**（创建目标连接、导入、
  写 `--snapshot-out`）之前都会重新检查取消与剩余预算，取消后不再开始导入并返回非零退出码。
  已提交的导入不回滚——取消摘要会明确说明“已提交的操作可能已生效”，不会假装撤回。
- **中间快照默认不落盘**：只有显式 `--snapshot-out` 才会写出快照（独占创建、已存在拒绝、
  尝试 0600）。失败只清理本进程创建的临时目录。

## 4. backup / restore

- `backup` 只针对 `--database-env` 明确指向的那一个数据库；目标文件已存在即拒绝覆盖，
  dump 写入本进程私有目录后原子发布，密码只通过子进程 `PGPASSWORD` 传递，不出现在 argv
  与日志。成功摘要记录真实的 `pg_dump (PostgreSQL) 16.x` 版本、字节数与工具来源模式。
- `restore` 要求目标库**真的空**（表/视图/序列/函数/枚举/扩展/非默认 schema 全部为 0），
  使用 `--single-transaction --exit-on-error`：损坏或半可读的 dump 失败后目标不留部分结构。
  恢复完成后才创建服务读取，不会先建 Store 把空库占满。
- **工具来源两种模式**（互斥）：
  - 缓存模式（默认）：使用 `--cache-dir`（默认 `.cache/pg-backup-tools`）中已准备好的
    EDB Windows 客户端（`pg_dump.exe`/`pg_restore.exe`，PostgreSQL 16.x 同大版本）。该模式
    **只校验**：归档字节数与 SHA-256、工具位于缓存内、真实 `--version` 一致；缺少工具时
    明确提示先运行 `node scripts/prepare-pg-backup-tools.js`，本命令不会静默重新下载 324MB。
  - 本地模式（跨平台）：显式 `--pg-dump <path> --pg-restore <path>`。路径必须带平台正确
    文件名（Windows `pg_dump.exe`/`pg_restore.exe`；其他平台 `pg_dump`/`pg_restore`，且需可
    执行位），两者真实 `--version` 主版本必须相同且不低于 16。
- 备份内容与密钥分离：dump 里的数据源密文仍由实例密钥保护，dump 中**不含**密钥。恢复后必须
  用同一个 `DATAAPI_SECRET_KEY`（或先做重加密）启动服务，否则数据源连接无法解密。
- 恢复后的数据源连接对象仍指向备份时刻的库；若要在恢复库上提供服务，需显式更新该连接
  （本仓库的验收测试即如此操作）。
- 审计链边界：`audit_events` 作为数据完整迁移/备份；外部 checkpoint（G5）当前未接入，
  本工具不做 checkpoint 校验，也不声称已完成。

## 5. 失败与资源收尾

- 所有 Store、SQL 连接、子进程都在 `finally` 中有界关闭；关闭失败会与原始失败一并可见，
  不会被吞掉（关闭失败返回非零退出码并说明“可能已生效/需复查”）。
- 只清理本次自己创建的 schema/数据库/临时目录/子进程；不删除他人的缓存、锁、数据库或进程。
- 每个自有子进程都有：spawn 起记录的真实 close、单一有界收尾窗口、最多一次终止，以及
  “close 未确认就报失败”的规则。取消/超时不会宣布完成。

## 6. 已知边界（如实声明）

- 原生 SQLite 单条阻塞语句不可中断：外层只能终止整个导出子进程，无法打断语句本身；因此
  短预算的真实证据是“外层有界失败 + 子进程真实 close + 未开始导入”。
- 源文件 SHA-256 的“迁移前”计算在导出子进程内（父进程可终止它）；“迁移后”复核与快照文件
  的读取/解析是父进程内的同步本地操作，受 `--max-bytes` 规模上限约束，但不被 operation
  deadline 中断。
- 缓存模式的 324MB 归档摘要计算是同步读；`measure` 期间不发网络请求。
- pg_dump/pg_restore 超时后，helper 现在会在同一段 close grace 内等待真实 close 并返回
  `closeConfirmed`；未确认时本工具报失败，不宣布成功。

## 7. 可复跑命令

```bash
# 只读 SQLite 迁移（示例；密钥值放在环境变量里，不写进命令行）
DATAAPI_STORE_PG_URL="postgresql://user:pass@host:5432/db" \
DATAAPI_TARGET_KEY="<target secret>" DATAAPI_SOURCE_KEY="<source secret>" \
  node scripts/store-tools/store-tools.js migrate \
    --sqlite ./dataapi.sqlite --target-env DATAAPI_STORE_PG_URL \
    --target-key-env DATAAPI_TARGET_KEY --source-key-env DATAAPI_SOURCE_KEY \
    --schema dataapi_migrated --json

# 备份 → 恢复到全新空库
DATAAPI_STORE_PG_URL="postgresql://user:pass@host:5432/prod" \
  node scripts/store-tools/store-tools.js backup \
    --database-env DATAAPI_STORE_PG_URL --out ./backup/store.dump --json
DATAAPI_RESTORE_PG_URL="postgresql://user:pass@host:5432/restored" \
  node scripts/store-tools/store-tools.js restore \
    --database-env DATAAPI_RESTORE_PG_URL --in ./backup/store.dump --json
```
