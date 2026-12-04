# 真实 MySQL 测试说明（harness 阶段）

本文说明本仓库如何用**真实 MySQL** 运行 harness 边界测试。当前阶段只交付 harness（准备/启动/探测/关闭），尚未接入 datasource adapter；adapter 由后续单独工作包派发。全部内容只使用合成数据、隔离随机数据库与 loopback 动态端口，不使用任何既有 MySQL 实例或业务数据。

## 1. 命令

| 命令 | 用途 | 缺少数据库时的行为 |
|---|---|---|
| `node scripts/run-mysql-tests.js` | **自包含**：按需下载官方 ZIP、准备并启动本地 MySQL、跑测试、结束后清理 | 自动准备，无需手工安装 |
| `node scripts/run-mysql-tests.js --strict-env` | 使用已有 MySQL 服务 | 未设置 `DATAAPI_TEST_MYSQL_URL` 时**直接失败**（不准备、不跳过） |
| `node scripts/run-mysql-tests.js --embedded` | 忽略环境变量，强制准备本地实例 | 总是准备 |

位置参数可指定测试文件或 glob，默认选择由 `scripts/lib/test-selection.js` 决定（`tests/integration/mysql-*.test.js` 与 `tests/mysql-harness/**/*.test.js`，见 review-79）；未识别的 `--flag` 会转发给 `node --test`。示例：

```bash
node scripts/run-mysql-tests.js tests/integration/mysql-harness-lifecycle.test.js
```

已存在的外部实例（`--strict-env`）只做连接与查询检查：harness 不会初始化、不会停止、也不会清理该服务，只创建/删除自己的随机测试数据库。

## 2. 二进制来源与校验记录

- 来源：官方 CDN `https://cdn.mysql.com/Downloads/MySQL-8.4/mysql-8.4.11-winx64.zip`（Windows noinstall ZIP，含完整服务端；不注册服务、不改 PATH、不安装到系统目录）。
- 官方校验材料：`...zip.md5` 与 `...zip.asc`（detached PGP 签名）均由同一 CDN 取得。
- 本地 SHA256 必须在每次运行时**重新计算**当前磁盘上的 ZIP，不使用历史 sidecar 作为本次证据。
- 签名状态如实记录：本机没有 `gpg` 时为 `not-available`（签名材料存在但**未验证**），绝不声称已验证供应商签名；gpg 可用且公钥缺失记为 `unverified-no-public-key`；只有真正验签失败才算 `failed` 并中止。
- 实际记录示例（2026-10-04，本机实跑）：

| 项 | 值 |
|---|---|
| 二进制版本 | `8.4.11`（`SELECT VERSION()` 实测，`MySQL Community Server - GPL`） |
| 归档字节数 | `281191914` |
| 官方 md5（`.md5` 文件） | `2e833921898a9a030ea6bfe81bd811bc` |
| 本地 md5（重算） | `2e833921898a9a030ea6bfe81bd811bc`（一致） |
| 本地 sha256（重算） | `a492371d687d2bab088b0062581144a0044b8964baefdf4faa579292b423d25c` |
| 签名材料 | `mysql-8.4.11-winx64.zip.asc`，sha256 `a3e8621364225a50eb37b24503d00298b1d0514cb33f489bd239456e2d54df6b` |
| 签名签发者指纹（从签名包读出） | `BCA43417C3B485DD128EC6D4B7B3B788A8D3785C` |
| gpg 验签 | `not-available`（本机无 gpg；未验证，不冒充已验证） |

## 3. 缓存与目录

- 缓存目录固定为工作区内的 ignored 目录 `.cache/mysql/`；传入其它路径（例如系统临时目录）会被拒绝，避免把 harness 指向任意目录树。
- 下载使用**每进程独立**的 `.part` 文件并原子提交；两个 harness 并发准备不会互相覆盖，也不会删除对方的中间文件。
- 下载有总期限、声明长度上限与期望字节校验；`.md5`/`.asc` 额外限制为小文件上限。
- 解压有**跨进程锁**（缓存目录内 `.extract.lock`，带 pid 与过期保护）：先 `tar -tf` 列出条目并拒绝绝对路径、盘符或包含 `..` 的条目，然后解压到本进程独立的 `.extract-<pid>-<rand>` staging 目录，校验 `bin/mysqld.exe` 存在后再 `rename` **原子提交**到最终目录。两个 harness 并发准备时不会互相覆盖，也不会删除对方的解压结果；失败只清理自己的 staging 目录。锁内的陈旧无效目录才会在持锁状态下移除。解压后 `mysqld.exe` 的真实路径必须仍位于缓存目录内。

## 4. 生命周期、所有权与清理

- 数据目录：`mkdtemp` 创建后取 **realpath**，确认仍在系统临时目录内，并写入 ownership marker（`.dataapi-mysql-harness-owner.json`：kind/token/pid/createdAt）。
- 删除前校验：realpath 仍在临时根内 + 本次进程注册过该目录 + marker 的 kind/token 完全匹配。目录被替换（junction / 符号链接）或 marker 被改写都会拒绝删除。
- 只终止命令行引用**本次数据目录**的 mysqld/mysqladmin 进程；不做任意 PID 或按名字的批量杀进程，因此不会误杀其它实例。
- `stop()` 幂等且可重试：先 `SHUTDOWN`（失败再 `mysqladmin shutdown`，密码经 `MYSQL_PWD` 传递，不出现在命令行），进程未退再终止进程树，最后校验无遗留进程再删除目录。失败不会缓存成成功，会保留目录供重试。
- 启动、初始化、账号创建、版本探测与关闭全部有客户端截止时间；超时会销毁自己的连接并清理，不会等到父测试超时。
- 父进程被强杀（SIGKILL）时无法运行清理：会留下带 marker 的临时目录与 mysqld 进程，这是已知边界；正常 SIGINT/SIGTERM 与失败路径都会收尾（见第 5 节）。

## 5. 信号与失败清理

- `scripts/run-mysql-tests.js` 注册一次 SIGINT/SIGTERM 转发：把信号送给 `node --test` 子进程，并在 `finally` 里停止本地实例（记录 graceful / forcedKill / 目录是否删除）。
- Windows 无法向子进程投递可捕获的 SIGTERM/SIGINT（`child.kill` 直接终止进程，不运行清理），因此该项在 win32 上显式 skip 并说明原因；同一路径由「signal bridge 单元测试（信号→转发→143/130 映射）」与「服务器已接受真实 SQL 后中止启动 → 停止运行中实例并删除目录」两项真实覆盖。非 win32 平台会执行真正的 SIGTERM 子进程用例。
- 启动阶段的取消（`shouldCancel`）与测试超时走同一条清理路径。
- 端口冲突、探测失败、取消、停止失败重试、晚到连接都在 `tests/integration/mysql-harness-lifecycle.test.js` 里用真实进程复现并断言清理结果。

### 实测结果（2026-10-04，本机）

```
node scripts/run-mysql-tests.js
# tests 14 / pass 13 / fail 0 / skipped 1（win32 SIGTERM 子进程用例，原因写在 skip 文案）
# 输出含官方来源、md5/sha256、签名指纹与 graceful=true / forcedKill=false / dataDirectoryRemoved=true
```

不设置 `DATAAPI_TEST_MYSQL_HARNESS` 直接跑该文件时：`tests 10 / pass 6 / fail 0 / skipped 4`，因此 PostgreSQL 套件不会因此下载或启动 MySQL。

## 6. 与 PostgreSQL 套件的关系

`npm run test:postgres` 的默认 glob 会包含本目录文件，但 MySQL 用例在缺少 `DATAAPI_TEST_MYSQL_HARNESS=1` 时会显式 skip（原因可见），因此 PG 套件不会下载或启动 MySQL。MySQL 用例请用第 1 节的命令运行。

## 7. 明确不在本阶段范围

- datasource adapter、连接池接入、TLS 证书、DNS pinning、prepared 参数、只读事务与 maxRows 语义等属于独立的 adapter 工作包（现已作为纯模块存在，证据见 `2026-10-05-mysql-adapter-evidence.md`）；本文只描述 harness，本阶段不修改 store/HTTP/config/CLI。
- 正式企业数据库类型、容量、证书与合规要求仍属最终决策。
