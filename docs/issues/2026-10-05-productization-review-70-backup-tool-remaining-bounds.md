# Review 70：备份工具仍有未完成的预算与目录检查

主代理实际通过harness运行PG16.14+pg_dump/restore16.11：10/10，0跳过，自然退出并清理。直接运行test文件是9通过1跳过，最终证据命令应准确写harness命令。仍仅简化表演练，正式Store/service恢复在review09。

DeepSeek V4.1 Flash继续review64原备份工具范围，禁止正式Store/服务/CLI/package和他方模块修改。

1. tar清单由原128KB截断改成maxStdoutBytes=Infinity，违背原“完整有界清单或明确失败”，内存可无限增长。使用有限总字节/条目/路径长度及逐条解析，超预算稳定拒绝；不能累积完整无限stdout后split。确认当前Windows真实tar verbose格式的解析准确识别文件名/类型，不以正则猜日期/尺寸列。仅允许普通文件/目录，未知格式/符号硬链接/socket/device/fifo拒绝；安全清单验证包含后半段恶意条目。
2. 源码清理extractedDir/staging/privateDir前没有逐次验证实际绝对路径与reparse/链接边界。工具准备允许缓存realpath，并不证明下级extractedDir未被换成链接。所有递归清理/移动必须核对本次自有目录身份及真实路径仍在明确缓存或私有父目录内；被更换后拒绝并保留，不碰无关目录。dump输出父目录也按review64验证，不能写入/清理途中被替换的链接位置。
3. dump的wx预留后关闭fd，结束rename覆盖当前outFile，失败则无条件rm当前outFile；预留被替换时可能覆盖或删他人的新文件。保存所有权/身份并核对发布及失败清理，或采用不覆盖的安全发布设计。mkdtemp失败位于finally外，预留残留；移动权限失败也不能无条件宣称0600。新增可控故障与被替换的本地隔离文件测试，绝不触碰workspace外真实数据。
4. shouldCancel目前下载与开始提取检查，runCommand执行期间未接入；tar-list、extract、dump/restore期限都需原需求取消/关闭保证。每public操作总期限包含版本验证、空目标判断和执行，多个各自timeout不得相加为声明单次预算。所有公开deadline输入严格校验，不用options.timeoutMs||default绕过0/负值。终止不只关闭stdio，还证明本次自有子进程退出或明确失败，禁止PID重用误杀。

验收：保持真实10项与新增有界清单、路径替换/失败清理、运行中取消、完整操作期限正反测试；无需再重复已经通过的单个正常用例。以实际命令/来源准确记录，全部完成再交付。
