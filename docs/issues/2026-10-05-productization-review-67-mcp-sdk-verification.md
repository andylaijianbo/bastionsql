# Review 67：MCP 客户端验收补充

2026-10-05，补 review08/31 的 G6 预备要求。尚未派发实现，不代表服务已通过。

## 核对结果与要求

1. 官方 TypeScript SDK 2.3.0 已发布，但直接构造 Client/Server 默认仍使用旧协议。现代协议必须显式选择版本协商，不能凭依赖版本声称已测2026-07-28。测试需记录实际wire版本、对应headers和meta，并证明没有走旧initialize会话。生产若采用官方server，遵守2.3.0每请求创建server/transport要求，不能跨请求复用已连接实例。
2. 官方 Python SDK v2.0.0稳定发布说明已明确支持2026-07-28及旧协议，不能在未核对具体运行版本前把Python限于旧版。实施时精确锁定可取得的稳定版本并保存依赖清单；两官方客户端均验证现代list/call/error、订阅和关闭。旧版兼容另有明确矩阵，原始fetch只用于边界检查，不作为第二官方客户端。
3. 订阅第一条消息为acknowledged，后续通知包含对应subscriptionId。真实发布、回滚、权限撤销由实际服务产生；两实例间收到变化。每种客户端都需检查断开后服务释放资源，而非只证明一次连接成功。

上述属于既有授权范围，无需企业参数。只在G6相关基础与正式服务接入通过后派发，先核对届时依赖可用性；不得并行抢改当前代理的package/HTTP/core文件。

## 官方依据

- [TypeScript 2.3.0发布说明](https://github.com/modelcontextprotocol/typescript-sdk/releases/tag/v2.3.0)
- [2.3.0现代协议选择说明](https://github.com/modelcontextprotocol/typescript-sdk/blob/v2.3.0/docs/migration/support-2026-07-28.md)
- [Python官方发布说明](https://github.com/modelcontextprotocol/python-sdk/releases)
- [正式规范发布](https://blog.modelcontextprotocol.io/posts/2026-07-28/)

主代理于2026-10-05实际读取上述官方来源；正式验收仍需真实客户端运行，不以发布说明代替本项目证据。

同日再次只读查询官方npm元数据：`npm view @modelcontextprotocol/client version engines --json` 与server对应命令均返回2.3.0、Node>=20；当前Node22满足运行要求。未安装或运行客户端，未提前派正式G6接入，不能将依赖可取得计为协议互通通过。
