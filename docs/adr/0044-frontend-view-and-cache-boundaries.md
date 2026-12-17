# ADR 0044: 前端视图与缓存边界

- 状态：已接受
- 日期：2026-12-08
- 背景批次：`docs/architecture/entropy-2026-12` 批次 H–M

## 背景

前端视图曾把路由级状态、查询、表单、表格与展示性卡片放在同一文件中：
`CatalogView` 848 行、`App` 782 行、`IAMView` 703 行。查询缓存键与错误消息
归一化也以字面量重复出现在多个视图，跨视图失效和错误展示依赖字符串约定。

## 决策

1. **视图是容器，面板是展示组件。**
   `views/*` 负责路由级查询、选中项、表单状态与提交副作用；
   `components/<feature>/*` 只接收显式 props，不自行发起数据请求。
   同一功能的状态仍由视图单点持有，避免状态复制。

2. **应用外壳拆分。**
   `components/app/*` 承载错误边界、侧栏、顶栏、命令面板、设备授权；
   会话门控、标签路由与缓存重置留在 `App`。命令面板自持查询与焦点陷阱，
   设备授权自持授权码与提示。

3. **缓存键单一注册表。**
   所有 `useQuery` / `invalidateQueries` / `setQueryData` 的键来自
   `web/src/api/queryKeys.ts`；参数化键为函数，批量失效使用 `*All` 前缀键。
   键是跨视图契约，不得在调用点拼写字面量。

4. **未知错误统一归一化。**
   用户可见错误消息统一经 `api/client.ts` 的 `errorMessage(err)` 生成，
   调用点不再重复 `err instanceof Error ? err.message : String(err)`。

5. **可执行约束。**
   `web/src/test/architecture.test.ts` 扫描生产源码并拒绝：
   - 重复的错误消息归一化表达式；
   - 注册表之外的缓存键字面量。
   约束与实现同批提交，防止回潮。

## 后果

- 新增前端功能时，先判断它属于视图状态还是展示组件；展示组件不得直接查询。
- 新增查询必须先在 `queryKeys.ts` 注册，再在视图或 API 层使用。
- 设计系统按钮变体、查询失败态、重试次数与 trace 透传仍是待确认事项，
  见 `docs/architecture/entropy-2026-12/README.md` 的问题池，不由本 ADR 决定。

## 修订（2026-12-17）

工作台功能上线后，有 8 个 `components/*` 自行请求数据。逐个检查后，第 1 条决策细化为：

1. **页面级数据归视图。** 自带筛选、列表与提交操作的面板是子视图，放在 `views/<area>/`：
   `views/governance/GrantReviewPanel`、`ReleaseBatchesPanel`，
   `views/observability/InvocationTrendsPanel`，`views/iam/IAMUsersPanel`。
2. **组件可以按需加载「传入的那一条」的详情。** 查询键完全由 props 决定，只在展开、切换或渲染该条目时发出，且不改写其他缓存。
   把这类查询提到视图里，视图就得按条目维护一组动态查询，复杂度会扩散到调用方。
   目前有：`ColumnImpact`（按表/字段的下游依赖）、`CandidateCard`（展开时的影响分析与基线）、
   `SandboxMock`（按场景的模拟数据），以及通过 `hooks/useBindingPreview` 预览字段范围的
   `GrantedFields`、`CatalogRequestForm`、`BindingsPanel`。
3. **共享的取数逻辑放在 `hooks/`。** `useBindingPreview` 从 `BindingFieldScope` 中移出，后者只做展示。
4. **约束。** `web/src/test/architecture.test.ts` 只允许上述按需加载组件在 `components/` 下调用
   `useQuery` / `useQueries` / `useMutation` / `useBindingPreview`；新增的页面级面板必须放进 `views/`。
