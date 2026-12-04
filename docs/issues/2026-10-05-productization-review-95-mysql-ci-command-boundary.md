# Review 95：MySQL TLS 的 CI 启动参数与实际覆盖

root 只读复审 G4 尚在修改的 `.github/workflows/ci.yml`，补充原 89 的可移植验收要求；不扩大适配器范围。

## 已发现

- 新增 `mysql-tls` service 的 `options` 中放了 `--ssl-ca`、`--ssl-cert`、`--ssl-key`、`--require-secure-transport`。这些是 mysqld 参数，GitHub service 的 `options` 是传给 Docker 创建容器的参数，不能直接混用，否则服务创建阶段就会失败。
- 当前 job 仍只选择 `mysql-datasource-security.test.js`；仅增加 TLS 环境变量和第二个 service 不能证明实际 TLS 测试被执行。
- 证书来自 checkout 文件时，必须考虑 service 创建/启动发生在步骤执行之前；不能假定 checkout 已完成，再引用尚未准备的证书启动服务。

依据：[GitHub workflow service options/command](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#jobsjob_idservicesservice_idoptions)、[Docker container create](https://docs.docker.com/reference/cli/docker/container/create/)。本机没有 Docker，以上是配置和官方参数边界核对，不声称已运行远端 CI。

## 原 G4 DeepSeek V4.1 Flash 修改要求

- 按原 89 完成可移植真实 mysql2 握手测试，并在 CI 中明确运行；与真实 mysqld SQL 测试分别记录。
- 若保留第二个 TLS mysqld，须采用合法的容器命令/配置方式，并保证证书先准备好再启动；健康检查也须适配强制加密。不得把 mysqld 参数塞进 Docker options。
- 若可移植协议 fixture 已覆盖同一实际认证连接的合法 DNS、错名、不信 CA、未发送认证数据，不必为验收增加未经执行的第二个 service。可以保留单个真实 SQL service，明确运行 TLS fixture，减少不能证明的配置。
- 不要求本机不存在的 Docker 或伪造远端成功；提交可复跑命令、实际本地结果和远端未执行边界。保持原 83/86/89 其余要求，不修改他人文件。

root 仅书面审查与独立验证，源文件由原 G4 实施。
