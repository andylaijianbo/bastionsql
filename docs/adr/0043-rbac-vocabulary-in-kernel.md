# 0043. 角色与权限标识集中到 kernel/rbac

## 状态

已接受（2026-12）

## 背景

角色与权限标识此前散落在 `internal/governance`、`internal/kernel/bundle`、Control Plane 路由、MCP 作者面、demo 种子与 CLI 默认值中。角色常量只存在于 `governance`，导致 bundle 和 demo 只能硬编码字符串；权限标识没有任何常量，拼写漂移只能靠测试偶然发现。

## 决策

1. 新增 `internal/kernel/rbac`，只包含角色与权限标识常量，以及 `PermissionKeys()` 返回的规范权限集合；不包含任何授权逻辑。
2. `governance` 的 RBAC 判定、权限目录、内置角色，`bundle` 的快照校验，Control Plane/MCP 面的权限检查，demo 种子和 CLI 默认值全部改为引用 `kernel/rbac`。
3. 删除 `governance.Role*` 常量，不保留别名；所有调用方同步迁移。
4. 新增两条可执行约束：
   - `internal/architecture` 禁止生产代码出现与 `rbac.PermissionKeys()` 完全相同的字符串字面量；
   - `internal/governance` 校验权限目录与 `kernel/rbac` 权限集合双向一致。

## 后果

- 角色与权限标识只有一个事实源，新增权限必须同时进入常量、目录与校验测试。
- `kernel/bundle`、`demo` 不再依赖 `governance` 才能获得角色名。
- 人类可读错误消息中的权限名（如 `"api:read permission required"`）不受约束影响。
