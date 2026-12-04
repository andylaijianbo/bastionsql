# Review 65：登录安全配置最小界限

补review63同一G3基础包，DeepSeek V4.1 Flash 仅原auth/session/login-flow/tests/docs范围。

源码确认 `userCodeLength` 允许1；现默认5次尝试，仅31种单字符值可被短次数猜中。`requireAbsoluteRedirect` 允许任意http地址及URL userinfo；sealer.open对畸形base64/IV/tag原样抛node crypto错误且输入无界。

1. 人类确认码至少8个安全字符或明确至少约40bit熵，最大12保持；1/0/过短/非整配置构造拒绝，代码碰撞原子重试按review63有界。独立attempt/global pending限制保持。
2. redirect固定HTTPS且禁止userinfo/fragment/控制字符，HTTP仅明确配置的回环开发例外，不静默接受非回环明文。默认不得用请求host生成redirect；配置复制且错误不echo含userinfo值。测试各URL变体。
3. 内置sealer key仅Buffer/严格字符串、格式和编码长度前置有界；iv12/tag16/base64url严格canonical，非法值/认证失败稳定AuthSessionError不透node crypto信息，不回显原文。secret/envelope最大字节使seal/open互相可读，不先分配超大buffer再拒绝。值真实加密而非digest保持，密钥和实例隔离。

完整验证包含过短code被拒、配置明文非回环被拒、畸形密文稳定错误与正常PKCE单次解封；已有provider109及session基础测试自然退出。上述属于登录安全最小配置，不需要企业参数或用户选择。
