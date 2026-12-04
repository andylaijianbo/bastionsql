# MySQL 101/102 主代理独立证据

## 当前结果

- adapter/selector：41/41，0失败/跳过/取消，自然1.87秒。日志`.cache/review/root-mysql-after101.log`。
- 官方真实MySQL8.4.11 SQL：11/11，0失败/跳过/取消，自然1.23秒，服务正常停止，本次目录删除。日志`.cache/review/root-mysql-sql-after101.log`。
- 真实TLS：6/6，0失败/跳过/取消，自然0.623秒；本机localhost真实解析首::1，但fixture明确本次127.0.0.1服务器地址，原证书名保持localhost。清理removed=true/graceful=true/forcedKill=false。日志`.cache/review/root-tls-after102.log`。
- 原关闭负向与失败重试覆盖通过；外部借用池始终未关闭。103及正式G4服务接入不属于本包，远端CI未执行。

## 可直接复跑的本机TLS命令

在仓库目录的PowerShell执行以下完整命令。调用既有有界MySQL harness，自动创建本次账号、数据库与隔离目录；不使用固定端口、不连接业务库、不修改系统DNS或任何实现文件。只在此Node进程给自有mysqld追加仓库测试证书参数，子测试有45秒期限，finally按harness所有权收尾。启动总期限60秒。

```powershell
@'
const cp = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const originalSpawn = cp.spawn;
const certDir = path.resolve('tests/fixtures/mysql/tls').replaceAll('\\', '/');
cp.spawn = function(file, args, options) {
  if (/mysqld\.exe$/i.test(file) && args.some(a => a.startsWith('--port='))) {
    args = [...args, `--ssl-ca=${certDir}/ca.pem`,
      `--ssl-cert=${certDir}/server-cert.pem`,
      `--ssl-key=${certDir}/server-key.pem`, '--require-secure-transport=ON'];
  }
  return originalSpawn.call(this, file, args, options);
};
const { startEmbeddedMysql } = require('./scripts/lib/mysql-harness');
(async () => {
  let owned;
  try {
    owned = await startEmbeddedMysql({
      startupTimeoutMs: 60000,
      connectionFactory: ({ phase, ...config }) =>
        require('mysql2/promise').createConnection({ ...config,
          ssl: { ca: fs.readFileSync(path.join(certDir, 'ca.pem'), 'utf8'),
            rejectUnauthorized: true } })
    });
    const url = new URL(owned.url);
    url.hostname = 'localhost';
    const code = await new Promise((resolve, reject) => {
      const child = originalSpawn(process.execPath,
        ['--test', 'tests/fixtures/mysql/protocol-tls.test.js'], {
          windowsHide: true, stdio: 'inherit', env: { ...process.env,
            DATAAPI_TEST_MYSQL_TLS_URL: url.href,
            DATAAPI_TEST_MYSQL_TLS_CA_FILE: path.join(certDir, 'ca.pem'),
            DATAAPI_TEST_MYSQL_TLS_ADDRESS: '127.0.0.1' }
        });
      const timer = setTimeout(() => child.kill(), 45000);
      child.once('error', reject);
      child.once('close', code => { clearTimeout(timer); resolve(code); });
    });
    process.exitCode = code === 0 ? 0 : 1;
  } finally {
    if (owned) console.log('ROOT_TLS_CLEANUP', JSON.stringify(await owned.stop()));
  }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
'@ | node
```

此命令已经实际执行并得到以上6/6结果。原实施者证据里的本地命令片段尚未包括账号准备、启动等待与真正收尾命令，不能单独当完整有界复跑步骤；以上完整命令补足该缺口。不据此宣称Docker或远端Actions已经验证。
