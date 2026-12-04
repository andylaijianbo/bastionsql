# 第二十七轮：独立身份提供方的依赖与文件所有权

2026-10-04。原 harness 代理完成交接并停止；主代理随后独立验收其测试。此时 package.json/package-lock.json 的写入权转交本轮G3提供方DeepSeek，其他实现代理不得改这两个文件。

继续 review-12 B、review-05 与 review-20，只允许新 auth/providers、role-map、auth-providers测试与fixtures、ADR-0028/0029。另允许本轮安装精确 `ldapts@9.0.0` 为生产依赖，更新锁文件并执行官方registry审计；不增加其他无必要依赖，不修改服务器/Store/CLI/页面。真实企业/AD待最后验收；独立提供方未接入不是已实现登录。

主代理已核对 npm 官方registry：version9.0.0，Node>=22，dist.integrity为 `sha512-OaaoYBSuan7g0Nm2e1wsRl+9xol41zY+pDlRRSsBq36iKCd2tG/K8WifevNRDjyEfhz4bvkxKdDvJ6xHXwj7+Q==`。具体TLS/过滤器API仍按官方源码核对，精确版本不代表无需测试。

完成标准：三提供方的实际协议实现、严格身份/租户范围、状态及组核验、TLS/嵌套组边界、稳定失败分类、无凭据泄漏、rolemap严格验证、无默认权限；模拟传输与Client测试实跑、生产真实库导入可用。真实LDAP/企业应用实际验收与未接入项单列。禁止测试中的假identity/role直入生产登录路径。
