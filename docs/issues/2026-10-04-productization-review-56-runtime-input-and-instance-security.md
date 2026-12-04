# Review 56：执行参数与实例开发例外

Reviewer 实际调用现有 validateParamValue：NUMERIC `Infinity`、FLOAT 数值 Infinity、BOOLEAN `not-a-boolean`、INTEGER `9007199254740993` 均返回 null，表示未拒绝。另 HTTP 开发认证例外直接读取 process.env，而 server 已支持 options.env，可能与启动时安全配置不一致。

执行者 DeepSeek V4.1 Flash；承接 G0 核心代理 review54 的既有范围，仅 execution、HTTP、server 构造与对应测试/证据。不能改其他代理生产文件。先完成54，不必因收到本补充打断已有测试；最后合并两份完成证据。

1. INTEGER 使用不损失精度的严格整数检查，拒绝非有限、不安全数值/字符串、隐式布尔/数组/对象转换。NUMERIC/FLOAT 拒绝 Infinity、NaN、隐式对象转换；保持现有合法数字/数字字符串兼容。BOOLEAN 仅接受明确布尔或规范 true/false 字符串，不隐式接受任意文字。缺少可选参数仍按现有契约；不得先执行SQL再发现类型错。
2. 定义约束本身必须严格有限，未知/非法类型或约束不能默默绕过；错误不含参数明文。schema 与真实执行返回行为保持一致，为后续OpenAPI生成提供实际契约。
3. HTTP 开发例外从构造时的实例配置接收已解析布尔，而非每请求读取全局环境。启动后修改 process.env 或 options.env 不得启用/关闭既有实例例外。两个实例安全模式不同互不影响；回环Host/对端与代理头的已有拒绝约束保持。
4. 新增针对性实际HTTP/execute错误路径与合法值测试，更新phase0证据。不能只直接调用validator测绿就声称HTTP已拒绝。

完整验收包括以上复現均拒绝、合法值正常执行、双实例与环境突变不越权、相关原测试无回归，自然退出。不得交付部分修复。
