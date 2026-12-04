# PostgreSQL 备份工具准备与隔离演练（review-58）

本阶段只交付**独立备份工具**（pg_dump / pg_restore）与隔离的真实备份→恢复演练；正式 Store/HTTP/CLI 集成（review-09）仍待派发，本文件不声称 G1 完成。

## 1. 命令

```bash
# 准备工具到 workspace 忽略缓存（首次约 324MB，之后复用缓存并重算 sha256）
node scripts/prepare-pg-backup-tools.js

# 真实演练（需要既有 PG harness 注入的连接串）
DATAAPI_TEST_PG_URL="postgresql://user:<password>@127.0.0.1:5432/dataapi_test" \
  node --test tests/pg-backup-tools/pg-backup-tools.test.js
```

## 2. 工具来源与校验记录

| 项 | 值 |
|---|---|
| 来源 | 官方 EDB `https://get.enterprisedb.com/postgresql/postgresql-16.11-1-windows-x64-binaries.zip` |
| 归档 | 324093756 bytes（下单前 HEAD 与下载后本地 size 双向核对） |
| 本地 sha256 | `3761aee1252a2083679020b5dc79c75df2d567eea708a2cbb9f6ff5402e27101`（每次运行对当前磁盘文件重算） |
| 供应商校验 | EDB 在该 artifact 旁**不发布** checksum/签名（`.sha256` 返回 403）；因此只声明本地摘要，不冒充供应商签名验证 |
| 实际版本 | `pg_dump (PostgreSQL) 16.11`、`pg_restore (PostgreSQL) 16.11`（与测试服务同大版本 16；测试服务为 16.14） |
| 缓存 | `.cache/pg-backup-tools/`（`.gitignore` 已忽略；不安装服务、不改 PATH） |

## 3. 安全与生命周期

- 只允许官方 HTTPS 来源；下载有总期限与逐块字节上限，超限/取消即时 `abort`+`destroy` 并只删除本次 partial。
- 解压前用 `tar -tf` 校验条目（拒绝绝对路径/盘符/`..`），解压到本进程 staging 目录后**原子 rename** 提交；跨进程 `.prepare.lock` 保证并发准备不互相破坏；失败只清理自己的 staging。
- 工具路径必须 realpath 落在 cache 内，缓存目录必须位于 workspace 内；不暴露任意路径执行。
- `pg_dump`/`pg_restore` 子进程 `windowsHide`、有界超时；**密码只经 `PGPASSWORD` 环境变量**传递，不进 argv、不进日志；错误只报稳定退出码。
- dump 目标已存在即拒绝覆盖；恢复前要求目标是空的隔离数据库，非空返回 `TARGET_NOT_EMPTY`；损坏 dump 明确失败。

## 4. 真实演练内容（tests/pg-backup-tools）

用既有 PG harness 的连接串新建三个隔离数据库（源/空目标/非空目标），源库建 apis/releases/credentials/audit_events/invocations 并写入含 `enc:` 加密连接与凭据摘要的记录 → `pg_dump -Fc` → 恢复进空目标 → 逐表数量与关键值（token_hash、`enc:` 密文）一致、源库数量不变 → 非空目标被拒 → 截断的损坏 dump 明确失败 → 删除三个数据库与 dump 文件。实测：`tests 6 / pass 6 / fail 0`（另 5 项为缺工具、路径注入、缓存越界、凭据脱敏、超时终止）。

## 5. 明确不在本阶段范围

服务级业务调用恢复、迁移/备份 CLI 接入、启动/HTTP/CLI 集成与容量演练仍属 review-09 后续工作包。

### review-64 补强（本轮）

- **独占输出**：dump 目标先以 `wx` 原子预留（内容 0600），已存在即拒绝且不改动原内容；写入发生在本进程 0700 私有目录内的临时文件，成功后原子 rename 发布；失败只删除本次预留/私有目录；两个调用者竞争时不可能同时获胜（测试覆盖）。
- **真空目标判定**：不只看表，还统计视图/物化视图/序列/外部表、函数、枚举类型、非默认 schema 与非 `plpgsql` 扩展，并核对 `current_database()` 与请求目标一致；连接/查询/end 均有客户端期限，超时销毁连接；恢复**取消 requireEmpty 绕过**。
- **恢复原子性**：`pg_restore --single-transaction --exit-on-error`，损坏或半可读 dump 失败后目标保持 0 对象（测试断言回滚）。
- **子进程有界**：超时后 Windows `taskkill` / POSIX `SIGKILL` 均带时限并核验 PID 退出，stdio 关闭、结算恰好一次；预算必须是正有限整数（0/负数/Infinity 直接拒绝）；`shouldCancel` 覆盖下载、准备锁等待与解压。
- **来源固定**：重定向手动逐跳跟随，每一跳都必须是 HTTPS 且属于官方 origin；`tar -tvf` 完整列出（不截断）并拒绝符号/硬链接与特殊条目。
- **真实凭据证据**：测试用**真实可执行 helper** 记录 argv/env，证明密码只出现在子进程 `PGPASSWORD`、argv 与日志均无密码，父进程环境未被修改；缓存外的注入工具路径在 spawn 之前即被拒绝。
- **版本校验**：`assertToolMajor` 解析 `--version` 实际输出并要求 major 为 16，而不是只回显文字。

> fixture 说明：演练使用**自建简化同名表**（apis/releases/credentials/audit_events/invocations）与合成的 `enc:` 字符串，用于验证 dump/restore 的原子性与一致性；它**不是**正式 Store 结构或服务级业务调用恢复的证据，后者仍属 review-09。

### review-70 补强（本轮）

- **清单有界且逐条解析**：`tar -tvf` 使用有限字节预算（2MiB）与条目上限（20 万），超限稳定拒绝；`parseTarListing` 按固定字段解析（mode/links/owner/group/size/month/day/time/name），不靠日期正则猜测；仅允许普通文件与目录，符号/硬链接、device、fifo、未知格式与 `..`/盘符/绝对路径全部拒绝，且解析覆盖完整清单（后半段恶意条目同样被拒）。`maxStdoutBytes: Infinity` 现在被明确拒绝。
- **清理/移动前核对目录身份**：`assertOwnedDirWithin` 要求目标 realpath 仍在该操作自有父目录内、其直接父目录未被替换、且 `lstat` 不是符号链接；解压 staging、陈旧 extractedDir、dump 私有目录的递归删除都先做该校验，被替换则拒绝并保留，绝不触碰无关目录。
- **预留所有权**：dump 目标预留记录 `dev/ino/birthtime/size` 身份与实际生效 mode；发布前核对仍是本进程的未写预留，被替换则拒绝覆盖；失败只释放仍然属于自己的预留，被替换的目标绝不删除。`mkdtemp` 失败也会释放预留（私有目录创建在 `try` 内）。
- **取消与总期限**：`shouldCancel` 现在在执行期轮询（清单、解压、dump、restore），取消后终止本次自有子进程并有界核验 PID 退出（Windows taskkill / POSIX SIGKILL，结算恰好一次、stdio 关闭）；每个公开操作有一个 `totalBudgetMs` 总期限，逐步 clamp，多个步骤 timeout 不能相加超过声明预算；所有 deadline 输入严格校验（0/负数/Infinity 直接拒绝，无 `||` 回退）。
