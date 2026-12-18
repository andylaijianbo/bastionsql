# 0042. 架构约束以可执行测试固化

## 状态

已接受（2026-12）

## 背景

依赖方向违规（`demo → surface`、`ops → sqlite`、`idempotency → sqlstore`）此前只能靠人工审查发现；随机 ID 生成也存在多套并行实现。文档化的约定无法阻止回归，配置项与部署文档也会持续漂移。

## 决策

1. 新增 `internal/architecture` 测试包，以 Go AST 解析仓库内非测试源码，强制执行层间导入规则：
   - `internal/demo` 不得导入 `internal/surface/`；
   - `internal/store/idempotency`、`internal/surface/ops` 不得导入具体 Store；
   - `internal/kernel` 不得导入 `internal/surface/`；
   - `internal/store` 不得导入 `internal/surface/`、`internal/engine/`、`internal/governance/`。
2. 同一测试包维护 `crypto/rand` 允许列表。标识符生成必须走 `internal/kernel/ids`；仅密钥、盐和非标识随机值可保留直接调用。
3. 配置文档覆盖测试：`internal/config` 读取的每个 `BASTION_*` 必须出现在 `docs/ops/deployment.md`，文档中出现的变量也必须仍被读取，双向防止漂移。

## 后果

- 违规在 `go test ./...` 中直接失败，并指出文件、导入路径与规则原因。
- 新增依赖边时，必须显式修改规则并写明理由，评审可见。
- 环境变量与部署文档保持同步；新增配置项必须同时补文档。

## 维护方式

规则集中在 `internal/architecture/imports_test.go` 的 `layerImports`、`forbiddenImport` 与 `cryptoRandAllowlist`，新增例外需在代码中说明理由，不允许静默放宽。
